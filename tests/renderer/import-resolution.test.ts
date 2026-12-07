// [[TECSCDE-DT-EL内部仕様]] 第7D章7.5.4節・第7E章7.5.4〜7.5.5節 — `resolveAllImports`の
// renderer側オーケストレーション（推移的closure・循環/重複抑止・import_Cの除外）を検証する。
// `FileGateway.resolveImports`はフェイクに置き換える——探索アルゴリズム自体（searchDirs×
// importPaths）は`tests/main/file-service.test.ts`が検証済みのため、ここでは
// 「1件の解決結果をどう扱うか」だけをテスト範囲とする。

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveAddedReference, resolveAllImports } from "../../src/renderer/app/import-resolution";
import { cppFallback, W_CODES } from "../../src/renderer/cdl/messages";
import { formatDiagnostic } from "../../src/renderer/diagnostics/format";
import { DiagnosticSourceRegistry } from "../../src/renderer/diagnostics/diagnostic-source-registry";
import { emptyToolInfoTecsgen } from "../../src/renderer/model/tool-info-types";
import { CdlDocumentLoader, type CdlSource } from "../../src/renderer/cdl/document-builder";
import { CdlSerializer } from "../../src/renderer/cdl/serializer";
import { RenameCellCommand } from "../../src/renderer/commands/cell-commands";
import { asCellId, asJoinId } from "../../src/renderer/model/ids";
import { FileService } from "../../src/main/file-service.js";
import { FileGateway } from "../../src/renderer/gateways/file-gateway.js";
import { AppStore } from "../../src/renderer/app/store.js";
import { addAsReference, applyOpenResult } from "../../src/renderer/app/file-actions.js";
import type { TecsgenGateway } from "../../src/renderer/gateways/tecsgen-gateway";
import type { CppResult, ImportResolutionOptions } from "../../src/shared/ipc-types.js";
import type { ImportRequest } from "../../src/shared/ipc-types.js";

interface FakeFile {
  readonly canonicalPath: string;
  readonly content: string;
}

/** specifier → 解決結果の対応表からフェイクの `FileGateway.resolveImports` を作る。 */
function fakeGateway(files: Readonly<Record<string, FakeFile>>): { gateway: FileGateway; calls: ImportRequest[][] } {
  const calls: ImportRequest[][] = [];
  const resolveImports = vi.fn(async (_editablePath: string, requests: readonly ImportRequest[]) => {
    calls.push([...requests]);
    return requests.map((request) => {
      const file = files[request.specifier];
      if (!file) return { request, error: "not-found" as const };
      return { request, canonicalPath: file.canonicalPath, content: file.content };
    });
  });
  return { gateway: { resolveImports } as unknown as FileGateway, calls };
}

/**
 * フェイクの `TecsgenGateway`。既定は「プリプロセッサが見つからない」（executableFound:
 * false）——大半のテストは`import_C`を使わないため呼ばれないが、呼ばれた場合でも
 * 常にフォールバック経路（生テキストのまま`CdeclExtractor`へ渡す）になる。
 * 9B章9B.6の呼び出し先。
 */
function fakeTecsgenGateway(preprocessResult: Partial<CppResult> = {}): TecsgenGateway {
  const preprocess = vi.fn(
    async (): Promise<CppResult> => ({
      stdout: "",
      stderr: "",
      exitCode: null,
      executableFound: false,
      ...preprocessResult,
    }),
  );
  return { preprocess } as unknown as TecsgenGateway;
}

const toolInfo = emptyToolInfoTecsgen();
const tecsgenGateway = fakeTecsgenGateway();

describe("resolveAllImports", () => {
  it("resolves a single import and adds it as a reference", async () => {
    const { gateway } = fakeGateway({ "B.cdl": { canonicalPath: "/root/B.cdl", content: "" } });

    const { references, diagnostics } = await resolveAllImports(
      gateway,
      tecsgenGateway,
      "/root/A.cdl",
      'import("B.cdl");',
      toolInfo,
    );

    expect(references).toEqual([{ path: "/root/B.cdl", content: "" }]);
    expect(diagnostics).toEqual([]);
  });

  it("resolves recursively across a transitive closure (A imports B imports C)", async () => {
    const { gateway } = fakeGateway({
      "B.cdl": { canonicalPath: "/root/B.cdl", content: 'import("C.cdl");' },
      "C.cdl": { canonicalPath: "/root/C.cdl", content: "" },
    });

    const { references } = await resolveAllImports(gateway, tecsgenGateway, "/root/A.cdl", 'import("B.cdl");', toolInfo);

    expect(references.map((r) => r.path)).toEqual(["/root/B.cdl", "/root/C.cdl"]);
  });

  it("does not loop forever on an import cycle, and never adds the editable file itself as a reference", async () => {
    const editablePath = "/root/A.cdl";
    const { gateway, calls } = fakeGateway({
      "A.cdl": { canonicalPath: editablePath, content: "unused" }, // B が import("A.cdl") で参照し返す
      "B.cdl": { canonicalPath: "/root/B.cdl", content: 'import("A.cdl");' },
    });

    const { references, diagnostics } = await resolveAllImports(
      gateway,
      tecsgenGateway,
      editablePath,
      'import("B.cdl");',
      toolInfo,
    );

    expect(references.map((r) => r.path)).toEqual(["/root/B.cdl"]); // A自身は含まれない
    expect(diagnostics).toEqual([]);
    expect(calls.length).toBe(2); // 1周目: B。2周目: Aのみ（既に解決済みなので3周目は発生しない）
  });

  it("deduplicates when two different specifiers resolve to the same canonical path", async () => {
    const { gateway } = fakeGateway({
      "b.cdl": { canonicalPath: "/root/B.cdl", content: "" },
      "alias_b.cdl": { canonicalPath: "/root/B.cdl", content: "" },
    });

    const { references } = await resolveAllImports(
      gateway,
      tecsgenGateway,
      "/root/A.cdl",
      'import("b.cdl");\nimport("alias_b.cdl");',
      toolInfo,
    );

    expect(references).toEqual([{ path: "/root/B.cdl", content: "" }]);
  });

  it("emits W-UNRESOLVED-REF-FILE for an unresolved import, without throwing (第7E章7.5.6節)", async () => {
    const { gateway } = fakeGateway({});

    const { references, diagnostics } = await resolveAllImports(
      gateway,
      tecsgenGateway,
      "/root/A.cdl",
      'import("missing.cdl");',
      toolInfo,
    );

    expect(references).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ severity: "warning", code: W_CODES.UNRESOLVED_REF_FILE });
  });

  it("resolves import_C but neither adds it to references nor recurses into its content (第7E章7.5.5節)", async () => {
    const { gateway, calls } = fakeGateway({
      "foo.h": { canonicalPath: "/root/foo.h", content: 'import("should-not-be-fetched.cdl");' },
    });

    const { references, diagnostics, cdeclResults } = await resolveAllImports(
      gateway,
      tecsgenGateway, // 既定はプリプロセッサ未検出 → フォールバック経路
      "/root/A.cdl",
      'import_C("foo.h");',
      toolInfo,
    );

    expect(references).toEqual([]);
    expect(calls).toHaveLength(1); // foo.hの内容から抽出されたimportで2周目が発生していない
    // フォールバック経路を通ったため W-CPP-FALLBACK が1件出る（9B章9B.6）。
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ severity: "warning", code: W_CODES.CPP_FALLBACK });
    // foo.hの内容はCDL文のため typedef/struct は0件——CdeclExtractor自体は呼ばれている。
    expect(cdeclResults.get("/root/foo.h")).toEqual({ typedefs: new Map(), structs: new Map(), hasErrors: false, usedFallback: true });
  });

  it("extracts typedefs from import_C via the preprocessor when it succeeds (9B章9B.6)", async () => {
    const { gateway } = fakeGateway({
      "foo.h": { canonicalPath: "/root/foo.h", content: "/* raw, unused when preprocess succeeds */" },
    });
    const gatewayWithCpp = fakeTecsgenGateway({
      executableFound: true,
      exitCode: 0,
      stdout: "typedef unsigned char uint8_t;",
    });

    const { diagnostics, cdeclResults } = await resolveAllImports(
      gateway,
      gatewayWithCpp,
      "/root/A.cdl",
      'import_C("foo.h");',
      toolInfo,
    );

    expect(diagnostics).toEqual([]); // プリプロセッサ成功時はフォールバック診断が出ない
    expect(cdeclResults.get("/root/foo.h")?.typedefs.get("uint8_t")).toEqual({ kind: "primitive", name: "char", spelling: "unsigned char" });
  });

  it("passes the import_path directories (relative to the editable dir and baseDir) to the preprocessor as include dirs", async () => {
    const { gateway } = fakeGateway({
      "foo.h": { canonicalPath: "/root/foo.h", content: "typedef int INT;" },
    });
    const tecsgen = fakeTecsgenGateway({ executableFound: true, exitCode: 0, stdout: "typedef int INT;" });
    const info = { ...emptyToolInfoTecsgen(), baseDir: "/base", importPath: [".", "../../include"] };

    await resolveAllImports(gateway, tecsgen, "/root/sub/A.cdl", 'import_C("foo.h");', info);

    const preprocess = (tecsgen as unknown as { preprocess: ReturnType<typeof vi.fn> }).preprocess;
    expect(preprocess).toHaveBeenCalledWith("/root/foo.h", undefined, [
      "/root/sub",
      "/root/sub/../../include",
      "/base",
      "/base/../../include",
    ]);
  });

  it("emits W-CDECL-PARSE when the (fallback) header text has a syntax error, without throwing", async () => {
    const { gateway } = fakeGateway({
      "foo.h": { canonicalPath: "/root/foo.h", content: "typedef int MyInt; struct Broken { int x" },
    });

    const { diagnostics, cdeclResults } = await resolveAllImports(
      gateway,
      tecsgenGateway,
      "/root/A.cdl",
      'import_C("foo.h");',
      toolInfo,
    );

    expect(diagnostics.map((d) => d.code)).toEqual(
      expect.arrayContaining([W_CODES.CPP_FALLBACK, W_CODES.CDECL_PARSE_ERROR]),
    );
    expect(cdeclResults.get("/root/foo.h")?.typedefs.get("MyInt")).toEqual({ kind: "primitive", name: "int" });
  });

  it("retains preprocessed diagnostic coordinates and the exact analyzed header text", async () => {
    const header = "/root/foo.h";
    const preprocessed = "# 900 \"unrelated.h\"\nstruct Broken { int x";
    const { gateway } = fakeGateway({ "foo.h": { canonicalPath: header, content: "typedef int Good;" } });
    const tecsgen = fakeTecsgenGateway({ executableFound: true, exitCode: 0, stdout: preprocessed });

    const { diagnostics } = await resolveAllImports(gateway, tecsgen, "/root/A.cdl", 'import_C("foo.h");', toolInfo);
    const diagnostic = diagnostics.find((d) => d.code === W_CODES.CDECL_PARSE_ERROR);

    expect(diagnostic?.location).toMatchObject({ file: `preprocessed:${header}`, line: 2 });
    expect(diagnostic?.sourceRef).toMatchObject({ origin: "preprocessed", matchesAnalyzedInput: true });
    expect(diagnostic?.sourceRef?.absolutePath).toBeUndefined();
    expect(DiagnosticSourceRegistry.contentOf(diagnostic!.sourceRef!)).toBe(preprocessed);
  });

  it("passes toolInfo.baseDir/importPath through to the gateway as ImportResolutionOptions", async () => {
    const { gateway } = fakeGateway({ "B.cdl": { canonicalPath: "/root/B.cdl", content: "" } });
    const resolveImportsSpy = gateway.resolveImports as unknown as ReturnType<typeof vi.fn>;

    await resolveAllImports(gateway, tecsgenGateway, "/root/A.cdl", 'import("B.cdl");', {
      ...toolInfo,
      baseDir: "/some/base",
      importPath: [".", "include"],
    });

    expect(resolveImportsSpy).toHaveBeenCalledWith(
      "/root/A.cdl",
      [{ kind: "import", specifier: "B.cdl" }],
      { baseDir: "/some/base", importPaths: [".", "include"], extraSearchDirs: [] },
    );
  });

  it("appends extraImportPaths after toolInfo.importPath (第7C章7.7.4節③、#10)", async () => {
    const { gateway } = fakeGateway({ "B.cdl": { canonicalPath: "/root/B.cdl", content: "" } });
    const resolveImportsSpy = gateway.resolveImports as unknown as ReturnType<typeof vi.fn>;

    await resolveAllImports(gateway, tecsgenGateway, "/root/A.cdl", 'import("B.cdl");', { ...toolInfo, importPath: ["."] }, [
      "./opts-dir",
    ]);

    expect(resolveImportsSpy).toHaveBeenCalledWith(
      "/root/A.cdl",
      [{ kind: "import", specifier: "B.cdl" }],
      { baseDir: undefined, importPaths: [".", "./opts-dir"], extraSearchDirs: [] },
    );
  });

  it("passes the -S directories to the gateway as systemDirs (so main can use _CDL_FILES.txt, spec 5.3)", async () => {
    const { gateway } = fakeGateway({ "B.cdl": { canonicalPath: "/root/B.cdl", content: "" } });
    const resolveImportsSpy = gateway.resolveImports as unknown as ReturnType<typeof vi.fn>;

    await resolveAllImports(
      gateway, tecsgenGateway, "/root/A.cdl", 'import("B.cdl");', { ...toolInfo, importPath: ["."] },
      ["/sys"], [], ["/sys"],
    );

    expect(resolveImportsSpy).toHaveBeenCalledWith(
      "/root/A.cdl",
      [{ kind: "import", specifier: "B.cdl" }],
      { baseDir: undefined, importPaths: [".", "/sys"], extraSearchDirs: [], systemDirs: ["/sys"] },
    );
  });

  it("passes the -S directories when resolving an added reference as well", async () => {
    const { gateway } = fakeGateway({ "/root/B.cdl": { canonicalPath: "/root/B.cdl", content: "" } });
    const resolveImportsSpy = gateway.resolveImports as unknown as ReturnType<typeof vi.fn>;

    await resolveAddedReference(gateway, tecsgenGateway, "/root/A.cdl", toolInfo, "/root/B.cdl", [], ["/sys"]);

    expect(resolveImportsSpy.mock.calls[0]![2]).toMatchObject({ systemDirs: ["/sys"] });
  });
});

// 三者相違一覧 8-4（2026-11-17 決定）: .tecsgen-opts の -c／--cpp を import_C のプリプロセスにも使う。
// opts と CDL の __tool_info__ の cpp が両方あるときは opts を優先し、値は引数込みの完全なコマンドとして
// 渡す（cppArgs は付けない）。外部「Cプリプロセッサ設定と失敗詳細(V0.2.1用)」2.3、内部 09E 9E.3。
describe(".tecsgen-opts の cpp を import_C に使う (8-4)", () => {
  const preprocessOf = (tecsgen: TecsgenGateway) => (tecsgen as unknown as { preprocess: ReturnType<typeof vi.fn> }).preprocess;
  const headerFiles = { "foo.h": { canonicalPath: "/root/foo.h", content: "typedef int INT;" } };

  it("prefers the options-file cpp over the cpp of __tool_info__ when resolving import_C", async () => {
    const { gateway } = fakeGateway(headerFiles);
    const tecsgen = fakeTecsgenGateway({ executableFound: true, exitCode: 0, stdout: "typedef int INT;" });

    await resolveAllImports(gateway, tecsgen, "/root/A.cdl", 'import_C("foo.h");', { ...toolInfo, cpp: "gcc" }, [], [], [], false, "clang -E -DX");

    expect(preprocessOf(tecsgen).mock.calls[0]![1]).toBe("clang -E -DX");
  });

  it("uses the options-file cpp even when __tool_info__ has none", async () => {
    const { gateway } = fakeGateway(headerFiles);
    const tecsgen = fakeTecsgenGateway({ executableFound: true, exitCode: 0, stdout: "typedef int INT;" });

    await resolveAllImports(gateway, tecsgen, "/root/A.cdl", 'import_C("foo.h");', toolInfo, [], [], [], false, "clang -E");

    expect(preprocessOf(tecsgen).mock.calls[0]![1]).toBe("clang -E");
  });

  it("keeps the cpp of __tool_info__ when the options file has none", async () => {
    const { gateway } = fakeGateway(headerFiles);
    const tecsgen = fakeTecsgenGateway({ executableFound: true, exitCode: 0, stdout: "typedef int INT;" });

    await resolveAllImports(gateway, tecsgen, "/root/A.cdl", 'import_C("foo.h");', { ...toolInfo, cpp: "gcc" });

    expect(preprocessOf(tecsgen).mock.calls[0]![1]).toBe("gcc");
  });

  it("applies the options-file cpp to import_C inside a CDL added with Ctrl+click, even when that CDL has its own cpp", async () => {
    const { gateway } = fakeGateway({
      "/root/extra.cdl": {
        canonicalPath: "/root/extra.cdl",
        content: '__tool_info__("tecsgen") {\n  "cpp": "gcc-own"\n}\nimport_C("foo.h");\n',
      },
      ...headerFiles,
    });
    const tecsgen = fakeTecsgenGateway({ executableFound: true, exitCode: 0, stdout: "typedef int INT;" });

    await resolveAddedReference(gateway, tecsgen, "/root/A.cdl", toolInfo, "/root/extra.cdl", [], [], "clang -E");

    expect(preprocessOf(tecsgen).mock.calls[0]![1]).toBe("clang -E");
  });
});

describe(".tecsgen-opts の cpp を読み込み経路に配線する (8-4)", () => {
  const preprocessOf = (tecsgen: TecsgenGateway) => (tecsgen as unknown as { preprocess: ReturnType<typeof vi.fn> }).preprocess;
  const sources = { "foo.h": { canonicalPath: "/root/foo.h", content: "typedef int INT;" } };

  it("applyOpenResult passes OpenResult.cpp to the import_C preprocessing", async () => {
    const { gateway } = fakeGateway(sources);
    const file = { ...gateway, saveSession: vi.fn(async () => {}) } as unknown as FileGateway;
    const tecsgen = fakeTecsgenGateway({ executableFound: true, exitCode: 0, stdout: "typedef int INT;" });

    await applyOpenResult(new AppStore(), file, tecsgen, {
      editable: { path: "/root/A.cdl", content: 'import_C("foo.h");\n__tool_info__("tecsgen") {\n  "cpp": "gcc-from-cdl"\n}\n' },
      references: [],
      cpp: "clang -E -DOPTS",
    });

    expect(preprocessOf(tecsgen).mock.calls[0]![1]).toBe("clang -E -DOPTS");
  });

  it("addAsReference reads the cpp of the current .tecsgen-opts for the CDL added with Ctrl+click", async () => {
    const { gateway } = fakeGateway({
      "/added/extra.cdl": { canonicalPath: "/added/extra.cdl", content: 'import_C("foo.h");\n' },
      ...sources,
    });
    const parse = vi.fn(async () => ({ cdlFiles: [], importPaths: [], defineMacros: [], systemDirs: [], cpp: "clang -E -DOPTS" }));
    const file = { ...gateway, saveSession: vi.fn(async () => {}), parseTecsgenOptionsFile: parse } as unknown as FileGateway;
    const tecsgen = fakeTecsgenGateway({ executableFound: true, exitCode: 0, stdout: "typedef int INT;" });
    const store = new AppStore();
    await applyOpenResult(store, file, tecsgen, {
      editable: { path: "/root/A.cdl", content: "signature sMain { void run(void); }; celltype tMain { entry sMain e; }; cell tMain Main {};" }, references: [], optionsFilePath: "/root/build.tecsgen-opts",
    });
    preprocessOf(tecsgen).mockClear();

    await addAsReference(store, file, tecsgen, "/added/extra.cdl");

    expect(parse).toHaveBeenCalledWith("/root/build.tecsgen-opts");
    expect(preprocessOf(tecsgen).mock.calls[0]![1]).toBe("clang -E -DOPTS");
  });
});

describe("V0.2.1 Cプリプロセッサ設定と失敗詳細 (Unit C)", () => {
  it("reports command not found with origin reason and fallback full path when executable is not found", async () => {
    const { gateway } = fakeGateway({
      "foo.h": { canonicalPath: "/root/foo.h", content: "typedef int INT;" },
    });
    const tecsgen = fakeTecsgenGateway({
      executableFound: false,
      command: "gcc",
      originReason: "フォールバック",
      fullPath: "未検出 (PATH上)",
      failureKind: "not-found",
    });

    const { diagnostics } = await resolveAllImports(gateway, tecsgen, "/root/A.cdl", 'import_C("foo.h");', toolInfo);

    const cppDiag = diagnostics.find((d) => d.code === W_CODES.CPP_FALLBACK);
    expect(cppDiag).toBeDefined();
    expect(cppDiag?.message).toContain("'gcc'");
    expect(cppDiag?.message).toContain("フルパス: 未検出 (PATH上)");
    expect(cppDiag?.message).toContain("決定理由: フォールバック");
    expect(cppDiag?.message).toContain("見つからないため");
    expect(cppDiag?.message).toBe(
      "Cプリプロセッサ 'gcc'（フルパス: 未検出 (PATH上)、決定理由: フォールバック）が見つからないため、'/root/foo.h' は未展開のまま型を抽出しました（パス設定またはインストールを確認してください）",
    );
  });

  it("reports failed execution with fullPath, originReason, exitCode, and stderr excerpt for auto-detected compiler", async () => {
    const { gateway } = fakeGateway({
      "sample.h": { canonicalPath: "/root/sample.h", content: "typedef int INT;" },
    });
    const tecsgen = fakeTecsgenGateway({
      executableFound: true,
      exitCode: 1,
      command: "arm-none-eabi-gcc",
      originReason: "自動検出",
      fullPath: "C:\\ArmGNU\\bin\\arm-none-eabi-gcc.exe",
      failureKind: "failed",
      failureDetail: "終了コード 1: fatal error: stdio.h: No such file or directory",
    });

    const { diagnostics } = await resolveAllImports(gateway, tecsgen, "/root/A.cdl", 'import_C("sample.h");', toolInfo);

    const cppDiag = diagnostics.find((d) => d.code === W_CODES.CPP_FALLBACK);
    expect(cppDiag).toBeDefined();
    expect(cppDiag?.message).toContain("'arm-none-eabi-gcc'");
    expect(cppDiag?.message).toContain("フルパス: C:\\ArmGNU\\bin\\arm-none-eabi-gcc.exe");
    expect(cppDiag?.message).toContain("決定理由: 自動検出");
    expect(cppDiag?.message).toContain("終了コード 1: fatal error: stdio.h: No such file or directory");
    expect(cppDiag?.message).toContain("の実行が失敗したため");
    expect(cppDiag?.message).toBe(
      "Cプリプロセッサ 'arm-none-eabi-gcc'（フルパス: C:\\ArmGNU\\bin\\arm-none-eabi-gcc.exe、決定理由: 自動検出）の実行が失敗したため（終了コード 1: fatal error: stdio.h: No such file or directory）、'/root/sample.h' は未展開のまま型を抽出しました",
    );
  });

  it("auto-synthesizes failureDetail from exitCode and stderr when failureDetail is not provided by gateway", async () => {
    const { gateway } = fakeGateway({
      "sample.h": { canonicalPath: "/root/sample.h", content: "typedef int INT;" },
    });
    const tecsgen = fakeTecsgenGateway({
      executableFound: true,
      exitCode: 2,
      stderr: "fatal error: header not found\nsecond line of error",
    });

    const { diagnostics } = await resolveAllImports(gateway, tecsgen, "/root/A.cdl", 'import_C("sample.h");', toolInfo);

    const cppDiag = diagnostics.find((d) => d.code === W_CODES.CPP_FALLBACK);
    expect(cppDiag).toBeDefined();
    expect(cppDiag?.message).toContain("終了コード 2: fatal error: header not found");
  });

  it("reports user-specified compiler not found and timeout execution failure", async () => {
    const { gateway } = fakeGateway({
      "target.h": { canonicalPath: "/root/target.h", content: "typedef int INT;" },
    });

    // 1. ユーザ直接指定 ENOENT
    const notFoundTecsgen = fakeTecsgenGateway({
      executableFound: false,
      command: "C:\\mytools\\gcc.exe",
      fullPath: "C:\\mytools\\gcc.exe",
      originReason: "ユーザ直接指定",
      failureKind: "not-found",
    });
    const { diagnostics: notFoundDiags } = await resolveAllImports(
      gateway,
      notFoundTecsgen,
      "/root/A.cdl",
      'import_C("target.h");',
      { ...toolInfo, cpp: "C:\\mytools\\gcc.exe" },
    );
    const notFoundDiag = notFoundDiags.find((d) => d.code === W_CODES.CPP_FALLBACK);
    expect(notFoundDiag?.message).toBe(
      "Cプリプロセッサ 'C:\\mytools\\gcc.exe'（フルパス: C:\\mytools\\gcc.exe、決定理由: ユーザ直接指定）が見つからないため、'/root/target.h' は未展開のまま型を抽出しました（パス設定またはインストールを確認してください）",
    );

    // 2. タイムアウト (failureKind: "timeout")
    const timeoutTecsgen = fakeTecsgenGateway({
      executableFound: true,
      exitCode: null,
      command: "gcc",
      fullPath: "C:\\tools\\gcc.exe",
      originReason: "フォールバック",
      failureKind: "timeout",
      failureDetail: "30秒以内に完了しなかったためタイムアウトしました",
    });
    const { diagnostics: timeoutDiags } = await resolveAllImports(
      gateway,
      timeoutTecsgen,
      "/root/A.cdl",
      'import_C("target.h");',
      toolInfo,
    );
    const timeoutDiag = timeoutDiags.find((d) => d.code === W_CODES.CPP_FALLBACK);
    expect(timeoutDiag?.message).toBe(
      "Cプリプロセッサ 'gcc'（フルパス: C:\\tools\\gcc.exe、決定理由: フォールバック）を起動・実行できなかったため（30秒以内に完了しなかったためタイムアウトしました）、'/root/target.h' は未展開のまま型を抽出しました",
    );

    // 3. 起動失敗（failureKind: "launch-failed"）。終了コードは無く、「終了コード 1」を作らない（三者相違一覧8-3）。
    const launchTecsgen = fakeTecsgenGateway({
      executableFound: true,
      exitCode: null,
      command: "gcc",
      fullPath: "C:\tools\gcc.exe",
      originReason: "フォールバック",
      failureKind: "launch-failed",
      failureDetail: "EACCES: spawn EACCES",
    });
    const { diagnostics: launchDiags } = await resolveAllImports(gateway, launchTecsgen, "/root/A.cdl", 'import_C("target.h");', toolInfo);
    const launchDiag = launchDiags.find((d) => d.code === W_CODES.CPP_FALLBACK);
    expect(launchDiag?.message).toBe(
      "Cプリプロセッサ 'gcc'（フルパス: C:\tools\gcc.exe、決定理由: フォールバック）を起動・実行できなかったため（EACCES: spawn EACCES）、'/root/target.h' は未展開のまま型を抽出しました",
    );
    expect(launchDiag?.message).not.toContain("終了コード");
  });

  it("escapes multiline failureDetail into a single line when formatted via formatDiagnostic (audit #68)", async () => {
    const { gateway } = fakeGateway({
      "foo.h": { canonicalPath: "/root/foo.h", content: "typedef int INT;" },
    });
    const tecsgen = fakeTecsgenGateway({
      executableFound: true,
      exitCode: 1,
      command: "gcc",
      originReason: "フォールバック",
      fullPath: "C:\\msys64\\bin\\gcc.exe",
      failureKind: "failed",
      failureDetail: "終了コード 1: fatal error: stdio.h: No such file\nIn file included from foo.h:1:\r\nsyntax error",
    });

    const { diagnostics } = await resolveAllImports(gateway, tecsgen, "/root/A.cdl", 'import_C("foo.h");', toolInfo);

    const cppDiag = diagnostics.find((d) => d.code === W_CODES.CPP_FALLBACK)!;
    expect(cppDiag).toBeDefined();

    const formatted = formatDiagnostic(cppDiag);
    expect(formatted).not.toContain("\n");
    expect(formatted).not.toContain("\r");
    expect(formatted).toContain("\\n");
    expect(formatted).toContain("\\r\\n");
    expect(formatted).toBe(
      "[W-CPP-FALLBACK] Cプリプロセッサ 'gcc'（フルパス: C:\\\\msys64\\\\bin\\\\gcc.exe、決定理由: フォールバック）の実行が失敗したため（終了コード 1: fatal error: stdio.h: No such file\\nIn file included from foo.h:1:\\r\\nsyntax error）、'/root/foo.h' は未展開のまま型を抽出しました",
    );
  });

  it("cppFallback handles omitted options gracefully with default values", () => {
    const diagOmitted = cppFallback("/root/foo.h");
    expect(diagOmitted.severity).toBe("warning");
    expect(diagOmitted.code).toBe(W_CODES.CPP_FALLBACK);
    expect(diagOmitted.message).toBe(
      "Cプリプロセッサ 'gcc'を起動・実行できなかったため、'/root/foo.h' は未展開のまま型を抽出しました",
    );

    const diagEmptyOptions = cppFallback("/root/foo.h", {});
    expect(diagEmptyOptions.message).toBe(
      "Cプリプロセッサ 'gcc'を起動・実行できなかったため、'/root/foo.h' は未展開のまま型を抽出しました",
    );
  });
});

describe("resolveAddedReference", () => {
  it("resolves a manually-added file and its own recursive imports (第7C章7.7.2節)", async () => {
    const { gateway } = fakeGateway({
      "/root/extra.cdl": { canonicalPath: "/root/extra.cdl", content: 'import("nested.cdl");' },
      "nested.cdl": { canonicalPath: "/root/nested.cdl", content: "" },
    });

    const { references, diagnostics } = await resolveAddedReference(
      gateway,
      tecsgenGateway,
      "/root/A.cdl",
      toolInfo,
      "/root/extra.cdl",
      [],
    );

    expect(references.map((r) => r.path)).toEqual(["/root/extra.cdl", "/root/nested.cdl"]);
    expect(diagnostics).toEqual([]);
  });

  it("returns no references when the path is already loaded (#8 重複判定)", async () => {
    const { gateway, calls } = fakeGateway({
      "/root/extra.cdl": { canonicalPath: "/root/extra.cdl", content: "" },
    });

    const { references } = await resolveAddedReference(gateway, tecsgenGateway, "/root/A.cdl", toolInfo, "/root/extra.cdl", [
      "/root/extra.cdl", // すでに読み込み済み
    ]);

    expect(references).toEqual([]);
    expect(calls[0]).toEqual([{ kind: "manual", specifier: "/root/extra.cdl" }]); // 呼び出し自体は行うが結果は種付けで除外される
  });

  it("issues the initial request with kind:'manual'", async () => {
    const { gateway, calls } = fakeGateway({ "/root/extra.cdl": { canonicalPath: "/root/extra.cdl", content: "" } });

    await resolveAddedReference(gateway, tecsgenGateway, "/root/A.cdl", toolInfo, "/root/extra.cdl", []);

    expect(calls[0]).toEqual([{ kind: "manual", specifier: "/root/extra.cdl" }]);
  });
});

describe("tEV3Sample.tecsgen-opts real resolution", () => {
  it("loads tEV3Sample.tecsgen-opts and resolves all imported CDL files transitively", async () => {
    const optsPath = resolve("tests/hr-tecs/workspace/sd/tEV3Sample.tecsgen-opts");
    const fileService = new FileService({} as never);
    const parsed = await fileService.parseTecsgenOptionsFile(optsPath);

    expect(parsed.cdlFiles).toHaveLength(1);
    const editablePath = parsed.cdlFiles[0]!;
    expect(editablePath).toBe(resolve("tests/hr-tecs/workspace/sd/tEV3Sample.cdl"));

    const editableContent = readFileSync(editablePath, "utf-8");
    const realGateway = {
      resolveImports: (path: string, requests: readonly ImportRequest[], options: ImportResolutionOptions) =>
        fileService.resolveImports(path, requests, options),
    } as unknown as FileGateway;

    const { references, diagnostics } = await resolveAllImports(
      realGateway,
      tecsgenGateway,
      editablePath,
      editableContent,
      emptyToolInfoTecsgen(),
      parsed.importPaths,
    );

    expect(diagnostics.filter((d) => d.code === W_CODES.UNRESOLVED_REF_FILE)).toEqual([]);
    expect(references.length).toBeGreaterThan(0);
    const resolvedPaths = references.map((r) => r.path);
    // Directly imported
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/workspace/sd/VM1.cdl"));
    // Transitively imported from VM1.cdl
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/EV3_common.cdl"));
    // Transitively imported from EV3_common.cdl
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/include/kernel.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecsgen/tecsgen/tecs/mruby/tMruby.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tUltrasonicSensor.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tColorSensor.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tTouchSensor.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tGyroSensor.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tMotor.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tLCD.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tLED.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tButton.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tBattery.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tSpeaker.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tEV3Platform.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/mindstorms_ev3/tBalancer.cdl"));
    expect(resolvedPaths).toContain(resolve("tests/hr-tecs/tecs_lib/common/tSharedMemory.cdl"));
  });

  it("parses CDL files from tEV3Sample.tecsgen-opts and verifies cells, celltypes, and joins in TecscdeDocument", async () => {
    const optsPath = resolve("tests/hr-tecs/workspace/sd/tEV3Sample.tecsgen-opts");
    const fileService = new FileService({} as never);
    const parsed = await fileService.parseTecsgenOptionsFile(optsPath);

    const editablePath = parsed.cdlFiles[0]!;
    const editableContent = readFileSync(editablePath, "utf-8");
    const realGateway = {
      resolveImports: (path: string, requests: readonly ImportRequest[], options: ImportResolutionOptions) =>
        fileService.resolveImports(path, requests, options),
    } as unknown as FileGateway;

    const { references } = await resolveAllImports(
      realGateway,
      tecsgenGateway,
      editablePath,
      editableContent,
      emptyToolInfoTecsgen(),
      parsed.importPaths,
    );

    const sources: CdlSource[] = [
      ...references.map((r) => ({ text: r.content, fileName: r.path.replace(/.*[\\/]/, ""), editable: false })),
      { text: editableContent, fileName: editablePath.replace(/.*[\\/]/, ""), editable: true },
    ];

    const { document, diagnostics } = CdlDocumentLoader.loadSources(sources);

    // セル数・セルタイプの検証（参照先CDLも含め全60セル）
    expect(document.cellCount).toBe(60);

    // セル Mruby (セルタイプ: nMruby::tMruby [composite], リージョン: ::rDomainEV3)
    const mrubyCell = document.getCell(asCellId("Mruby"));
    expect(mrubyCell).toBeDefined();
    expect(mrubyCell?.name).toBe("Mruby");
    expect(mrubyCell?.celltypeName).toBe("nMruby::tMruby");
    expect(document.regions.findById(mrubyCell!.regionId)?.namespacePath).toBe("::rDomainEV3");
    expect(mrubyCell?.attrs["mrubyFile"]).toBeDefined();

    // セル MrubyTask1 (セルタイプ: tTask, リージョン: ::rDomainEV3)
    const taskCell = document.getCell(asCellId("MrubyTask1"));
    expect(taskCell).toBeDefined();
    expect(taskCell?.name).toBe("MrubyTask1");
    expect(taskCell?.celltypeName).toBe("tTask");
    expect(taskCell?.celltypeUnresolved).toBe(false);
    expect(document.regions.findById(taskCell!.regionId)?.namespacePath).toBe("::rDomainEV3");
    expect(taskCell?.cports.find((p) => p.name === "cBody")).toBeDefined();
    expect(taskCell?.eports.find((p) => p.name === "eTask")).toBeDefined();
    expect(taskCell?.attrs["taskAttribute"]).toBe('C_EXP("TA_ACT")');
    expect(taskCell?.attrs["priority"]).toBe('C_EXP("EV3_MRUBY_VM_PRIORITY")');
    expect(taskCell?.attrs["systemStackSize"]).toBe('C_EXP("MRUBY_VM_STACK_SIZE")');

    // The composite interface is resolved, so the unsupported warning is absent.
    expect(diagnostics.some((d) => d.code === W_CODES.COMPOSITE_UNSUPPORTED)).toBe(false);
    expect(document.getCelltype("nMruby::tMruby")?.eportTemplates.map((port) => port.name)).toContain("eMrubyBody");
    const composite = document.getCelltype("nMruby::tMruby")?.composite;
    expect(composite?.internalCells.map((cell) => cell.name)).toEqual(["MrubyVM", "MrubyTaskBody", "TLSFMalloc"]);
    expect(composite?.internalCells[0]?.bindings.some((binding) => binding.kind === "external" && binding.name === "cInit")).toBe(true);
    expect(composite?.portExports).toEqual([
      expect.objectContaining({ externalPortName: "eMrubyBody", cellName: "MrubyTaskBody", portName: "eMrubyBody" }),
    ]);
    const bridgeKernel = document.getCell(asCellId("BridgeKernel"));
    expect(bridgeKernel?.celltypeUnresolved).toBe(false);
    expect(bridgeKernel?.cports.map((port) => port.name)).toContain("cTECS");
    const bridgeJoin = document.getJoin(asJoinId("BridgeKernel.cTECS"));
    expect(bridgeJoin?.eportCellId).toBe(asCellId("HRP2Kernel"));
    expect(bridgeJoin?.eportName).toBe("eKernel");
    expect(diagnostics.filter((item) => item.code === W_CODES.UNRESOLVED_CELLTYPE && item.relatedCellId === bridgeKernel?.id)).toEqual([]);

    // セルタイプ一覧の検証
    expect(document.celltypeCount).toBeGreaterThan(10);
    const celltypes = document.celltypeValues().map((ct) => ct.name);
    expect(celltypes).toContain("tMrubyVM");
    expect(celltypes).toContain("tMrubyTaskBody");
    expect(celltypes).toContain("tTask");
    expect(celltypes).toContain("tKernel");
    expect(celltypes).toContain("tMotor");
    expect(celltypes).toContain("tLCD");
    expect(celltypes).toContain("tLED");
    expect(celltypes).toContain("tButton");
    expect(celltypes).toContain("tBattery");
    expect(celltypes).toContain("tSpeaker");
    expect(celltypes).toContain("tUltrasonicSensor");
    expect(celltypes).toContain("tGyroSensor");
    expect(celltypes).toContain("tColorSensor");
    expect(celltypes).toContain("tTouchSensor");
    expect(celltypes).toContain("tBalancer");
    expect(celltypes).toContain("tSharedMemory");

    // セルタイプのポート定義の検証
    const taskCelltype = document.getCelltype("tTask");
    expect(taskCelltype).toBeDefined();
    expect(taskCelltype?.cportTemplates.find((p) => p.name === "cBody")).toBeDefined();
    expect(taskCelltype?.eportTemplates.find((p) => p.name === "eTask")).toBeDefined();

    // 結合（セル間の接続）の検証
    expect(document.joinCount).toBe(31);
    const compositeJoin = document.getJoin(asJoinId("MrubyTask1.cBody"));
    expect(compositeJoin?.eportCellId).toBe(asCellId("Mruby"));
    expect(compositeJoin?.eportName).toBe("eMrubyBody");

    // 結合 1: LCD.cButton -> Button.eButton
    const lcdJoin = document.getJoin(asJoinId("LCD.cButton"));
    expect(lcdJoin).toBeDefined();
    expect(lcdJoin?.cellId).toBe(asCellId("LCD"));
    expect(lcdJoin?.cportName).toBe("cButton");
    expect(lcdJoin?.eportCellId).toBe(asCellId("Button"));
    expect(lcdJoin?.eportName).toBe("eButton");
    expect(lcdJoin?.bars.length).toBeGreaterThan(0);

    // 結合 2: EV3Task.cBody -> EV3Platform.eTaskBody
    const taskJoin = document.getJoin(asJoinId("EV3Task.cBody"));
    expect(taskJoin).toBeDefined();
    expect(taskJoin?.cellId).toBe(asCellId("EV3Task"));
    expect(taskJoin?.cportName).toBe("cBody");
    expect(taskJoin?.eportCellId).toBe(asCellId("EV3Platform"));
    expect(taskJoin?.eportName).toBe("eTaskBody");
    expect(taskJoin?.bars.length).toBeGreaterThan(0);

    // セル側ポートへの結合ID逆参照の検証
    const lcdCell = document.getCell(asCellId("LCD"));
    expect(lcdCell?.cports.find((p) => p.name === "cButton")?.joinId).toBe(asJoinId("LCD.cButton"));
    const buttonCell = document.getCell(asCellId("Button"));
    expect(buttonCell?.eports.find((p) => p.name === "eButton")?.joinIds).toContain(asJoinId("LCD.cButton"));

    const ev3TaskCell = document.getCell(asCellId("EV3Task"));
    expect(ev3TaskCell?.cports.find((p) => p.name === "cBody")?.joinId).toBe(asJoinId("EV3Task.cBody"));
    const platformCell = document.getCell(asCellId("EV3Platform"));
    expect(platformCell?.eports.find((p) => p.name === "eTaskBody")?.joinIds).toContain(asJoinId("EV3Task.cBody"));
  });

  it("resolves all imports without warnings when restoring session from referencePaths (no extraImportPaths)", async () => {
    const fileService = new FileService({} as unknown as Electron.BrowserWindow);
    const optsPath = join(process.cwd(), "tests", "hr-tecs", "workspace", "sd", "tEV3Sample.tecsgen-opts");
    const parsed = await fileService.parseTecsgenOptionsFile(optsPath);

    const editablePath = parsed.cdlFiles[0]!;
    const editableContent = readFileSync(editablePath, "utf-8");

    // 1回目のセッション（オプションファイルから開いて全参照を解決）
    const initialGateway = {
      resolveImports: (path: string, requests: readonly ImportRequest[], options: ImportResolutionOptions) =>
        fileService.resolveImports(path, requests, options),
      saveSession: vi.fn(),
    } as unknown as FileGateway;

    const { references: initialRefs } = await resolveAllImports(
      initialGateway,
      tecsgenGateway,
      editablePath,
      editableContent,
      emptyToolInfoTecsgen(),
      parsed.importPaths,
    );

    // 2回目のセッション（アプリ再起動時: settings.json の referencePaths + editablePath を openPaths で開く）
    const savedReferencePaths = initialRefs.map((r) => r.path);
    const allPaths = [...savedReferencePaths, editablePath];
    const restoredOpenResult = await fileService.openPaths(allPaths);

    const store = new AppStore();
    const restoreGateway = {
      resolveImports: (path: string, requests: readonly ImportRequest[], options: ImportResolutionOptions) =>
        fileService.resolveImports(path, requests, options),
      saveSession: vi.fn(),
    } as unknown as FileGateway;

    // セッション復元時は lastSession.extraImportPaths が restoredOpenResult.extraImportPaths として渡される
    await applyOpenResult(store, restoreGateway, tecsgenGateway, {
      ...restoredOpenResult,
      extraImportPaths: parsed.importPaths,
    });

    const report = store.getReport();
    expect(report.errorCount).toBe(0);
    expect(report.items.filter((d) => d.code === W_CODES.UNRESOLVED_REF_FILE)).toEqual([]);

    const doc = store.getDocument();
    expect(doc.getCell(asCellId("Mruby"))?.editable).toBe(true);
    expect(store.getReferenceFilePaths()).toContain(resolve("tests/hr-tecs/workspace/sd/VM1.cdl"));
    const movedMruby = doc.withCell(doc.getCell(asCellId("Mruby"))!.moveTo(20, 20));
    expect(CdlSerializer.serializeSource(movedMruby, resolve("tests/hr-tecs/workspace/sd/VM1.cdl"))).toContain("cInit = VM_TECSInitializer.eInitialize;");
    const renamedMruby = new RenameCellCommand(asCellId("Mruby"), "RenamedMruby").apply(doc);
    expect(CdlSerializer.serializeSource(renamedMruby, resolve("tests/hr-tecs/workspace/sd/VM1.cdl"))).toContain("cInit = VM_TECSInitializer.eInitialize;");
    expect(doc.cellCount).toBe(60);
    expect(doc.celltypeCount).toBe(84);
    expect(doc.joinCount).toBe(31);
  });
});
