import { expect, it } from "vitest";
import { DiagnosticSourceRegistry } from "../../src/renderer/diagnostics/diagnostic-source-registry";

it("keeps analyzed text isolated by generation and source identity", () => {
  const first = new DiagnosticSourceRegistry();
  const second = new DiagnosticSourceRegistry();
  const ref = { sourceId: "document", displayName: "main.cdl", snapshotId: "1", origin: "memory" } as const;

  first.register(ref, "first\r\n");
  expect(second.resolve(ref)).toBeUndefined();
  second.register(ref, "second");

  expect(first.resolve(ref)).toBe("first\r\n");
  expect(second.resolve(ref)).toBe("second");
  expect(first.resolve({ ...ref, sourceId: "other" })).toBeUndefined();
  expect(first.resolve({ sourceId: "document", displayName: "main.cdl", origin: "memory" })).toBeUndefined();
  expect(() => first.register(ref, "replacement")).toThrow();
  expect(first.resolve(ref)).toBe("first\r\n");
});
