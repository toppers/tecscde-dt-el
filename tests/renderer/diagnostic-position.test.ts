import { expect, it } from "vitest";
import { resolveDiagnosticPosition } from "../../src/renderer/diagnostics/diagnostic-position";
import type { DiagnosticCoordinateKind } from "../../src/renderer/diagnostics/types";

const kind: DiagnosticCoordinateKind = { lineBase: 1, columnBase: 1, columnUnit: "utf8-byte" };
const source = "head\r\n日\t😀x\r\n";

it.each([
  ["utf8-byte", 9, 4],
  ["utf16-code-unit", 5, 4],
  ["unicode-code-point", 4, 4],
  ["utf8-byte", 10, 5],
] as const)("maps %s column %i to UTF-16 offset %i", (columnUnit, column, expected) => {
  expect(resolveDiagnosticPosition(source, { line: 2, column }, { ...kind, columnUnit }))
    .toEqual({ kind: "exact", lineIndex: 1, columnIndex: expected });
});

it.each([
  [2, "utf8-byte", "column-not-boundary"],
  [6, "utf8-byte", "column-not-boundary"],
  [4, "utf16-code-unit", "column-not-boundary"],
  [11, "utf8-byte", "column-out-of-range"],
  [0, "utf8-byte", "invalid-column"],
  [1.5, "utf8-byte", "invalid-column"],
  [Infinity, "utf8-byte", "invalid-column"],
  [undefined, "utf8-byte", "column-missing"],
  [1, "unknown", "column-unit-unknown"],
] as const)("keeps the line for column %s in %s", (column, columnUnit, reason) => {
  const position = column === undefined ? { line: 2 } : { line: 2, column };
  expect(resolveDiagnosticPosition(source, position, { ...kind, columnUnit }))
    .toEqual({ kind: "line-only", lineIndex: 1, reason });
});

it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid line %s", (line) => {
  expect(resolveDiagnosticPosition(source, { line }, kind))
    .toEqual({ kind: "unavailable", reason: "invalid-line" });
});

it("preserves empty lines and EOF, and rejects unknown or out-of-range lines", () => {
  expect(resolveDiagnosticPosition(source, { line: 2, column: 0 }, { ...kind, lineBase: 0, columnBase: 0 }))
    .toEqual({ kind: "exact", lineIndex: 2, columnIndex: 0 });
  expect(resolveDiagnosticPosition("", { line: 1, column: 1 }, kind))
    .toEqual({ kind: "exact", lineIndex: 0, columnIndex: 0 });
  expect(resolveDiagnosticPosition("a\rb\n", { line: 2, column: 1 }, kind))
    .toEqual({ kind: "exact", lineIndex: 1, columnIndex: 0 });
  expect(resolveDiagnosticPosition(source, { line: 4 }, kind))
    .toEqual({ kind: "unavailable", reason: "line-out-of-range" });
  expect(resolveDiagnosticPosition(source, { line: 2 }))
    .toEqual({ kind: "unavailable", reason: "line-base-unknown" });
});
