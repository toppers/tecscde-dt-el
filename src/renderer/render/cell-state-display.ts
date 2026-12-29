// [[TECSCDE-DT-EL内部仕様]] 第5B章5B.1節 — 色に依存しないセル状態の導出。
// 描画・プロパティ・画像出力が同じ判定を使う。

import type { Cell } from "../model/cell";
import type { TecscdeDocument } from "../model/document";
import type { Diagnostic } from "../diagnostics/types";
import { portTypeKey, type PortTypeIndex } from "../cdl/port-type-index";

export interface CellVisualState {
  readonly readOnly: boolean;
  readonly incompleteReasons: readonly string[];
  /** `null` は、型が未解決のため判定できないことを表す。 */
  readonly unconnectedCallPortIds: readonly string[] | null;
}

/** ドキュメントの外にある、読み込み時の解決結果。 */
export interface CellStateInputs {
  readonly structuralIssues?: readonly Diagnostic[];
  readonly portTypes?: PortTypeIndex;
}

export function deriveCellVisualState(
  doc: TecscdeDocument | undefined,
  cell: Cell,
  { structuralIssues = [], portTypes }: CellStateInputs = {},
): CellVisualState {
  const reasons = new Set<string>();
  if (cell.celltypeUnresolved) reasons.add("セルタイプを解決できません");
  for (const issue of structuralIssues) {
    if (issue.code !== "W-MISSING-JOIN-TARGET" || issue.relatedCellId !== cell.id) continue;
    // 読み込み後に結合し直した呼び口は、診断が残っていても解消済みとする。
    const pending = cell.cports.some((port) => {
      const join = port.name === issue.relatedPortName && port.joinId ? doc?.getJoin(port.joinId) : undefined;
      return port.name === issue.relatedPortName && !(join && doc?.getCell(join.eportCellId));
    });
    if (pending) reasons.add(issue.message);
  }
  // シグニチャと C の型の診断は宣言を指し、セルに結び付かないので、型の索引で判定する。
  for (const [direction, ports] of [["call", cell.cports], ["entry", cell.eports]] as const) {
    for (const port of ports) {
      if (portTypes?.ports.get(portTypeKey(cell.celltypeName, direction, port.name))?.valid === false) {
        reasons.add(`ポート ${port.name} のシグニチャまたは C の型を解決できません`);
      }
    }
  }
  return {
    readOnly: !cell.editable,
    incompleteReasons: [...reasons],
    unconnectedCallPortIds: cell.celltypeUnresolved ? null : cell.cports.filter((port) => port.joinId === null)
      .map((port) => `${port.name}${port.subscript === null ? "" : `[${port.subscript}]`}`),
  };
}

export function cellVisualStateDescription(cell: Cell, state: CellVisualState): string {
  const ports = state.unconnectedCallPortIds;
  const connectivity = ports === null ? "型が未解決のため未結合を判定できません。"
    : ports.length ? `未結合の呼び口 ${ports.length}件: ${ports.join("、")}。`
      : "未結合の呼び口はありません。";
  const incomplete = state.incompleteReasons.length ? `不完全: ${state.incompleteReasons.join("、")}。` : "";
  return `${cell.name}。${state.readOnly ? "編集不可" : "編集可能"}。${incomplete}${connectivity}`;
}

export type CellStateBadge = "readonly" | "incomplete" | "unconnected";
const badgeText = { readonly: "RO", incomplete: "!", unconnected: "U" } as const;

/** SVG primitives for the fixed legend. */
export function appendStateBadge(parent: SVGElement, kind: CellStateBadge, x: number, y: number, width: number, height: number): void {
  const doc = parent.ownerDocument, ns = "http://www.w3.org/2000/svg";
  const group = doc.createElementNS(ns, "g"); group.dataset["state"] = kind;
  const shape = doc.createElementNS(ns, kind === "readonly" ? "rect" : kind === "incomplete" ? "polygon" : "circle");
  if (kind === "readonly") {
    shape.setAttribute("x", String(x)); shape.setAttribute("y", String(y)); shape.setAttribute("width", String(width)); shape.setAttribute("height", String(height));
  } else if (kind === "incomplete") shape.setAttribute("points", `${x + width / 2},${y} ${x + width},${y + height} ${x},${y + height}`);
  else { shape.setAttribute("cx", String(x + width / 2)); shape.setAttribute("cy", String(y + height / 2)); shape.setAttribute("r", String(Math.min(width, height) / 2)); }
  shape.setAttribute("fill", "#ffffff"); shape.setAttribute("stroke", "#111111"); shape.setAttribute("stroke-width", String(Math.max(0.15, height * 0.06)));
  const text = doc.createElementNS(ns, "text"); text.textContent = badgeText[kind];
  text.setAttribute("x", String(x + width / 2)); text.setAttribute("y", String(y + height * 0.76));
  text.setAttribute("text-anchor", "middle"); text.setAttribute("font-size", String(height * (kind === "readonly" ? 0.65 : 0.75)));
  text.setAttribute("font-family", "sans-serif"); text.setAttribute("fill", "#111111");
  group.append(shape, text); parent.append(group);
}
