import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LaunchOpenQueue, parseLaunchPaths, readLaunchPaths } from "../../src/main/launch-open.js";

const cwd = resolve("/work");
const at = (name: string) => resolve(cwd, name);

// 外部仕様5.3、内部仕様7K。
describe("launch paths", () => {
  it("opens only the first file of ordinary arguments", () => {
    expect(parseLaunchPaths([".", "--inspect", "a.txt", "A.CDL", "b.cdl"], cwd)).toEqual([at("A.CDL")]);
    expect(parseLaunchPaths(["--inspect"], cwd)).toEqual([]);
    expect(parseLaunchPaths(["--", "a.cdl", "b.cdl"], cwd)).toEqual([at("a.cdl")]);
  });

  it("keeps every file and its order for an association request", () => {
    expect(parseLaunchPaths(["--tecs-open-associated", "--", "a.cdl", "b.cde", "a.cdl"], cwd))
      .toEqual([at("a.cdl"), at("b.cde"), at("a.cdl")]);
  });

  it("rejects malformed data from another process", () => {
    expect(readLaunchPaths({ paths: [at("a.cdl")] })).toEqual([at("a.cdl")]);
    expect(readLaunchPaths({ paths: [] })).toEqual([]);
    for (const data of [undefined, null, {}, { paths: "a.cdl" }, { paths: ["a.cdl"] }, { paths: [at("a.exe")] }, { paths: [1] }]) {
      expect(readLaunchPaths(data)).toBeUndefined();
    }
  });

  it("holds requests until the window is ready and keeps their order", () => {
    const queue = new LaunchOpenQueue(), seen: string[] = [];
    queue.accept([]);
    expect(queue.isEmpty).toBe(true);
    queue.accept(["a"]); queue.accept(["b"]);
    queue.connect((paths) => seen.push(...paths));
    queue.accept(["c"]);
    queue.disconnect();
    queue.accept(["d"]);
    expect(seen).toEqual(["a", "b", "c"]);
    expect(queue.isEmpty).toBe(false);
  });
});
