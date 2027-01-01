import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CdlFileListService, compareCdlNames, compareCdlPaths, formatTimestamp } from "../../src/main/cdl-file-list.js";

/** 定義が1つもない索引を確定してから書き込む。 */
const apply = async (service: CdlFileListService, planId: string) => {
  await service.setDefinitions(planId, []);
  return service.apply(planId);
};

describe("CDL file list generation", () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "tecscde-lists 日本語-")); });
  afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

  async function put(path: string, text = "") {
    await fs.mkdir(resolve(path, ".."), { recursive: true });
    await fs.writeFile(path, text);
  }

  it("sorts names by case-insensitive code points with an original-case tie break, and paths by components", () => {
    expect(["z.cdl", "B.cdl", "a.CDL", "A.cdl", "日本語.cdl"].sort(compareCdlNames))
      .toEqual(["A.cdl", "a.CDL", "B.cdl", "z.cdl", "日本語.cdl"]);
    expect(compareCdlNames("\uE000", "😀")).toBeLessThan(0);
    expect(["/root/a-branch/_CDL_FILES.txt", "/root/a/nested/_CDL_FILES.txt"].sort(compareCdlPaths))
      .toEqual(["/root/a/nested/_CDL_FILES.txt", "/root/a-branch/_CDL_FILES.txt"]);
    expect(compareCdlPaths("C:\\A\\b", "C:/a/B")).toBeLessThan(0);
  });

  it("plans without writing, descends empty intermediate directories and emits root-inclusive UTF-8 LF lists", async () => {
    await put(join(root, "b.CDL")); await put(join(root, "A.cdl"));
    await put(join(root, "empty middle", "深い", "子.cDl")); await put(join(root, "not-cdl.txt"));
    const service = new CdlFileListService();
    const planned = await service.plan(root);
    expect(planned.kind).toBe("planned");
    if (planned.kind !== "planned") return;
    expect(planned.items).toHaveLength(3);
    expect(planned.items.every((item) => item.status === "new")).toBe(true);
    await expect(fs.stat(join(root, "_ROOT_CDL_FILES.tsv"))).rejects.toMatchObject({ code: "ENOENT" });
    const result = await apply(service, planned.planId);
    expect(result).toEqual({ kind: "ok", rootListPath: join(root, "_ROOT_CDL_FILES.tsv"), listCount: 2, skippedSame: 0,
      defListPath: join(root, "_TECS_DEF.tsv"), definitionCount: 0 });
    expect(await fs.readFile(join(root, "_CDL_FILES.txt"), "utf8")).toBe("A.cdl\nb.CDL\n");
    expect(await fs.readFile(join(root, "empty middle", "深い", "_CDL_FILES.txt"), "utf8")).toBe("子.cDl\n");
    const lists = [join(root, "_CDL_FILES.txt"), join(root, "empty middle", "深い", "_CDL_FILES.txt")].sort(compareCdlPaths);
    const expected = await Promise.all(lists.map(async (path, index) => [index + 1, formatTimestamp((await fs.stat(path)).mtime),
      createHash("md5").update(await fs.readFile(path)).digest("hex"), path].join("\t") + "\n"));
    const bytes = await fs.readFile(join(root, "_ROOT_CDL_FILES.tsv"));
    expect(bytes.toString("utf8")).toBe(expected.join(""));
    expect(bytes.subarray(0, 3).equals(Buffer.from([0xEF, 0xBB, 0xBF]))).toBe(false);
  });

  it("preserves previous lists and creates nothing when no CDL exists", async () => {
    await put(join(root, "_CDL_FILES.txt"), "old.cdl\n");
    await put(join(root, "_ROOT_CDL_FILES.tsv"), "old root\n");
    const write = vi.spyOn(fs, "writeFile");
    expect(await new CdlFileListService().plan(root)).toEqual({ kind: "empty" });
    expect(write).not.toHaveBeenCalled();
    expect(await fs.readFile(join(root, "_CDL_FILES.txt"), "utf8")).toBe("old.cdl\n");
    expect(await fs.readFile(join(root, "_ROOT_CDL_FILES.tsv"), "utf8")).toBe("old root\n");
  });

  it("marks differing existing lists for one caller confirmation and skips byte-identical lists", async () => {
    await put(join(root, "a.cdl"));
    await put(join(root, "_CDL_FILES.txt"), "old.cdl\n");
    const service = new CdlFileListService();
    const planned = await service.plan(root);
    if (planned.kind !== "planned") throw Error("expected plan");
    expect(planned.items.find((item) => item.path === join(root, "_CDL_FILES.txt"))?.status).toBe("differs");
    expect(await fs.readFile(join(root, "_CDL_FILES.txt"), "utf8")).toBe("old.cdl\n");
    await apply(service, planned.planId);
    const same = await service.plan(root);
    if (same.kind !== "planned") throw Error("expected plan");
    expect(same.items.every((item) => item.status === "same")).toBe(true);
    const write = vi.spyOn(fs, "writeFile");
    expect(await apply(service, same.planId)).toMatchObject({ kind: "ok", listCount: 1, skippedSame: 3 });
    expect(write).not.toHaveBeenCalled();
  });

  it("formats the timestamp as ISO 8601 with the local offset, to the second", () => {
    const date = new Date("2027-01-01T03:34:56.789Z");
    expect(formatTimestamp(date)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
    expect(Date.parse(formatTimestamp(date))).toBe(Date.parse("2027-01-01T03:34:56Z"));
    vi.spyOn(date, "getTimezoneOffset").mockReturnValue(210);
    expect(formatTimestamp(date)).toBe("2027-01-01T00:04:56-03:30");
  });

  it("ignores the timestamp column when comparing the root list, but not the other columns or the shape", async () => {
    await put(join(root, "a.cdl")); await put(join(root, "sub, 1", "b.cdl"));
    const service = new CdlFileListService();
    const rootList = join(root, "_ROOT_CDL_FILES.tsv");
    const status = async () => {
      const planned = await service.plan(root); if (planned.kind !== "planned") throw Error("expected plan");
      return { planId: planned.planId, root: planned.items.at(-1)!.status, children: planned.items.slice(0, -1).map((item) => item.status) };
    };
    await apply(service, (await status()).planId);
    const written = await fs.readFile(rootList, "utf8");
    await fs.utimes(join(root, "_CDL_FILES.txt"), new Date(0), new Date(0));
    const touched = await status();
    expect(touched).toMatchObject({ root: "same", children: ["same", "same"] });
    await apply(service, touched.planId);
    expect(await fs.readFile(rootList, "utf8")).toBe(written);
    const broken = [written.replace(/^1/, "9"), written.replace(/\t[0-9a-f]{32}\t/, `\t${"0".repeat(32)}\t`), written.replace("sub, 1", "sub"),
      written.replace(/^1\t[^\t]+/, "1"), written.trimEnd(), written + written];
    for (const text of broken) { await fs.writeFile(rootList, text); expect((await status()).root, text).toBe("differs"); }
    // 一覧の中身が変わると、番号が同じでも MD5 値が変わる。
    await fs.writeFile(rootList, written); await put(join(root, "c.cdl"));
    expect(await status()).toMatchObject({ root: "differs", children: ["differs", "same"] });
  });

  it("leaves the V0.7.0 root list alone", async () => {
    await put(join(root, "a.cdl"));
    const old = join(root, "_ROOT_CDL_FILES.txt"); await put(old, "old root\n");
    const service = new CdlFileListService();
    const planned = await service.plan(root); if (planned.kind !== "planned") throw Error("expected plan");
    expect(planned.items.map((item) => item.path)).not.toContain(old);
    expect(await apply(service, planned.planId)).toMatchObject({ kind: "ok" });
    expect(await fs.readFile(old, "utf8")).toBe("old root\n");
  });

  it("writes nothing when a list path contains a tab", async () => {
    // Windows ではタブを含む名前を作れないので、列挙の結果を差し替える。
    await put(join(root, "a.cdl"));
    const tabbed = join(root, "a\tb");
    const readdir = fs.readdir.bind(fs), lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementation((async (path: string) => path === root ? ["a\tb"] : path === tabbed ? ["a.cdl"] : readdir(path)) as unknown as typeof fs.readdir);
    vi.spyOn(fs, "lstat").mockImplementation((async (path: string) => lstat(path === tabbed ? root : path === join(tabbed, "a.cdl") ? join(root, "a.cdl") : path)) as unknown as typeof fs.lstat);
    const write = vi.spyOn(fs, "writeFile");
    expect(await new CdlFileListService().plan(root)).toMatchObject({ kind: "failed", path: join(tabbed, "_CDL_FILES.txt") });
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["changed", "created", "removed"])("preflights every existing list before writes when a list is %s after planning", async (change) => {
    await put(join(root, "a.cdl"));
    const child = join(root, "_CDL_FILES.txt");
    if (change !== "created") await put(child, "old\n");
    const service = new CdlFileListService();
    const planned = await service.plan(root);
    if (planned.kind !== "planned") throw Error("expected plan");
    if (change === "removed") await fs.unlink(child); else await put(child, "concurrent\n");
    const write = vi.spyOn(fs, "writeFile");
    expect(await apply(service, planned.planId)).toEqual({ kind: "changed", path: child });
    expect(write).not.toHaveBeenCalled();
  });

  it("rejects invalid roots and source enumeration failures without writing partial lists", async () => {
    const service = new CdlFileListService();
    expect(await service.plan("")).toMatchObject({ kind: "failed" });
    expect(await service.plan(join(root, "missing"))).toMatchObject({ kind: "failed" });
    await put(join(root, "a.cdl"));
    vi.spyOn(fs, "readdir").mockRejectedValueOnce(Object.assign(Error("access denied"), { code: "EACCES" }));
    expect(await service.plan(root)).toMatchObject({ kind: "failed", path: root, detail: "access denied" });
    await expect(fs.stat(join(root, "_CDL_FILES.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes children first, reports a child failure and leaves the previous root list unchanged", async () => {
    await put(join(root, "a", "a.cdl")); await put(join(root, "b", "b.cdl"));
    const rootList = join(root, "_ROOT_CDL_FILES.tsv"); await put(rootList, "previous root\n");
    const service = new CdlFileListService();
    const planned = await service.plan(root); if (planned.kind !== "planned") throw Error("expected plan");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to) === join(root, "b", "_CDL_FILES.txt")) throw Error("child denied");
      return rename(from, to);
    });
    expect(await apply(service, planned.planId)).toEqual({ kind: "failed", path: join(root, "b", "_CDL_FILES.txt"),
      detail: "child denied", writtenPaths: [join(root, "a", "_CDL_FILES.txt")] });
    expect(await fs.readFile(rootList, "utf8")).toBe("previous root\n");
    expect((await fs.readdir(join(root, "b"))).some((name) => name.includes(".tmp-"))).toBe(false);
  });

  it("reports a root-list write failure after successful children without claiming rollback", async () => {
    await put(join(root, "a.cdl"));
    const rootList = join(root, "_ROOT_CDL_FILES.tsv"); await put(rootList, "previous\n");
    const service = new CdlFileListService();
    const planned = await service.plan(root); if (planned.kind !== "planned") throw Error("expected plan");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => { if (String(to) === rootList) throw Error("root denied"); return rename(from, to); });
    expect(await apply(service, planned.planId)).toEqual({ kind: "failed", path: rootList, detail: "root denied", writtenPaths: [join(root, "_CDL_FILES.txt")] });
    expect(await fs.readFile(rootList, "utf8")).toBe("previous\n");
  });

  it("does not traverse directory junctions, including cycles", async () => {
    await put(join(root, "a.cdl"));
    await fs.symlink(root, join(root, "loop"), process.platform === "win32" ? "junction" : "dir");
    const result = await new CdlFileListService().plan(root);
    expect(result.kind).toBe("planned");
    if (result.kind === "planned") expect(result.items).toHaveLength(2);
  });

  it("includes a file symbolic link as its own literal CDL name", async () => {
    // lstat/stat emulate the file link so this contract also runs on Windows
    // accounts without SeCreateSymbolicLinkPrivilege.
    await put(join(root, "original.cdl")); await put(join(root, "alias.CDL"));
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation((async (path, ...options) => {
      const actual = await lstat(path, ...options);
      return String(path) === join(root, "alias.CDL") ? { ...actual, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false } : actual;
    }) as typeof fs.lstat);
    const service = new CdlFileListService();
    const planned = await service.plan(root); if (planned.kind !== "planned") throw Error("expected plan");
    await apply(service, planned.planId);
    expect(await fs.readFile(join(root, "_CDL_FILES.txt"), "utf8")).toBe("alias.CDL\noriginal.cdl\n");
  });

  it("rejects unknown, consumed and expired plan IDs", async () => {
    await put(join(root, "a.cdl"));
    let time = 1;
    const service = new CdlFileListService({ now: () => time, planLifetimeMs: 100 });
    expect(await apply(service, "not-a-plan")).toMatchObject({ kind: "failed", writtenPaths: [] });
    const planned = await service.plan(root); if (planned.kind !== "planned") throw Error("expected plan");
    await apply(service, planned.planId);
    expect(await apply(service, planned.planId)).toMatchObject({ kind: "failed", writtenPaths: [] });
    const expired = await service.plan(root); if (expired.kind !== "planned") throw Error("expected plan");
    time += 101;
    expect(await apply(service, expired.planId)).toMatchObject({ kind: "failed", writtenPaths: [] });
  });

  it("rejects a duplicate start while scanning and permits the next generation", async () => {
    await put(join(root, "a.cdl"));
    let release!: () => void;
    const pause = new Promise<void>((done) => { release = done; });
    const readdir = fs.readdir.bind(fs);
    vi.spyOn(fs, "readdir").mockImplementationOnce((async (...args: Parameters<typeof fs.readdir>) => {
      await pause;
      return readdir(...args);
    }) as typeof fs.readdir);
    const service = new CdlFileListService();
    const first = service.plan(root);
    const duplicate = await service.plan(root);
    expect(duplicate).toMatchObject({ kind: "failed", detail: "一覧生成は既に処理中です。" });
    release();
    const plan = await first; if (plan.kind !== "planned") throw Error("expected plan");
    expect(await apply(service, plan.planId)).toMatchObject({ kind: "ok" });
    expect(await service.plan(root)).toMatchObject({ kind: "planned" });
  });
});

describe("definition index", () => {
  let root: string;
  beforeEach(async () => { root = await fs.mkdtemp(join(tmpdir(), "tecscde-defs-")); });
  afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

  const md5 = (bytes: Buffer) => createHash("md5").update(bytes).digest("hex");
  async function planned(service: CdlFileListService) {
    const plan = await service.plan(root); if (plan.kind !== "planned") throw Error("expected plan");
    return plan;
  }

  it("numbers every CDL by its list and line, and reads only planned numbers", async () => {
    await fs.mkdir(join(root, "sub")); await fs.writeFile(join(root, "b.cdl"), "b"); await fs.writeFile(join(root, "a.cdl"), Buffer.from([0x8e, 0xd6]));
    await fs.writeFile(join(root, "sub", "c.cdl"), Buffer.from([0xff, 0xff])); await fs.writeFile(join(root, "secret.txt"), "secret");
    const service = new CdlFileListService();
    const plan = await planned(service);
    expect(plan.cdlFiles).toEqual([{ ref: "1-1", path: join(root, "a.cdl") }, { ref: "1-2", path: join(root, "b.cdl") }, { ref: "2-1", path: join(root, "sub", "c.cdl") }]);
    expect(await service.readCdl(plan.planId, "1-1")).toEqual({ kind: "ok", text: "蛇" });
    expect(await service.readCdl(plan.planId, "2-1")).toMatchObject({ kind: "failed" });
    for (const ref of ["1-3", "3-1", "secret.txt", "../secret.txt"]) expect(await service.readCdl(plan.planId, ref)).toMatchObject({ kind: "failed" });
    expect(await service.readCdl("not-a-plan", "1-1")).toMatchObject({ kind: "failed" });
  });

  it("writes sorted rows with the MD5 of the bytes that were read, after the root list", async () => {
    const text = Buffer.from("cell tA C {};\n"); await fs.writeFile(join(root, "a.cdl"), text);
    for (let index = 0; index < 10; index++) await fs.writeFile(join(root, `b${index}.cdl`), "");
    const service = new CdlFileListService();
    const plan = await planned(service);
    for (const { ref } of plan.cdlFiles) await service.readCdl(plan.planId, ref);
    await fs.writeFile(join(root, "a.cdl"), "changed after reading");
    const at = (kind: "signature" | "celltype" | "cell", name: string, ref: string, line: number) => ({ kind, name, ref, line });
    const set = await service.setDefinitions(plan.planId, [at("cell", "C", "1-10", 1), at("cell", "C", "1-2", 1), at("cell", "C", "1-1", 10), at("cell", "C", "1-1", 9),
      at("celltype", "tB", "1-1", 2), at("celltype", "ta", "1-1", 3), at("signature", "sZ", "1-1", 4)]);
    expect(set.kind === "planned" && set.items.at(-1)).toEqual({ path: join(root, "_TECS_DEF.tsv"), status: "new" });
    const writes: string[] = [], rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => { writes.push(String(to)); return rename(from, to); });
    expect(await service.apply(plan.planId)).toMatchObject({ kind: "ok", definitionCount: 7 });
    expect(writes).toEqual(["_CDL_FILES.txt", "_ROOT_CDL_FILES.tsv", "_TECS_DEF.tsv"].map((name) => join(root, name)));
    const a = md5(text), empty = md5(Buffer.from(""));
    expect(await fs.readFile(join(root, "_TECS_DEF.tsv"), "utf8")).toBe([`signature\tsZ\t1-1\t4\t${a}`, `celltype\tta\t1-1\t3\t${a}`, `celltype\ttB\t1-1\t2\t${a}`,
      `cell\tC\t1-1\t9\t${a}`, `cell\tC\t1-1\t10\t${a}`, `cell\tC\t1-2\t1\t${empty}`, `cell\tC\t1-10\t1\t${empty}`].join("\n") + "\n");
  });

  it("rejects malformed definitions and applying before they are set", async () => {
    await fs.writeFile(join(root, "a.cdl"), ""); await fs.writeFile(join(root, "b.cdl"), "");
    const service = new CdlFileListService();
    const plan = await planned(service);
    await service.readCdl(plan.planId, "1-1");
    const good = { kind: "cell" as const, name: "C", ref: "1-1", line: 1 };
    const bad = [{ kind: "region" }, { name: "" }, { name: "a\tb" }, { name: "a\nb" }, { name: 1 }, { ref: "1-2" }, { ref: "9-9" }, { line: 0 }, { line: 1.5 }, { line: "1" }];
    for (const change of bad) expect(await service.setDefinitions(plan.planId, [good, { ...good, ...change } as never]), JSON.stringify(change)).toMatchObject({ kind: "failed" });
    for (const value of [undefined, [null], "x"]) expect(await service.setDefinitions(plan.planId, value as never)).toMatchObject({ kind: "failed" });
    expect(await service.setDefinitions("not-a-plan", [])).toMatchObject({ kind: "failed" });
    expect(await service.apply(plan.planId)).toMatchObject({ kind: "failed", writtenPaths: [] });
    await expect(fs.stat(join(root, "_CDL_FILES.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await service.setDefinitions(plan.planId, [good]);
    expect(await service.apply(plan.planId)).toMatchObject({ kind: "ok", definitionCount: 1 });
  });

  it("reports an existing index that differs, and refuses to write when it changes afterwards", async () => {
    await fs.writeFile(join(root, "a.cdl"), "");
    const index = join(root, "_TECS_DEF.tsv"); await fs.writeFile(index, "old\n");
    const service = new CdlFileListService();
    const plan = await planned(service);
    const set = await service.setDefinitions(plan.planId, []);
    expect(set.kind === "planned" && set.items.at(-1)?.status).toBe("differs");
    await fs.writeFile(index, "newer\n");
    expect(await service.apply(plan.planId)).toEqual({ kind: "changed", path: index });
    await expect(fs.stat(join(root, "_CDL_FILES.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("extends the plan while CDL files are being read", async () => {
    await fs.writeFile(join(root, "a.cdl"), "");
    let time = 0;
    const service = new CdlFileListService({ now: () => time, planLifetimeMs: 100 });
    const plan = await planned(service);
    time = 90; expect(await service.readCdl(plan.planId, "1-1")).toMatchObject({ kind: "ok" });
    time = 180; expect(await service.setDefinitions(plan.planId, [])).toMatchObject({ kind: "planned" });
    time = 270; expect(await service.apply(plan.planId)).toMatchObject({ kind: "ok" });
  });
});
