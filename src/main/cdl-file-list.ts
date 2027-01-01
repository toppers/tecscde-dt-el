// 外部仕様5.3節: `.tecsgen-opts`の`-S`で指定されたディレクトリ（とその配下のサブディレクトリ）に
// `_CDL_FILES.txt`があるとき、`import`の参照先を、ディレクトリを直接調べる代わりに、この一覧から探す。
// 一覧は、そのディレクトリの**直下**のCDLファイル名を、1行に1つ書いたもの。`sub/x.cdl`なら、
// `sub`の一覧に`x.cdl`があるかを調べる（親の一覧は使わない）。
// 07G / external 5.3.y: plan without side effects, then apply children before root.

import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileWrites } from "./write-queue.js";


/** 一覧のファイル名（そのディレクトリの直下に置く）。 */
export const CDL_FILE_LIST_NAME = "_CDL_FILES.txt";

/** 区切りを`/`にそろえ、先頭の`./`と余計な`/`を取る。 */
function normalizeEntry(text: string): string {
  let t = text.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (t.startsWith("./")) t = t.slice(2);
  return t;
}

/** 照合の鍵。Windowsでは大文字小文字を区別しない（外部仕様5.3節のパス比較と同じ）。 */
function matchKey(text: string): string {
  const t = normalizeEntry(text);
  return process.platform === "win32" ? t.toLowerCase() : t;
}

function dirKey(absDir: string): string {
  const t = resolve(absDir);
  return process.platform === "win32" ? t.toLowerCase() : t;
}

/** 一覧のテキストを「照合の鍵 → 一覧に書かれたとおりのファイル名」にする。空行は読み飛ばす。 */
export function parseCdlFileList(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const entry = normalizeEntry(line);
    if (entry === "") continue;
    entries.set(matchKey(entry), entry);
  }
  return entries;
}

/** ファイルの置き場所の一覧による判定。 */
export type ListLookup =
  | { readonly kind: "probe" } // 一覧は使わない（-S の外、または一覧が無い）。従来どおり調べる
  | { readonly kind: "listed"; readonly path: string } // 一覧に載っている。このパスを読む
  | { readonly kind: "unlisted" }; // 一覧はあるが載っていない。見つからない

/** 解決の1回分で使う、ディレクトリごとの一覧のキャッシュ。 */
export class CdlFileLists {
  private readonly cache = new Map<string, Promise<Map<string, string> | undefined>>();

  /** @param systemDirs `-S`のディレクトリ（絶対パス） */
  constructor(readonly systemDirs: readonly string[]) {}

  /** このディレクトリが、`-S`のディレクトリ自身か、その配下か。 */
  isUnderSystemDir(absDir: string): boolean {
    return this.systemDirs.some((systemDir) => {
      const rel = relative(systemDir, absDir);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    });
  }

  private list(absDir: string): Promise<Map<string, string> | undefined> {
    const key = dirKey(absDir);
    let entry = this.cache.get(key);
    if (!entry) {
      entry = fs.readFile(join(absDir, CDL_FILE_LIST_NAME)).then(
        (buf) => parseCdlFileList(buf.toString("utf8")),
        () => undefined, // 一覧が無い（または読めない）ディレクトリは、従来どおりディレクトリを調べる
      );
      this.cache.set(key, entry);
    }
    return entry;
  }

  /**
   * 参照先として考えているファイル（絶対パス）について、そのファイルが入っているディレクトリの
   * 一覧で判定する。`-S`の配下のディレクトリで、一覧があるときだけ、一覧に従う。
   */
  async lookup(absFilePath: string): Promise<ListLookup> {
    const dir = dirname(absFilePath);
    if (!this.isUnderSystemDir(dir)) return { kind: "probe" };
    const list = await this.list(dir);
    if (!list) return { kind: "probe" };
    const entry = list.get(matchKey(basename(absFilePath)));
    return entry === undefined ? { kind: "unlisted" } : { kind: "listed", path: join(dir, entry) };
  }
}


export interface CdlFileListPlanItem {
  readonly path: string;
  readonly status: "new" | "same" | "differs";
}
export type CdlFileListPlan =
  | { readonly kind: "planned"; readonly planId: string; readonly items: readonly CdlFileListPlanItem[] }
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly path: string; readonly detail: string };
export type CdlFileListResult =
  | { readonly kind: "ok"; readonly rootListPath: string; readonly listCount: number; readonly skippedSame: number }
  | { readonly kind: "empty" }
  | { readonly kind: "changed"; readonly path: string }
  | { readonly kind: "failed"; readonly path: string; readonly detail: string; readonly writtenPaths: readonly string[] };

/** `_ROOT_CDL_FILES.tsv` の1行のうち、計画の時点で決まる列。番号は並び順に 1 から振る。 */
interface RootListRow {
  readonly number: number;
  readonly md5: string;
  readonly path: string;
}
interface PlannedFile extends CdlFileListPlanItem {
  /** `null` は、ほかの一覧を書き終えてから内容が決まるもの（ルート一覧）。 */
  readonly content: string | null;
  readonly hash: string | null;
}
interface StoredPlan {
  readonly rows: readonly RootListRow[];
  readonly rootListPath: string;
  readonly items: readonly PlannedFile[];
  readonly expiresAt: number;
}
export interface CdlFileListServiceOptions {
  readonly now?: () => number;
  readonly planLifetimeMs?: number;
}

function compareCodePoints(left: string, right: string): number {
  const a = [...left], b = [...right];
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const difference = a[index]!.codePointAt(0)! - b[index]!.codePointAt(0)!;
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

export function compareCdlNames(left: string, right: string): number {
  return compareCodePoints(left.toLowerCase(), right.toLowerCase()) || compareCodePoints(left, right);
}

export function compareCdlPaths(left: string, right: string): number {
  const a = left.split(/[\\/]/), b = right.split(/[\\/]/);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const difference = compareCdlNames(a[index]!, b[index]!);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

const md5 = (bytes: Buffer): string => createHash("md5").update(bytes).digest("hex");

/** 時差付きの ISO 8601、秒まで（例: `2027-01-01T12:34:56+09:00`）。 */
export function formatTimestamp(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const two = (value: number): string => String(value).padStart(2, "0");
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19);
  return `${local}${offset < 0 ? "-" : "+"}${two(Math.trunc(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
}

/** 既存のルート一覧が、タイムスタンプの列を除いて、これから作る内容と同じか（外部仕様5.3.y項目7の5）。 */
function sameRootList(existing: string, rows: readonly RootListRow[]): boolean {
  const lines = existing.split("\n");
  return lines.length === rows.length + 1 && lines.at(-1) === "" && rows.every((row, index) => {
    const columns = lines[index]!.split("\t");
    return columns.length === 4 && columns[0] === String(row.number) && columns[2] === row.md5 && columns[3] === row.path;
  });
}

const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);
const missing = (error: unknown): boolean => typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";

async function readExisting(path: string): Promise<Buffer | null> {
  await fileWrites.waitForPath(path);
  try { return await fs.readFile(path); } catch (error) { if (missing(error)) return null; throw error; }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await fileWrites.write(path, async (absolutePath) => {
    const temporary = `${absolutePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await fs.writeFile(temporary, content, "utf8");
      await fs.rename(temporary, absolutePath);
    } catch (error) {
      await fs.unlink(temporary).catch(() => {});
      throw error;
    }
  });
}

export class CdlFileListService {
  private readonly plans = new Map<string, StoredPlan>();
  private readonly now: () => number;
  private readonly lifetime: number;
  private busy = false;

  constructor(options: CdlFileListServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.lifetime = options.planLifetimeMs ?? 5 * 60_000;
  }

  /** Caller asks once about all `differs` paths; cancellation simply does not apply the plan. */
  async plan(root: string): Promise<CdlFileListPlan> {
    if (typeof root !== "string" || root.trim() === "" || /[\0\r\n]/.test(root)) {
      return { kind: "failed", path: typeof root === "string" ? root : "", detail: "有効な対象ディレクトリを指定してください。" };
    }
    const absoluteRoot = resolve(root);
    if (this.busy) return { kind: "failed", path: absoluteRoot, detail: "一覧生成は既に処理中です。" };
    this.busy = true;
    let currentPath = absoluteRoot;
    try {
      this.expirePlans();
      const rootStat = await fs.lstat(absoluteRoot);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw Error("対象はリンクではないディレクトリを指定してください。");
      const filesByDirectory = new Map<string, string[]>();
      const directories = [absoluteRoot];
      while (directories.length > 0) {
        const directory = directories.pop()!;
        currentPath = directory;
        const names = (await fs.readdir(directory)).sort(compareCdlNames);
        for (const name of names) {
          currentPath = join(directory, name);
          const stat = await fs.lstat(currentPath);
          if (stat.isDirectory() && !stat.isSymbolicLink()) { directories.push(currentPath); continue; }
          if (!/\.cdl$/i.test(name)) continue;
          let isFile = stat.isFile();
          if (stat.isSymbolicLink()) {
            try { isFile = (await fs.stat(currentPath)).isFile(); }
            catch (error) { if (!missing(error)) throw error; }
          }
          if (!isFile) continue;
          if (/[\r\n]/.test(currentPath)) throw Error("一覧には改行を含むファイル名を記録できません。");
          const files = filesByDirectory.get(directory) ?? [];
          files.push(name);
          filesByDirectory.set(directory, files);
        }
      }
      if (filesByDirectory.size === 0) return { kind: "empty" };
      const children = [...filesByDirectory.entries()].map(([directory, names]) => ({
        path: join(directory, CDL_FILE_LIST_NAME), content: names.sort(compareCdlNames).join("\n") + "\n",
      })).sort((left, right) => compareCdlPaths(left.path, right.path));
      const tabbed = children.find((child) => child.path.includes("\t"));
      if (tabbed) { currentPath = tabbed.path; throw Error("一覧にはタブを含むパスを記録できません。"); }
      const rows = children.map((child, index) => ({ number: index + 1, md5: md5(Buffer.from(child.content, "utf8")), path: child.path }));
      const rootListPath = join(absoluteRoot, "_ROOT_CDL_FILES.tsv");
      const outputs = [...children, { path: rootListPath, content: null }];
      const items: PlannedFile[] = [];
      for (const output of outputs) {
        currentPath = output.path;
        const existing = await readExisting(output.path);
        const same = existing !== null && (output.content === null
          ? sameRootList(existing.toString("utf8"), rows) : existing.equals(Buffer.from(output.content, "utf8")));
        items.push({ ...output, hash: existing === null ? null : hash(existing), status: existing === null ? "new" : same ? "same" : "differs" });
      }
      const planId = randomUUID();
      this.plans.set(planId, { rows, items, rootListPath, expiresAt: this.now() + this.lifetime });
      // Bound abandoned confirmations in addition to the plan's time limit.
      if (this.plans.size > 32) this.plans.delete(this.plans.keys().next().value!);
      return { kind: "planned", planId, items: items.map(({ path, status }) => ({ path, status })) };
    } catch (error) {
      return { kind: "failed", path: currentPath, detail: detail(error) };
    } finally { this.busy = false; }
  }

  async apply(planId: string): Promise<CdlFileListResult> {
    this.expirePlans();
    const plan = this.plans.get(planId);
    if (!plan) return { kind: "failed", path: "", detail: "一覧生成の計画が無効または期限切れです。再度作成してください。", writtenPaths: [] };
    if (this.busy) return { kind: "failed", path: plan.rootListPath, detail: "一覧生成は既に処理中です。", writtenPaths: [] };
    this.busy = true;
    this.plans.delete(planId);
    const writtenPaths: string[] = [];
    let currentPath = plan.rootListPath;
    try {
      // Inspect all preconditions before writing even the first child.
      for (const item of plan.items) {
        currentPath = item.path;
        const bytes = await readExisting(item.path);
        if ((bytes === null ? null : hash(bytes)) !== item.hash) return { kind: "changed", path: item.path };
      }
      for (const item of plan.items) {
        currentPath = item.path;
        if (item.status === "same") continue;
        await writeAtomic(item.path, item.content ?? await this.rootList(plan.rows));
        writtenPaths.push(item.path);
      }
      return { kind: "ok", rootListPath: plan.rootListPath, listCount: plan.items.length - 1,
        skippedSame: plan.items.filter((item) => item.status === "same").length };
    } catch (error) {
      return { kind: "failed", path: currentPath, detail: detail(error), writtenPaths };
    } finally { this.busy = false; }
  }

  /** 一覧の更新日時を載せるので、一覧をすべて書き終えてから呼ぶ。 */
  private async rootList(rows: readonly RootListRow[]): Promise<string> {
    const lines = await Promise.all(rows.map(async (row) =>
      [row.number, formatTimestamp((await fs.stat(row.path)).mtime), row.md5, row.path].join("\t") + "\n"));
    return lines.join("");
  }

  private expirePlans(): void {
    const now = this.now();
    for (const [id, plan] of this.plans) if (plan.expiresAt <= now) this.plans.delete(id);
  }
}
