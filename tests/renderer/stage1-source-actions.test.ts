import { describe, expect, it, vi } from "vitest";
import { AppStore } from "../../src/renderer/app/store";
import { addAsReference, applyOpenResult, newDocument, removeReference, save, saveAs } from "../../src/renderer/app/file-actions";
import { AddCellCommand, DeleteCommand, EditAttrCommand, MoveCellsCommand } from "../../src/renderer/commands/cell-commands";
import { CdlSerializer } from "../../src/renderer/cdl/serializer";
import { asCellId } from "../../src/renderer/model/ids";
import type { FileGateway } from "../../src/renderer/gateways/file-gateway";
import type { TecsgenGateway } from "../../src/renderer/gateways/tecsgen-gateway";
import type { ImportRequest, ImportResolutionOptions, ResolvedImport } from "../../src/shared/ipc-types";

const main = "signature sMain { void run(void); }; celltype tMain { entry sMain e; }; cell tMain Main {};";
const reference = "// reference body\r\ncelltype tRef { attr { int count; }; };\r\ncell tRef Ref { count = 1; };\r\n";
const tool = {} as TecsgenGateway;
function setup() {
  const gateway = {
    resolveImports: vi.fn(async (_source: string, _requests: readonly ImportRequest[], _options: ImportResolutionOptions): Promise<ResolvedImport[]> => []),
    save: vi.fn(async (_path: string, _content: string) => {}),
    readDefinitionFile: vi.fn(async (path: string) => ({ path, content: reference })),
    saveAs: vi.fn(async (_content: string, _name: string) => "/new.cdl"),
    saveSession: vi.fn(async () => {}), confirmDiscardChanges: vi.fn(async () => true),
  };
  return { store: new AppStore(), gateway, file: gateway as unknown as FileGateway };
}
async function load(store: AppStore, file: FileGateway) {
  await applyOpenResult(store, file, tool, { editable: { path: "/main.cdl", content: main },
    references: [{ path: "/ref.cdl", content: reference }] });
}

describe("stage1 source actions", () => {
  it.each(["discard", "save"] as const)("removes and re-adds a directly loaded CDL after %s", async (choice) => {
    const { store, gateway, file } = setup();
    await applyOpenResult(store, file, tool, { editable: { path: "/main.cdl", content: main }, references: [] });
    let disk = reference;
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({
      request, canonicalPath: "/ref.cdl", content: disk,
    })));
    gateway.save.mockImplementation(async (_path, content) => { disk = content; });
    await addAsReference(store, file, tool, "/ref.cdl");
    store.dispatch(new EditAttrCommand(asCellId("Ref"), "count", "42"));
    store.dispatch(new MoveCellsCommand([asCellId("Main")], 5, 0));
    const before = store.getDocument();
    await removeReference(store, file, tool, "/ref.cdl", async () => "cancel");
    expect(store.getDocument()).toEqual(before);
    await removeReference(store, file, tool, "/ref.cdl", async () => choice);
    expect(store.getReferenceFilePaths()).toEqual([]);
    expect(store.getSessionSnapshot().sourceOrder).toEqual(["/main.cdl"]);
    expect(store.getDocument().getCell(asCellId("Main"))).toEqual(before.getCell(asCellId("Main")));
    expect(store.isSourceDirty("/main.cdl")).toBe(true);
    expect(gateway.save).toHaveBeenCalledTimes(choice === "save" ? 1 : 0);
    await addAsReference(store, file, tool, "/ref.cdl");
    expect(store.getDocument().getCell(asCellId("Ref"))?.attrs.count).toBe(choice === "save" ? "42" : "1");
    expect(store.isSourceDirty("/ref.cdl")).toBe(false);
  });

  it("keeps a CDL reachable through import when its direct root is removed", async () => {
    const { store, gateway, file } = setup();
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({
      request, canonicalPath: "/ref.cdl", content: reference,
    })));
    await applyOpenResult(store, file, tool, {
      editable: { path: "/main.cdl", content: 'import("ref.cdl"); ' + main }, references: [],
    });
    expect(store.getReferenceRoots().direct).toEqual([]);
    await addAsReference(store, file, tool, "/ref.cdl");
    expect(store.getReferenceRoots().direct).toEqual(["/ref.cdl"]);
    await removeReference(store, file, tool, "/ref.cdl", async () => "cancel");
    expect(store.getSessionSnapshot().referenceRoots?.direct).toEqual([]);
    expect(store.getReferenceFilePaths()).toEqual(["/ref.cdl"]);
    expect(store.getDocument().getCell(asCellId("Ref"))).toBeDefined();
  });

  it("preserves the active document on write failure and when a remaining cell depends on the reference", async () => {
    const { store, gateway, file } = setup();
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({
      request, canonicalPath: "/ref.cdl", content: reference,
    })));
    await applyOpenResult(store, file, tool, { editable: { path: "/main.cdl", content: main }, references: [] });
    await addAsReference(store, file, tool, "/ref.cdl");
    store.dispatch(new EditAttrCommand(asCellId("Ref"), "count", "42"));
    const before = store.getDocument();
    gateway.save.mockRejectedValueOnce(new Error("write failed"));
    await expect(removeReference(store, file, tool, "/ref.cdl", async () => "save")).rejects.toThrow("write failed");
    expect(store.getDocument()).toEqual(before);
    store.dispatch(new AddCellCommand("tRef", 20, 30));
    const dependent = store.getDocument();
    await expect(removeReference(store, file, tool, "/ref.cdl", async () => "discard")).rejects.toThrow("依存関係");
    expect(store.getDocument()).toEqual(dependent);
    expect(store.isSourceDirty("/ref.cdl")).toBe(true);
  });

  it("writes only the changed reference after deleting its cell", async () => {
    const { store, gateway, file } = setup();
    await load(store, file);
    store.dispatch(new DeleteCommand([asCellId("Ref")]));
    await save(store, file);
    expect(gateway.save.mock.calls.map(([path]) => path)).toEqual(["/ref.cdl"]);
    expect(gateway.save.mock.calls[0]![1]).not.toContain("cell tRef Ref");
    expect(store.isDirty()).toBe(false);
    await save(store, file);
    expect(gateway.save).toHaveBeenCalledTimes(1);
  });

  it("retries only the failed CDL after a partial write", async () => {
    const { store, gateway, file } = setup();
    await load(store, file);
    store.dispatch(new MoveCellsCommand([asCellId("Main"), asCellId("Ref")], 5, 0));
    gateway.save.mockImplementation(async (path) => {
      if (path === "/ref.cdl") throw new Error("write failed");
    });
    await expect(save(store, file)).rejects.toMatchObject({
      failed: [{ path: "/ref.cdl", reason: "write failed" }],
      saved: ["/main.cdl"],
    });
    expect(store.isSourceDirty("/main.cdl")).toBe(false);
    expect(store.isSourceDirty("/ref.cdl")).toBe(true);
    gateway.save.mockReset();
    await save(store, file);
    expect(gateway.save.mock.calls.map(([path]) => path)).toEqual(["/ref.cdl"]);
    expect(store.isDirty()).toBe(false);
  });

  it("clears the primary while retaining reference bodies, unsaved model edits and saved baselines", async () => {
    const { store, gateway, file } = setup(); await load(store, file);
    store.dispatch(new EditAttrCommand(asCellId("Ref"), "count", "42"));
    const body = CdlSerializer.serializeSource(store.getDocument(), "/ref.cdl");
    const template = store.getDocument().sourceTemplates.get("/ref.cdl")!;
    expect(body).toContain("count = 42;");
    await newDocument(store, file);
    expect(store.getDocument().getCell(asCellId("Main"))).toBeUndefined();
    expect(store.getDocument().getCell(asCellId("Ref"))?.attrs.count).toBe("42");
    expect(store.getDocument().sourceTemplates.get("/ref.cdl")).toBe(template);
    expect(template.text).toBe(reference);
    expect(CdlSerializer.serializeSource(store.getDocument(), "/ref.cdl")).toBe(body);
    expect(store.isSourceDirty("/ref.cdl")).toBe(true);
    expect(store.isSourceDirty(null)).toBe(false);
    expect(store.isDirty()).toBe(true);
    expect(store.getSessionSnapshot().sourceOrder).toEqual(["/ref.cdl"]);
    await saveAs(store, file); await save(store, file);
    expect(gateway.save.mock.calls.find(([path]) => path === "/ref.cdl")?.[1]).toBe(body);
    expect(store.isDirty()).toBe(false);
  });

  it("keeps cancellation unchanged and clears a document without references to a clean empty primary", async () => {
    const { store, gateway, file } = setup(); await load(store, file);
    store.dispatch(new MoveCellsCommand([asCellId("Main")], 5, 0));
    const before = store.getDocument(); gateway.confirmDiscardChanges.mockResolvedValueOnce(false);
    await newDocument(store, file);
    expect(store.getDocument()).toEqual(before); expect(store.isDirty()).toBe(true);
    await applyOpenResult(store, file, tool, { editable: { path: "/main.cdl", content: main }, references: [] });
    await newDocument(store, file);
    expect(store.getDocument().cellCount).toBe(0); expect(store.isDirty()).toBe(false);
    expect(store.getSessionSnapshot()).toMatchObject({ editablePath: null, referencePaths: [], sourceOrder: [] });
  });

  it("adds recursive references to an unsaved primary without changing its identity or checkpoint", async () => {
    const { store, gateway, file } = setup(); await load(store, file); await newDocument(store, file);
    store.dispatch(new MoveCellsCommand([asCellId("Ref")], 5, 0));
    const body = CdlSerializer.serializeSource(store.getDocument(), "/ref.cdl");
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({ request,
      canonicalPath: request.specifier === "nested.cdl" ? "/added/nested.cdl" : request.specifier,
      content: request.specifier === "/added/extra.cdl" ? 'import("nested.cdl"); celltype tExtra {};' : "celltype tNested {};",
    })));
    await addAsReference(store, file, tool, "/added/extra.cdl");
    expect(store.filePath).toBeNull(); expect(store.getDocument().primarySourceKey).toBeNull();
    expect(store.getReferenceFilePaths()).toEqual(["/ref.cdl", "/added/extra.cdl", "/added/nested.cdl"]);
    expect(gateway.resolveImports.mock.calls.some(([source, requests]) => source === "/added/extra.cdl" &&
      requests.some((request) => request.specifier === "nested.cdl"))).toBe(true);
    expect(CdlSerializer.serializeSource(store.getDocument(), "/ref.cdl")).toBe(body);
    expect(store.isSourceDirty("/ref.cdl")).toBe(true);
    expect(store.isSourceDirty(null)).toBe(false);
    expect(store.isSourceDirty("/added/extra.cdl")).toBe(false);
  });

  it("preserves unsaved anonymous-primary cells while adding and treats duplicate aliases as a no-op", async () => {
    const { store, gateway, file } = setup(); await load(store, file); await newDocument(store, file);
    store.dispatch(new AddCellCommand("tRef", 20, 30));
    const cell = store.getDocument().getCell(asCellId("Ref1"))!;
    expect(cell.locale).toBeUndefined(); expect(store.isSourceDirty(null)).toBe(true);
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({ request,
      canonicalPath: "/added/extra.cdl", content: "celltype tExtra {};",
    })));
    await addAsReference(store, file, tool, "/added/extra.cdl");
    expect(store.getDocument().getCell(cell.id)).toEqual(cell);
    expect(store.isSourceDirty(null)).toBe(true); expect(store.filePath).toBeNull();
    expect(store.getSessionSnapshot().sourceOrder).toEqual(["/ref.cdl", "/added/extra.cdl"]);
    const session = store.getSessionSnapshot(); const document = store.getDocument();
    gateway.saveSession.mockClear();
    await addAsReference(store, file, tool, "/added/./extra.cdl");
    expect(store.getDocument()).toEqual(document); expect(store.getSessionSnapshot()).toEqual(session);
    expect(gateway.saveSession).not.toHaveBeenCalled();
  });

  it("adds to a new empty diagram and to a determined dirty primary without changing their checkpoints", async () => {
    for (const determined of [false, true]) {
      const { store, gateway, file } = setup();
      if (determined) {
        await load(store, file); store.dispatch(new MoveCellsCommand([asCellId("Main")], 5, 0));
      }
      const primary = store.getDocument().cellValues().find((cell) => cell.name === "Main");
      gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({ request,
        canonicalPath: "/added/extra.cdl", content: "celltype tExtra {};",
      })));
      await addAsReference(store, file, tool, "/added/extra.cdl");
      expect(store.filePath).toBe(determined ? "/main.cdl" : null);
      expect(store.getDocument().getCell(asCellId("Main"))).toEqual(primary);
      expect(store.isDirty()).toBe(determined);
      expect(store.getReferenceFilePaths()).toContain("/added/extra.cdl");
    }
  });

  // 三者相違一覧 5-4（2026-11-17 決定）: 追加したCDLのimportが解決できなくても、通常の開く経路と同じく
  // 警告にして追加を続ける。追加したCDL自身が見つからないときだけ、旧状態を保って通知する。
  it("adds the file and warns when an import inside the added file cannot be resolved", async () => {
    const { store, gateway, file } = setup(); await load(store, file);
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) =>
      request.kind === "manual" ? { request, canonicalPath: "/added/extra.cdl", content: 'import("missing.cdl"); celltype tExtra {};' }
        : { request, error: "not-found" as const }));
    await addAsReference(store, file, tool, "/added/extra.cdl");
    expect(store.getReferenceFilePaths()).toContain("/added/extra.cdl");
    expect(store.getReport().items.some((item) => item.code === "W-UNRESOLVED-REF-FILE")).toBe(true);
    expect(gateway.saveSession).toHaveBeenCalled();
  });

  it("is not blocked by an unresolved import that the primary already has", async () => {
    const { store, gateway, file } = setup();
    await applyOpenResult(store, file, tool, { editable: { path: "/main.cdl", content: `import("gone.cdl"); ${main}` }, references: [] });
    expect(store.getReport().items.some((item) => item.code === "W-UNRESOLVED-REF-FILE")).toBe(true);
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) =>
      request.kind === "manual" ? { request, canonicalPath: "/added/extra.cdl", content: "celltype tExtra {};" }
        : { request, error: "not-found" as const }));
    await addAsReference(store, file, tool, "/added/extra.cdl");
    expect(store.getReferenceFilePaths()).toContain("/added/extra.cdl");
    expect(store.getReport().items.filter((item) => item.code === "W-UNRESOLVED-REF-FILE")).toHaveLength(1); // 重複しない
  });

  it("keeps the diagram and session and tells the user when the added file itself cannot be found", async () => {
    const { store, gateway, file } = setup(); await load(store, file);
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({ request, error: "not-found" as const })));
    const before = store.getDocument(); const session = store.getSessionSnapshot();
    gateway.saveSession.mockClear();
    await addAsReference(store, file, tool, "/added/gone.cdl");
    expect(store.getDocument()).toEqual(before); expect(store.getSessionSnapshot()).toEqual(session);
    expect(gateway.saveSession).not.toHaveBeenCalled();
    expect(store.getReport().items.some((item) => item.code === "W-UNRESOLVED-REF-FILE" && item.message.includes("gone.cdl"))).toBe(true);
  });

  // 三者相違一覧 5-5（2026-11-17 決定）: optsの相対 -I・-S は、開いた直後と同じく optsのあるディレクトリを基点にする。
  it("resolves the relative import paths of the options file against its directory when adding", async () => {
    const { store, gateway, file } = setup();
    await applyOpenResult(store, file, tool, { editable: { path: "/proj/src/main.cdl", content: main }, references: [],
      extraImportPaths: ["../inc", "/abs/inc"], optionsFilePath: "/proj/build/opts.tecsgen-opts" });
    gateway.resolveImports.mockClear();
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({ request,
      canonicalPath: "/added/extra.cdl", content: "celltype tExtra {};" })));
    await addAsReference(store, file, tool, "/added/extra.cdl");
    const options = gateway.resolveImports.mock.calls[0]![2];
    expect(options.importPaths).toEqual(expect.arrayContaining(["/proj/build/../inc", "/abs/inc"]));
    expect(options.importPaths).not.toContain("../inc");
    expect(store.getExtraImportPaths()).toEqual(["../inc", "/abs/inc"]); // ストアの原文は変えない
  });

  // v0.2.6 の不具合（段3の取り出しで、区切り文字が `/` だけになった）の回帰テスト: Windows のパス（`\`区切り）でも、
  // optsのファイル名を取り除いた親ディレクトリを基点にし、ドライブ付きの絶対パスはそのまま使う。
  it("takes the directory of a Windows options file path as the base, and keeps drive-letter absolute paths as they are", async () => {
    const { store, gateway, file } = setup();
    await applyOpenResult(store, file, tool, { editable: { path: "C:\\proj\\src\\main.cdl", content: 'import("x.cdl");\n' + main }, references: [],
      extraImportPaths: ["../inc", "..\\inc2", "D:\\abs\\inc"], optionsFilePath: "C:\\proj\\build\\opts.tecsgen-opts" });
    const options = gateway.resolveImports.mock.calls[0]![2];
    expect(options.importPaths).toEqual(expect.arrayContaining(["C:\\proj\\build/../inc", "C:\\proj\\build/..\\inc2", "D:\\abs\\inc"]));
    expect(options.importPaths.some((path) => path.includes("opts.tecsgen-opts"))).toBe(false);
  });

  it("uses the added file's own tool_info and parent to resolve its imports without a primary", async () => {
    const { store, gateway, file } = setup();
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({ request,
      canonicalPath: request.kind === "manual" ? "/added/extra.cdl" : "/added/includes/nested.cdl",
      content: request.kind === "manual" ? '__tool_info__("tecsgen") { "import_path": ["includes"] }\nimport("nested.cdl");' : "",
    })));
    await addAsReference(store, file, tool, "/added/extra.cdl");
    const recursive = gateway.resolveImports.mock.calls.find(([, requests]) => requests.some((request) => request.kind === "import"));
    expect(recursive?.[0]).toBe("/added/extra.cdl");
    expect(recursive?.[2].importPaths).toEqual(["includes"]);
  });

  it("keeps imported C-header types when adding the first reference without a primary", async () => {
    const { store, gateway, file } = setup();
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({ request,
      canonicalPath: request.kind === "manual" ? "/added/extra.cdl" : "/added/types.h",
      content: request.kind === "manual" ? 'import_C("types.h"); signature sAdded { Added get(void); };' : "typedef int Added;",
    })));
    const tecsgen = { preprocess: vi.fn(async () => ({ stdout: "typedef int Added;", stderr: "", exitCode: 0, executableFound: true })) } as unknown as TecsgenGateway;
    await addAsReference(store, file, tecsgen, "/added/extra.cdl");
    expect(store.getPortTypeIndex().signatures.get("sAdded")?.valid).toBe(true);
    expect(store.filePath).toBeNull();
  });

  it("retains the added root context through nested C imports during whole-document validation", async () => {
    const { store, gateway, file } = setup();
    const extra = '__tool_info__("tecsgen") { "cpp": "root-cpp", "import_path": ["root-includes"] }\nimport("nested.cdl");';
    const nested = 'import_C("types.h"); signature sNested { Nested get(void); };';
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => ({ request,
      canonicalPath: request.kind === "manual" ? "/added/extra.cdl" : request.kind === "import" ? "/added/nested.cdl" : "/added/types.h",
      content: request.kind === "manual" ? extra : request.kind === "import" ? nested : "typedef int Nested;",
    })));
    const preprocess = vi.fn(async (_path: string, cpp?: string) => ({
      stdout: cpp === "root-cpp" ? "typedef int Nested;" : "typedef int Wrong;", stderr: "", exitCode: 0, executableFound: true,
    }));
    await addAsReference(store, file, { preprocess } as unknown as TecsgenGateway, "/added/extra.cdl");
    expect(store.getPortTypeIndex().signatures.get("sNested")?.valid).toBe(true);
    expect(preprocess.mock.calls.every(([, cpp]) => cpp === "root-cpp")).toBe(true);
    expect(gateway.resolveImports.mock.calls.filter(([, requests]) => requests.some((request) => request.kind === "import_C"))
      .every(([source, , options]) => source === "/added/nested.cdl" && options.importPaths.includes("root-includes"))).toBe(true);
  });

  // 三者相違一覧 5-4: 全体の再解決で未解決になったimportも、追加を止めず警告にする（通常の開く経路と同じ）。
  it("applies the add with a warning when whole-document validation loses an import after successful discovery", async () => {
    const { store, gateway, file } = setup();
    let imports = 0;
    gateway.resolveImports.mockImplementation(async (_source, requests) => requests.map((request) => {
      if (request.kind === "manual") return { request, canonicalPath: "/added/extra.cdl", content: 'import("nested.cdl");' };
      if (request.specifier === "nested.cdl") {
        return { request, canonicalPath: "/added/nested.cdl", content: 'import("leaf.cdl");' };
      }
      return ++imports === 1 ? { request, canonicalPath: "/added/leaf.cdl", content: "" } : { request, error: "not-found" };
    }));
    await addAsReference(store, file, tool, "/added/extra.cdl");
    expect(store.getReferenceFilePaths()).toContain("/added/extra.cdl");
    expect(store.getReport().items.some((item) => item.code === "W-UNRESOLVED-REF-FILE")).toBe(true);
    expect(gateway.saveSession).toHaveBeenCalled();
  });

  it("ignores a delayed add when a newer edit changes the current anonymous primary", async () => {
    const { store, gateway, file } = setup(); await load(store, file); await newDocument(store, file);
    let resolve!: (results: ResolvedImport[]) => void;
    gateway.resolveImports.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    gateway.saveSession.mockClear();
    const adding = addAsReference(store, file, tool, "/added/extra.cdl");
    store.dispatch(new AddCellCommand("tRef", 20, 30));
    const before = store.getDocument();
    resolve([{ request: { kind: "manual", specifier: "/added/extra.cdl" }, canonicalPath: "/added/extra.cdl", content: "celltype tExtra {};" }]);
    await adding;
    expect(store.getDocument()).toEqual(before); expect(store.getReferenceFilePaths()).toEqual(["/ref.cdl"]);
    expect(gateway.saveSession).not.toHaveBeenCalled();
  });

  it("removes joins touching cleared primary cells and retains internal reference joins with consistent ports", async () => {
    const { store, file } = setup();
    await applyOpenResult(store, file, tool, { editable: { path: "/main.cdl", content: "cell t Primary {};" },
      references: [{ path: "/ref.cdl", content: "signature s { void f(void); }; celltype t { call s c; entry s e; };\n" +
        "cell t A { c = B.e; }; cell t B { c = Primary.e; };" }] });
    expect(store.getDocument().joinCount).toBe(2);
    await newDocument(store, file);
    expect(store.getDocument().joinCount).toBe(1);
    expect(store.getDocument().getCell(asCellId("B"))?.cports[0]?.joinId).toBeNull();
    expect(store.getDocument().getCell(asCellId("A"))?.cports[0]?.joinId).not.toBeNull();
    expect(store.getReport().items.filter((entry) => entry.severity === "error")).toEqual([]);
  });
});
