// [[TECSCDE-DT-EL内部仕様]] 第7章 — FileService の単体テスト。
// dialog はモックし、fs は実際の一時ディレクトリに対して行う
// （atomic write を tmpファイル→renameという実際のファイルシステム操作として検証するため）。

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FileService } from "../../src/main/file-service.js";

const pdfRender = vi.hoisted(() => vi.fn());
vi.mock("../../src/main/pdf-exporter.js", () => ({ PdfExporter: { render: pdfRender } }));

const showOpenDialog = vi.fn();
const showSaveDialog = vi.fn();
const showMessageBox = vi.fn();
const getPath = vi.fn();

// vi.mock はvitestによりファイル先頭へホイストされるため、上の import より前に
// 評価される（electronモジュールへの実依存を持たずにFileServiceを検証できる）。
// app.getPath('userData')は7.6.6節のsaveAppSettings()（chooseFolder経由）が使う。
vi.mock("electron", () => ({
  dialog: {
    showOpenDialog: (...args: unknown[]) => showOpenDialog(...args),
    showSaveDialog: (...args: unknown[]) => showSaveDialog(...args),
    showMessageBox: (...args: unknown[]) => showMessageBox(...args),
  },
  app: {
    getPath: (...args: unknown[]) => getPath(...args),
  },
}));

it("reads a diagnostic source as text and rejects relative paths and directories", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tecscde-diagnostic-view-"));
  try {
    const source = join(directory, "source.cdl");
    writeFileSync(source, Buffer.from([0x93, 0xfa, 0x0d, 0x0a]));
    const service = new FileService({} as never);
    await expect(service.readTextForView(source)).resolves.toEqual({ path: source, content: "日\r\n", legacyEncoding: "Shift_JIS" });
    await expect(service.readTextForView("source.cdl")).rejects.toThrow("絶対パス");
    await expect(service.readTextForView(directory)).rejects.toThrow("通常ファイル");
    await expect(service.readTextForView(join(directory, "missing.cdl"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(readdirSync(directory)).toEqual(["source.cdl"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("FileService", () => {
  let dir: string;
  let localAppDataDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tecscde-dt-el-"));
    localAppDataDir = mkdtempSync(join(tmpdir(), "tecscde-dt-el-localappdata-"));
    showOpenDialog.mockReset();
    showSaveDialog.mockReset();
    showMessageBox.mockReset();
    pdfRender.mockReset();
    getPath.mockReset().mockReturnValue(dir);
    // このマシン自体がWindowsのため、app-settings.tsのLOCALAPPDATA分岐（2026-09-22）が
    // 実際のユーザーのAppDataへ書き込まないよう、一時ディレクトリへ差し替えて分離する。
    vi.stubEnv("LOCALAPPDATA", localAppDataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    rmSync(localAppDataDir, { recursive: true, force: true });
  });

  it("save() writes via a temp file then renames it (atomic write)", async () => {
    const target = join(dir, "out.cde");
    const service = new FileService({} as never);

    await service.save(target, "hello");

    expect(readFileSync(target, "utf-8")).toBe("hello");
    // 一時ファイルが残っていないこと（renameで消費された）
    const leftovers = readdirSync(dir).filter((f) => f.includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("serializes concurrent writes and reads the last accepted content", async () => {
    const target = join(dir, "queued.cde");
    const firstService = new FileService({} as never);
    const secondService = new FileService({} as never);
    const first = firstService.save(target, "first");
    const second = secondService.save(join(dir, "sub", "..", "queued.cde"), "second");
    const read = firstService.openPath(target);
    await Promise.all([first, second]);
    expect((await read).editable.content).toBe("second");
    expect(readFileSync(target, "utf-8")).toBe("second");
  });

  it("stops admitting writes during close and resumes after cancellation", async () => {
    const target = join(dir, "out.cde");
    const service = new FileService({} as never);
    const pending = service.save(target, "accepted");
    service.setWriteAcceptance(false);
    await expect(service.save(target, "rejected")).rejects.toThrow();
    await service.waitForWrites();
    await pending;
    expect(readFileSync(target, "utf-8")).toBe("accepted");
    service.setWriteAcceptance(true);
    await service.save(target, "resumed");
    expect(readFileSync(target, "utf-8")).toBe("resumed");
  });

  it("waits for an already admitted SaveAs dialog and its write when admission closes", async () => {
    const target = join(dir, "chosen.cde");
    let choose!: (result: { canceled: boolean; filePath: string }) => void;
    showSaveDialog.mockReturnValue(new Promise((resolve) => { choose = resolve; }));
    const service = new FileService({} as never);
    const save = service.saveAsDialog("untitled.cde", "accepted");
    service.setWriteAcceptance(false);
    let drained = false;
    const drain = service.waitForWrites().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    choose({ canceled: false, filePath: target });
    expect(await save).toBe(target);
    await drain;
    expect(readFileSync(target, "utf-8")).toBe("accepted");
  });

  it("returns a failed write to its caller but permits later writes to the same destination", async () => {
    const target = join(dir, "new", "out.cde");
    const service = new FileService({} as never);
    await expect(service.save(target, "failed")).rejects.toThrow();
    mkdirSync(join(dir, "new"));
    const receipt = await service.saveWithReceipt(target, "recovered");
    expect(receipt.writeSequence).toBe(2);
    expect(readFileSync(target, "utf-8")).toBe("recovered");
  });

  it("opens an explicit primary without changing source order, and supports a null primary", async () => {
    const primary = join(dir, "a.cdl");
    const reference = join(dir, "b.cdl");
    writeFileSync(primary, "A");
    writeFileSync(reference, "B");
    const service = new FileService({} as never);
    const result = await service.openBatch({ primaryPath: primary, referencePaths: [reference], sourceOrder: [primary, reference] });
    expect(result.primarySourceKey).toBe(primary);
    expect(result.sources?.map((source) => source.path)).toEqual([primary, reference]);
    expect(result.editable.path).toBe(primary);
    const referencesOnly = await service.openBatch({ primaryPath: null, referencePaths: [reference], sourceOrder: [reference] });
    expect(referencesOnly.primarySourceKey).toBeNull();
    expect(referencesOnly.references).toEqual([{ path: reference, content: "B" }]);
    const empty = await service.openBatch({ primaryPath: null, referencePaths: [], sourceOrder: [] });
    expect(empty.sources).toEqual([]);
    expect(empty.primarySourceKey).toBeNull();
    await expect(service.openBatch({ primaryPath: primary, referencePaths: [reference], sourceOrder: [primary] })).rejects.toThrow();
  });

  it("openPaths derives primary before stable deduplication of A, B, A", async () => {
    const a = join(dir, "a.cdl");
    const b = join(dir, "b.cdl");
    writeFileSync(a, "A"); writeFileSync(b, "B");
    const service = new FileService({} as never);
    const result = await service.openPaths([a, b, a]);
    expect(result.primarySourceKey).toBe(a);
    expect(result.sourceOrder).toEqual([a, b]);
    expect(result.sources).toEqual([{ path: a, content: "A" }, { path: b, content: "B" }]);
    expect(result.references).toEqual([{ path: b, content: "B" }]);
  });

  it.skipIf(process.platform !== "win32")("uses sourceOrder spelling for the primary canonical key on Windows", async () => {
    const primary = join(dir, "primary.cdl");
    writeFileSync(primary, "A");
    const service = new FileService({} as never);
    const spelling = primary.toUpperCase();
    const result = await service.openBatch({ primaryPath: primary, referencePaths: [], sourceOrder: [spelling] });
    expect(result.primarySourceKey).toBe(spelling);
    expect(result.editable.path).toBe(result.primarySourceKey);
    expect(result.sourceOrder).toEqual([spelling]);
  });

  it("resolves an absolute include directory independently of the primary directory", async () => {
    const includes = join(dir, "opts", "include");
    mkdirSync(includes, { recursive: true });
    const target = join(includes, "types.cdl");
    writeFileSync(target, "celltype tExample {};");
    const service = new FileService({} as never);
    const request = { kind: "import" as const, specifier: "types.cdl" };
    const result = await service.resolveImports(join(dir, "sources", "main.cdl"), [request], { importPaths: [includes] });
    expect(result).toEqual([{ request, canonicalPath: target, content: "celltype tExample {};" }]);
  });

  it("reports the encoding of sources that are not UTF-8 (外部仕様5.4節)", async () => {
    const file = (name: string, bytes: number[]) => { const path = join(dir, name); writeFileSync(path, Buffer.from(bytes)); return path; };
    const sjis = file("sjis.cdl", [0x2f, 0x2f, 0x93, 0xfa]), eucjp = file("eucjp.cdl", [0x2f, 0x2f, 0xc6, 0xfc, 0xcb, 0xdc]);
    const utf8 = file("utf8.cdl", [0x2f, 0x2f, 0xe6, 0x97, 0xa5]);
    const service = new FileService({} as never);
    const { sources } = await service.openPaths([sjis, eucjp, utf8]);
    expect(sources).toEqual([
      { path: sjis, content: "//日", legacyEncoding: "Shift_JIS" }, { path: eucjp, content: "//日本", legacyEncoding: "EUC-JP" }, { path: utf8, content: "//日" },
    ]);
    const request = { specifier: "sjis.cdl", isSystem: false, kind: "import" } as const;
    const [found] = await service.resolveImports(utf8, [request], { importPaths: [dir] });
    expect(found).toEqual({ request, canonicalPath: sjis, content: "//日", legacyEncoding: "Shift_JIS" });
  });

  it("saveAsDialog returns null when the user cancels, without writing anything", async () => {
    showSaveDialog.mockResolvedValue({ canceled: true });
    const service = new FileService({} as never);

    const result = await service.saveAsDialog("untitled.cde", "content");

    expect(result).toBeNull();
  });

  it("chooseSavePath only chooses a destination and tracks an admitted dialog through close", async () => {
    const target = join(dir, "chosen-only.cde");
    let choose!: (result: { canceled: boolean; filePath: string }) => void;
    showSaveDialog.mockReturnValue(new Promise((resolve) => { choose = resolve; }));
    const service = new FileService({} as never);
    const choosing = service.chooseSavePath("untitled.cde");
    service.setWriteAcceptance(false);
    await expect(service.chooseSavePath("rejected.cde")).rejects.toThrow();
    expect(showSaveDialog).toHaveBeenCalledOnce();
    let settled = false;
    const waiting = service.waitForWrites().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    choose({ canceled: false, filePath: target });
    expect(await choosing).toBe(target);
    await waiting;
    expect(existsSync(target)).toBe(false);
  });

  it("saveAsDialog writes to the chosen path and returns it", async () => {
    const target = join(dir, "chosen.cde");
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: target });
    const service = new FileService({} as never);

    const result = await service.saveAsDialog("untitled.cde", "content");

    expect(result).toBe(target);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf-8")).toBe("content");
  });

  it("chooseExportPath asks for an SVG file and cancels without writing", async () => {
    showSaveDialog.mockResolvedValue({ canceled: true });
    const service = new FileService({} as never);

    await expect(service.chooseExportPath("svg", "diagram.svg")).resolves.toBeNull();
    expect(showSaveDialog).toHaveBeenCalledWith(expect.anything(), {
      defaultPath: "diagram.svg",
      filters: [{ name: "SVG files", extensions: ["svg"] }],
    });
    expect(readdirSync(dir)).toEqual([]);
  });

  it("chooseExportPath returns the selected SVG path, which exportFile writes atomically", async () => {
    const target = join(dir, "diagram.svg");
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: target });
    const service = new FileService({} as never);

    const chosen = await service.chooseExportPath("svg", "diagram.svg");
    expect(chosen).toBe(target);
    await service.exportFile(chosen!, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(readFileSync(target, "utf-8")).toContain("<svg");
    expect(readdirSync(dir).filter((file) => file.includes(".tmp-"))).toEqual([]);
  });

  it("chooses a PNG path and writes PNG bytes without text conversion", async () => {
    const target = join(dir, "diagram.png");
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: target });
    const service = new FileService({} as never);
    const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255]);

    await expect(service.chooseExportPath("png", "diagram.png")).resolves.toBe(target);
    expect(showSaveDialog).toHaveBeenCalledWith(expect.anything(), {
      defaultPath: "diagram.png",
      filters: [{ name: "PNG files", extensions: ["png"] }],
    });
    await service.exportFile(target, bytes);
    expect(readFileSync(target)).toEqual(Buffer.from(bytes));
    expect(readdirSync(dir).filter((file) => file.includes(".tmp-"))).toEqual([]);
  });

  it("chooses a PDF path and writes generated PDF bytes atomically", async () => {
    const target = join(dir, "diagram.pdf");
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: target });
    const bytes = Buffer.from("%PDF-1.7\n");
    pdfRender.mockResolvedValue(bytes);
    const service = new FileService({} as never);
    const page = { kind: "paper" as const, size: "A4" as const, orientation: "LANDSCAPE" as const };

    await expect(service.chooseExportPath("pdf", "diagram.pdf")).resolves.toBe(target);
    expect(showSaveDialog).toHaveBeenCalledWith(expect.anything(), {
      defaultPath: "diagram.pdf",
      filters: [{ name: "PDF files", extensions: ["pdf"] }],
    });
    await service.exportPdf(target, "<svg/>", page);
    expect(pdfRender).toHaveBeenCalledWith("<svg/>", page);
    expect(readFileSync(target)).toEqual(bytes);
    expect(readdirSync(dir).filter((file) => file.includes(".tmp-"))).toEqual([]);
  });

  it("keeps an existing PDF when PDF generation fails", async () => {
    const target = join(dir, "diagram.pdf");
    writeFileSync(target, "old PDF");
    pdfRender.mockRejectedValue(new Error("print failed"));
    const service = new FileService({} as never);

    await expect(service.exportPdf(target, "<svg/>", { kind: "custom", widthMm: 100, heightMm: 80 }))
      .rejects.toThrow("print failed");
    expect(readFileSync(target, "utf-8")).toBe("old PDF");
    expect(readdirSync(dir).filter((file) => file.includes(".tmp-"))).toEqual([]);
  });

  it("openPath (7.4節: コマンドライン引数由来) reads a single path without a dialog", async () => {
    const path = join(dir, "argv.cde");
    writeFileSync(path, "from-argv");
    const service = new FileService({} as never);

    const result = await service.openPath(path);

    expect(result.editable).toEqual({ path, content: "from-argv" });
    expect(result.references).toEqual([]);
    expect(showOpenDialog).not.toHaveBeenCalled();
  });

  it("chooseFolder returns null when the user cancels", async () => {
    showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    const service = new FileService({} as never);
    await expect(service.chooseFolder()).resolves.toBeNull();
  });

  it("chooseFolder returns the chosen directory path", async () => {
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [dir] });
    const service = new FileService({} as never);
    await expect(service.chooseFolder()).resolves.toBe(dir);
  });

  it("chooseFolder persists the chosen folder to settings.json (7.6.6節)", async () => {
    const chosen = join(dir, "project");
    mkdirSync(chosen);
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [chosen] });
    const service = new FileService({} as never);

    // LOCALAPPDATA分岐はWindows限定のため、実行OSに関わらずwin32として扱う。
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      await service.chooseFolder();
    } finally {
      Object.defineProperty(process, "platform", originalPlatform);
    }

    const saved = JSON.parse(
      readFileSync(join(localAppDataDir, "tecscde-dt-el", "settings.json"), "utf-8"),
    ) as { fileBrowserRoot?: string };
    expect(saved.fileBrowserRoot).toBe(chosen);
  });

  it("primeLastChosenFolder makes chooseFolder use it as defaultPath before any chooseFolder() call (実機確認で発見、2026-09-21)", async () => {
    const service = new FileService({} as never);
    service.primeLastChosenFolder(dir);

    showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    await service.chooseFolder();

    expect(showOpenDialog).toHaveBeenCalledWith({}, { properties: ["openDirectory"], defaultPath: dir });
  });

  it("chooseFolder passes the previously chosen folder as defaultPath on the next call (実機確認で判明、2026-09-21)", async () => {
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dir] });
    const service = new FileService({} as never);

    await service.chooseFolder();
    expect(showOpenDialog).toHaveBeenNthCalledWith(1, {}, { properties: ["openDirectory"], defaultPath: undefined });

    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    await service.chooseFolder();
    expect(showOpenDialog).toHaveBeenNthCalledWith(2, {}, { properties: ["openDirectory"], defaultPath: dir });
  });

  it("confirmDiscardChanges (7B章7.6.4節) returns true when the user picks the first button", async () => {
    showMessageBox.mockResolvedValue({ response: 0 });
    const service = new FileService({} as never);

    await expect(service.confirmDiscardChanges()).resolves.toBe(true);
    expect(showMessageBox).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        type: "warning",
        buttons: ["保存せずに開く", "キャンセル"],
        defaultId: 1,
        cancelId: 1,
      }),
    );
  });

  it("confirmDiscardChanges returns false when the user cancels (response 1)", async () => {
    showMessageBox.mockResolvedValue({ response: 1 });
    const service = new FileService({} as never);

    await expect(service.confirmDiscardChanges()).resolves.toBe(false);
  });

  it("listDirectory (7.6.1節) returns only subdirectories and .cde/.cdl/.tecsgen-opts files, sorted directories first", async () => {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "b.cde"), "");
    writeFileSync(join(dir, "a.cdl"), "");
    writeFileSync(join(dir, "build.tecsgen-opts"), ""); // 第7C章7.7.4節（#10）
    writeFileSync(join(dir, "ignore.txt"), "");
    const service = new FileService({} as never);

    const entries = await service.listDirectory(dir);

    expect(entries).toEqual([
      { name: "sub", path: join(dir, "sub"), kind: "directory" },
      { name: "a.cdl", path: join(dir, "a.cdl"), kind: "file" },
      { name: "b.cde", path: join(dir, "b.cde"), kind: "file" },
      { name: "build.tecsgen-opts", path: join(dir, "build.tecsgen-opts"), kind: "file" },
    ]);
  });

  describe("parseTecsgenOptionsFile (第7C章7.7.4節#10)", () => {
    it("classifies -I/--import-path=, -c/--cpp=, comments, and CDL file tokens", async () => {
      const path = join(dir, "build.tecsgen-opts");
      writeFileSync(
        path,
        [
          "# this is a comment, ignored",
          "-I ./include --import-path=../shared",
          "-c gcc -D FOO=1",
          "celltypes.cdl main.cdl",
        ].join("\n"),
      );
      const service = new FileService({} as never);

      const result = await service.parseTecsgenOptionsFile(path);

      expect(result).toEqual({
        cdlFiles: [join(dir, "celltypes.cdl"), join(dir, "main.cdl")], // .tecsgen-optsのあるディレクトリ基点で解決される
        importPaths: ["./include", "../shared"],
        cpp: "gcc",
        defineMacros: ["FOO=1"],
        systemDirs: [],
      });
    });

    it("supports the long --import-path/--cpp separate-token forms", async () => {
      const path = join(dir, "build2.tecsgen-opts");
      writeFileSync(path, "--import-path ./inc --cpp clang main.cdl");
      const service = new FileService({} as never);

      const result = await service.parseTecsgenOptionsFile(path);

      expect(result).toEqual({ cdlFiles: [join(dir, "main.cdl")], importPaths: ["./inc"], cpp: "clang", defineMacros: [], systemDirs: [] });
    });

    it.each([
      ['--cpp "arm-none-eabi-gcc -D TECSGEN -I./cpp -E"', "arm-none-eabi-gcc -D TECSGEN -I./cpp -E"],
      [`--cpp='"C:\\Program Files\\ARM\\gcc.exe" -E'`, '"C:\\Program Files\\ARM\\gcc.exe" -E'],
      ['-c"gcc -E"', "gcc -E"],
    ])("keeps the quoted compiler command together in %s", async (option, cpp) => {
      const path = join(dir, "quoted.tecsgen-opts");
      writeFileSync(path, `main.cdl ${option} -I./outer`);

      const result = await new FileService({} as never).parseTecsgenOptionsFile(path);

      expect(result).toEqual({
        cdlFiles: [join(dir, "main.cdl")], importPaths: ["./outer"], cpp, defineMacros: [], systemDirs: [],
      });
    });

    it.each([
      ["-k euc", "euc"],
      ["-keuc", "euc"],
      ["--kcode sjis", "sjis"],
      ["--kcode=utf8", "utf8"],
    ])("reads the kcode from %j (8-20)", async (text, kcode) => {
      const path = join(dir, `kcode-${kcode}.tecsgen-opts`);
      writeFileSync(path, `${text} -I ./inc main.cdl`);
      const service = new FileService({} as never);

      const result = await service.parseTecsgenOptionsFile(path);

      expect(result.kcode).toBe(kcode);
      expect(result.cdlFiles).toEqual([join(dir, "main.cdl")]);
      expect(result.importPaths).toEqual(["./inc"]);
    });

    it("has no kcode when the file does not specify -k", async () => {
      const path = join(dir, "no-kcode.tecsgen-opts");
      writeFileSync(path, "-I ./inc main.cdl");
      const service = new FileService({} as never);

      expect((await service.parseTecsgenOptionsFile(path)).kcode).toBeUndefined();
    });

    it("returns no cpp when the file has none", async () => {
      const path = join(dir, "build3.tecsgen-opts");
      writeFileSync(path, "-I ./include main.cdl");
      const service = new FileService({} as never);

      const result = await service.parseTecsgenOptionsFile(path);

      expect(result).toEqual({ cdlFiles: [join(dir, "main.cdl")], importPaths: ["./include"], cpp: undefined, defineMacros: [], systemDirs: [] });
    });

    it("collects every -D/--define form as a macro, in order, without leaking values into cdlFiles", async () => {
      const path = join(dir, "defines.tecsgen-opts");
      writeFileSync(path, "-D A=1 --define B --define=C=3 -DD=4 main.cdl");
      const result = await new FileService({} as never).parseTecsgenOptionsFile(path);
      expect(result.defineMacros).toEqual(["A=1", "B", "C=3", "D=4"]);
      expect(result.cdlFiles).toEqual([join(dir, "main.cdl")]);
    });

    it("collects every -S/--system-dir form as a system dir (resolved against the file) and as an import path, keeping -I order", async () => {
      const path = join(dir, "system.tecsgen-opts");
      writeFileSync(path, "-I ./a -S ./sys1 --system-dir ./sys2 --system-dir=./sys3 -S./sys4 -I ./b main.cdl");
      const result = await new FileService({} as never).parseTecsgenOptionsFile(path);
      expect(result.systemDirs).toEqual([join(dir, "sys1"), join(dir, "sys2"), join(dir, "sys3"), join(dir, "sys4")]);
      expect(result.importPaths).toEqual(["./a", "./sys1", "./sys2", "./sys3", "./sys4", "./b"]);
      expect(result.cdlFiles).toEqual([join(dir, "main.cdl")]);
    });

    it("ignores a trailing -S without a value", async () => {
      const path = join(dir, "system-missing.tecsgen-opts");
      writeFileSync(path, "main.cdl -S");
      const result = await new FileService({} as never).parseTecsgenOptionsFile(path);
      expect(result.systemDirs).toEqual([]);
      expect(result.cdlFiles).toEqual([join(dir, "main.cdl")]);
    });

    it("resolves an already-absolute CDL file path unchanged", async () => {
      const path = join(dir, "build4.tecsgen-opts");
      const absoluteCdl = join(dir, "nested", "main.cdl");
      writeFileSync(path, absoluteCdl);
      const service = new FileService({} as never);

      const result = await service.parseTecsgenOptionsFile(path);

      expect(result.cdlFiles).toEqual([absoluteCdl]);
    });

    it("supports attached -I<path> flags (without spaces)", async () => {
      const path = join(dir, "build5.tecsgen-opts");
      writeFileSync(path, "-I./first -I../second main.cdl");
      const service = new FileService({} as never);

      const result = await service.parseTecsgenOptionsFile(path);

      expect(result).toEqual({
        cdlFiles: [join(dir, "main.cdl")],
        importPaths: ["./first", "../second"],
        cpp: undefined,
        defineMacros: [],
        systemDirs: [],
      });
    });

    it("does not treat Plugin search paths and other option values as CDL files", async () => {
      const path = join(dir, "plugins.tecsgen-opts");
      writeFileSync(path, "-L ./plugins -g build -k utf8 main.cdl");
      const result = await new FileService({} as never).parseTecsgenOptionsFile(path);
      expect(result.cdlFiles).toEqual([join(dir, "main.cdl")]);
    });

    it("parses tests/hr-tecs/workspace/sd/tEV3Sample.tecsgen-opts accurately", async () => {
      const optsPath = resolve("tests/hr-tecs/workspace/sd/tEV3Sample.tecsgen-opts");
      const service = new FileService({} as never);

      const result = await service.parseTecsgenOptionsFile(optsPath);

      expect(result.cdlFiles).toEqual([resolve("tests/hr-tecs/workspace/sd/tEV3Sample.cdl")]);
      expect(result.importPaths).toContain(".");
      expect(result.importPaths).toContain("./gen");
      expect(result.importPaths).toContain("../../tecs_kernel");
      expect(result.importPaths).toContain("../../target/ev3_gcc/drivers/common/virtual-linux-kernel/include");
      expect(result.importPaths).toContain("../../tecs_lib/mindstorms_ev3");
    });
  });

  it("openPath normalizes the returned path (第7D章7.5節: resolveImportsとの重複排除に必要)", async () => {
    mkdirSync(join(dir, "editable"), { recursive: true });
    const cleanPath = join(dir, "editable", "main.cde");
    writeFileSync(cleanPath, "content");
    const messyPath = `${dir}/editable/./main.cde`; // path.joinを経由しない生文字列（正規化前）
    const service = new FileService({} as never);

    const result = await service.openPath(messyPath);

    expect(result.editable.path).toBe(resolve(messyPath));
    expect(result.editable.path).toBe(cleanPath);
  });

  describe("resolveImports - _CDL_FILES.txt in a -S directory and its subdirectories (DT spec 5.3)", () => {
    let editablePath: string;
    let sysDir: string;

    beforeEach(() => {
      mkdirSync(join(dir, "editable"), { recursive: true });
      editablePath = join(dir, "editable", "main.cde");
      sysDir = join(dir, "sys");
      mkdirSync(join(sysDir, "kernel", "deep"), { recursive: true });
    });

    const resolveInSys = (service: FileService, specifier: string, kind: "import" | "import_C" = "import") =>
      service.resolveImports(editablePath, [{ kind, specifier }], {
        importPaths: [sysDir],
        systemDirs: [sysDir],
      });

    it("finds a file listed in the -S directory's own list", async () => {
      writeFileSync(join(sysDir, "top.cdl"), "top-content");
      writeFileSync(join(sysDir, "_CDL_FILES.txt"), "top.cdl\n");

      const [resolved] = await resolveInSys(new FileService({} as never), "top.cdl");

      expect(resolved?.canonicalPath).toBe(join(sysDir, "top.cdl"));
      expect(resolved?.content).toBe("top-content");
    });

    it("for sub/x.cdl, reads sub's own _CDL_FILES.txt and looks for x.cdl in it", async () => {
      writeFileSync(join(sysDir, "kernel", "k.cdl"), "k-content");
      writeFileSync(join(sysDir, "kernel", "_CDL_FILES.txt"), "k.cdl\n");

      const [resolved] = await resolveInSys(new FileService({} as never), "kernel/k.cdl");

      expect(resolved?.canonicalPath).toBe(join(sysDir, "kernel", "k.cdl"));
      expect(resolved?.content).toBe("k-content");
    });

    it("works for nested subdirectories (a/b/x.cdl uses a/b/_CDL_FILES.txt)", async () => {
      writeFileSync(join(sysDir, "kernel", "deep", "d.cdl"), "d-content");
      writeFileSync(join(sysDir, "kernel", "deep", "_CDL_FILES.txt"), "d.cdl\n");

      const [resolved] = await resolveInSys(new FileService({} as never), "kernel/deep/d.cdl");

      expect(resolved?.canonicalPath).toBe(join(sysDir, "kernel", "deep", "d.cdl"));
    });

    it("does not use the parent's list for a subdirectory file (the subdirectory's list is the one that counts)", async () => {
      writeFileSync(join(sysDir, "kernel", "k.cdl"), "k-content");
      writeFileSync(join(sysDir, "kernel", "_CDL_FILES.txt"), "other.cdl\n"); // k.cdl は載っていない
      writeFileSync(join(sysDir, "_CDL_FILES.txt"), "kernel/k.cdl\n"); // 親の一覧に相対パスで載せても使わない

      const [resolved] = await resolveInSys(new FileService({} as never), "kernel/k.cdl");

      expect(resolved).toEqual({ request: { kind: "import", specifier: "kernel/k.cdl" }, error: "not-found" });
    });

    it("does not look in the directory when the list exists but the file is not listed", async () => {
      writeFileSync(join(sysDir, "other.cdl"), "other-content"); // 実在するが、リストに無い
      writeFileSync(join(sysDir, "_CDL_FILES.txt"), "top.cdl\n");

      const [resolved] = await resolveInSys(new FileService({} as never), "other.cdl");

      expect(resolved).toEqual({ request: { kind: "import", specifier: "other.cdl" }, error: "not-found" });
    });

    it("probes a subdirectory that has no list of its own, even when the -S directory has one", async () => {
      writeFileSync(join(sysDir, "kernel", "k.cdl"), "k-content");
      writeFileSync(join(sysDir, "_CDL_FILES.txt"), "top.cdl\n"); // kernel/ には一覧が無い

      const [resolved] = await resolveInSys(new FileService({} as never), "kernel/k.cdl");

      expect(resolved?.canonicalPath).toBe(join(sysDir, "kernel", "k.cdl"));
    });

    it("keeps probing the directory when there is no list at all (existing behaviour)", async () => {
      writeFileSync(join(sysDir, "plain.cdl"), "plain-content");

      const [resolved] = await resolveInSys(new FileService({} as never), "plain.cdl");

      expect(resolved?.canonicalPath).toBe(join(sysDir, "plain.cdl"));
    });

    // 仕様の入力は`\`区切りのパス。`\`が区切りになるのはWindowsだけなので、他のOSではスキップする。
    it.skipIf(process.platform !== "win32")("normalizes separators, a leading ./ and CRLF in the list; ignores blank lines", async () => {
      writeFileSync(join(sysDir, "kernel", "k.cdl"), "k-content");
      writeFileSync(join(sysDir, "kernel", "_CDL_FILES.txt"), "\r\n.\\k.cdl\r\n\r\n");

      const [resolved] = await resolveInSys(new FileService({} as never), "./kernel\\k.cdl");

      expect(resolved?.canonicalPath).toBe(join(sysDir, "kernel", "k.cdl"));
    });

    it("treats a listed file that does not exist on disk as not found", async () => {
      writeFileSync(join(sysDir, "_CDL_FILES.txt"), "ghost.cdl\n");

      const [resolved] = await resolveInSys(new FileService({} as never), "ghost.cdl");

      expect(resolved).toEqual({ request: { kind: "import", specifier: "ghost.cdl" }, error: "not-found" });
    });

    it("keeps probing the directory for import_C (the list names CDL files only)", async () => {
      writeFileSync(join(sysDir, "tecs.h"), "header-content");
      writeFileSync(join(sysDir, "_CDL_FILES.txt"), "top.cdl\n");

      const [resolved] = await resolveInSys(new FileService({} as never), "tecs.h", "import_C");

      expect(resolved?.canonicalPath).toBe(join(sysDir, "tecs.h"));
    });

    it("uses lists only under -S directories; a -I directory without systemDirs is still probed", async () => {
      writeFileSync(join(sysDir, "other.cdl"), "other-content");
      writeFileSync(join(sysDir, "_CDL_FILES.txt"), "top.cdl\n");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(
        editablePath,
        [{ kind: "import", specifier: "other.cdl" }],
        { importPaths: [sysDir] }, // systemDirs なし = -I と同じ扱い
      );

      expect(resolved?.canonicalPath).toBe(join(sysDir, "other.cdl"));
    });

    it("does not apply a list to a file that a specifier like ../x.cdl places outside the -S directories", async () => {
      writeFileSync(join(dir, "outside.cdl"), "outside-content");
      writeFileSync(join(dir, "_CDL_FILES.txt"), "nothing.cdl\n"); // -S の外の一覧は使わない
      writeFileSync(join(sysDir, "_CDL_FILES.txt"), "top.cdl\n");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(
        editablePath,
        [{ kind: "import", specifier: "../outside.cdl" }],
        { importPaths: [sysDir], systemDirs: [sysDir], baseDir: sysDir },
      );

      expect(resolved?.canonicalPath).toBe(join(dir, "outside.cdl"));
    });

    it("also finds -S directories that a relative importPaths entry cannot reach from the search directories", async () => {
      writeFileSync(join(sysDir, "kernel", "k.cdl"), "k-content");
      writeFileSync(join(sysDir, "kernel", "_CDL_FILES.txt"), "k.cdl\n");
      const service = new FileService({} as never);

      // 相対指定は editable のディレクトリを基点にすると sysDir に一致しない。それでも systemDirs（絶対）から見つかる。
      const [resolved] = await service.resolveImports(
        editablePath,
        [{ kind: "import", specifier: "kernel/k.cdl" }],
        { importPaths: ["../nowhere"], systemDirs: [sysDir] },
      );

      expect(resolved?.canonicalPath).toBe(join(sysDir, "kernel", "k.cdl"));
    });
  });

  describe("resolveImports (第7D章7.5.2節)", () => {
    let editablePath: string;

    beforeEach(() => {
      mkdirSync(join(dir, "editable"), { recursive: true });
      editablePath = join(dir, "editable", "main.cde"); // このファイル自体は存在しなくてよい（dirnameのみ使う）
    });

    it("resolves relative to the editable file's own directory (searchDirs[0])", async () => {
      writeFileSync(join(dir, "editable", "sibling.cdl"), "sibling-content");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(
        editablePath,
        [{ kind: "import", specifier: "sibling.cdl" }],
        { importPaths: ["."] },
      );

      expect(resolved).toEqual({
        request: { kind: "import", specifier: "sibling.cdl" },
        canonicalPath: join(dir, "editable", "sibling.cdl"),
        content: "sibling-content",
      });
    });

    it("falls back to baseDir when not found in the editable file's own directory", async () => {
      const baseDir = join(dir, "base");
      mkdirSync(baseDir);
      writeFileSync(join(baseDir, "fromBase.cdl"), "base-content");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(
        editablePath,
        [{ kind: "import", specifier: "fromBase.cdl" }],
        { importPaths: ["."], baseDir },
      );

      expect(resolved?.canonicalPath).toBe(join(baseDir, "fromBase.cdl"));
      expect(resolved?.content).toBe("base-content");
    });

    it("tries non-'.' importPaths entries within each search directory", async () => {
      mkdirSync(join(dir, "editable", "include"));
      writeFileSync(join(dir, "editable", "include", "header.cdl"), "include-content");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(
        editablePath,
        [{ kind: "import", specifier: "header.cdl" }],
        { importPaths: [".", "include"] }, // "." では見つからず、"include" で見つかる
      );

      expect(resolved?.canonicalPath).toBe(join(dir, "editable", "include", "header.cdl"));
      expect(resolved?.content).toBe("include-content");
    });

    it("falls back to extraSearchDirs (第7D章7.5.3節: tecsgenの$base_dir累積に相当)", async () => {
      const extraDir = join(dir, "extra");
      mkdirSync(extraDir);
      writeFileSync(join(extraDir, "fromExtra.cdl"), "extra-content");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(
        editablePath,
        [{ kind: "import", specifier: "fromExtra.cdl" }],
        { importPaths: ["."], extraSearchDirs: [extraDir] },
      );

      expect(resolved?.canonicalPath).toBe(join(extraDir, "fromExtra.cdl"));
      expect(resolved?.content).toBe("extra-content");
    });

    it("prefers the editable file's own directory over baseDir when both have a matching file", async () => {
      const baseDir = join(dir, "base");
      mkdirSync(baseDir);
      writeFileSync(join(dir, "editable", "dup.cdl"), "editable-version");
      writeFileSync(join(baseDir, "dup.cdl"), "base-version");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(editablePath, [{ kind: "import", specifier: "dup.cdl" }], {
        importPaths: ["."],
        baseDir,
      });

      expect(resolved?.content).toBe("editable-version");
    });

    it("kind:'manual' checks the absolute path directly, bypassing searchDirs/importPaths (第7C章7.7.2節)", async () => {
      const manualPath = join(dir, "manual.cdl");
      writeFileSync(manualPath, "manual-content");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(editablePath, [{ kind: "manual", specifier: manualPath }], {
        importPaths: [], // 探索を経由しないため空でよい
      });

      expect(resolved?.canonicalPath).toBe(manualPath);
      expect(resolved?.content).toBe("manual-content");
    });

    it("kind:'manual' returns 'not-found' for a non-existent absolute path without falling back to searchDirs", async () => {
      writeFileSync(join(dir, "editable", "same-name.cdl"), "should-not-be-used");
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(
        editablePath,
        [{ kind: "manual", specifier: join(dir, "does-not-exist.cdl") }],
        { importPaths: ["."] },
      );

      expect(resolved?.error).toBe("not-found");
    });

    it("returns 'not-found' when no candidate exists in any search directory", async () => {
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(editablePath, [{ kind: "import", specifier: "nope.cdl" }], {
        importPaths: ["."],
      });

      expect(resolved).toEqual({ request: { kind: "import", specifier: "nope.cdl" }, error: "not-found" });
    });

    it("returns 'not-utf8' for a file containing invalid UTF-8 byte sequences", async () => {
      writeFileSync(join(dir, "editable", "bad.cdl"), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
      const service = new FileService({} as never);

      const [resolved] = await service.resolveImports(editablePath, [{ kind: "import", specifier: "bad.cdl" }], {
        importPaths: ["."],
      });

      expect(resolved?.error).toBe("not-utf8");
    });

    it("resolves multiple requests in one batched call, preserving order", async () => {
      writeFileSync(join(dir, "editable", "a.cdl"), "a-content");
      writeFileSync(join(dir, "editable", "b.cdl"), "b-content");
      const service = new FileService({} as never);

      const resolved = await service.resolveImports(
        editablePath,
        [
          { kind: "import", specifier: "a.cdl" },
          { kind: "import", specifier: "missing.cdl" },
          { kind: "import_C", specifier: "b.cdl" },
        ],
        { importPaths: ["."] },
      );

      expect(resolved[0]?.content).toBe("a-content");
      expect(resolved[1]?.error).toBe("not-found");
      expect(resolved[2]?.content).toBe("b-content");
    });
  });
});
