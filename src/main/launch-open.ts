// [[TECSCDE-DT-EL内部仕様 - 07K 関連付け入力の収集と一括オープン]]: 起動引数と、二重起動から渡された値の解釈。

import { isAbsolute, resolve } from "node:path";
import { fileKind } from "../shared/file-kind.js";

/** 関連付けの登録が、複数のファイルを1つの要求として渡すときの指定。通常の起動引数と区別する。 */
const ASSOCIATION_FLAG = "--tecs-open-associated";

/**
 * 起動引数から、一度に開くパスの列を得る。相対パスは、起動した側の `cwd` で解決する。
 * 通常の引数は先頭の1件だけ、関連付けの指定があるときは `--` より後ろの全件（外部仕様5.3）。
 */
export function parseLaunchPaths(args: readonly string[], cwd: string): string[] {
  const separator = args.indexOf("--");
  const candidates = args.includes(ASSOCIATION_FLAG) && separator >= 0 ? args.slice(separator + 1) : args;
  const paths = candidates.filter((arg) => fileKind(arg) !== undefined);
  return (candidates === args ? paths.slice(0, 1) : paths).map((path) => resolve(cwd, path));
}

/** 別プロセスから届いた値を検査する。空の列は「ファイルなし」、`undefined` は不正な値。 */
export function readLaunchPaths(data: unknown): string[] | undefined {
  const paths = (data as { paths?: unknown } | null | undefined)?.paths;
  if (!Array.isArray(paths)) return undefined;
  return paths.every((path) => typeof path === "string" && isAbsolute(path) && fileKind(path) !== undefined)
    ? paths as string[] : undefined;
}

/** 画面の準備ができるまで要求をためて、受け取った順に渡す。 */
export class LaunchOpenQueue {
  private readonly waiting: (readonly string[])[] = [];
  private deliver: ((paths: readonly string[]) => void) | undefined;

  get isEmpty(): boolean { return this.waiting.length === 0; }

  accept(paths: readonly string[]): void {
    if (paths.length === 0) return;
    if (this.deliver) this.deliver(paths);
    else this.waiting.push(paths);
  }

  connect(deliver: (paths: readonly string[]) => void): void {
    this.deliver = deliver;
    for (const paths of this.waiting.splice(0)) deliver(paths);
  }

  disconnect(): void { this.deliver = undefined; }
}
