import type { DiagnosticCoordinateKind, SourceLocation } from "./types";

type PositionResult =
  | { readonly kind: "exact"; readonly lineIndex: number; readonly columnIndex: number }
  | {
      readonly kind: "line-only";
      readonly lineIndex: number;
      readonly reason: "column-missing" | "column-unit-unknown" | "invalid-column"
        | "column-not-boundary" | "column-out-of-range";
    }
  | {
      readonly kind: "unavailable";
      readonly reason: "line-base-unknown" | "invalid-line" | "line-out-of-range";
    };

const utf8 = new TextEncoder();

/** Converts a raw diagnostic position to zero-based view coordinates. */
export function resolveDiagnosticPosition(
  source: string,
  position: Pick<SourceLocation, "line"> & Partial<Pick<SourceLocation, "column">>,
  coordinates?: DiagnosticCoordinateKind,
): PositionResult {
  if (coordinates === undefined) return { kind: "unavailable", reason: "line-base-unknown" };

  const lineIndex = position.line - coordinates.lineBase;
  if (!Number.isInteger(lineIndex) || lineIndex < 0) {
    return { kind: "unavailable", reason: "invalid-line" };
  }
  const line = source.split(/\r\n|\r|\n/)[lineIndex];
  if (line === undefined) return { kind: "unavailable", reason: "line-out-of-range" };
  if (position.column === undefined) return { kind: "line-only", lineIndex, reason: "column-missing" };
  const unit = coordinates.columnUnit;
  if (unit === "unknown") return { kind: "line-only", lineIndex, reason: "column-unit-unknown" };

  const target = position.column - coordinates.columnBase;
  if (!Number.isInteger(target) || target < 0) {
    return { kind: "line-only", lineIndex, reason: "invalid-column" };
  }
  let offset = 0;
  let columnIndex = 0;
  for (const character of line) {
    if (offset === target) break;
    if (unit === "utf8-byte") offset += utf8.encode(character).length;
    else if (unit === "utf16-code-unit") offset += character.length;
    else offset++;
    columnIndex += character.length;
  }
  if (offset === target) return { kind: "exact", lineIndex, columnIndex };
  const reason = offset > target ? "column-not-boundary" : "column-out-of-range";
  return { kind: "line-only", lineIndex, reason };
}
