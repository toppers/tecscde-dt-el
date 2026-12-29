// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { CdlDocumentLoader } from "../../src/renderer/cdl/document-builder";
import { CreateJoinCommand } from "../../src/renderer/commands/join-commands";
import { emptyPortTypeIndex } from "../../src/renderer/cdl/port-type-index";
import { PropertyPanelView } from "../../src/renderer/app/property-panel";
import { AppStore } from "../../src/renderer/app/store";
import { SvgExporter } from "../../src/renderer/export/svg-exporter";
import { SvgRenderer } from "../../src/renderer/render/svg-renderer";
import { defaultCanvasView, MM_TO_PX, SelectionState } from "../../src/renderer/render/view";

const SOURCE = `
signature sOk { void f([in] int x); };
signature sBadType { void f([in] foo_t x); };
celltype tServer { entry sOk eS; };
celltype tClient { call sOk cS; };
celltype tNoSig { entry sUndefined eX; };
celltype tBadType { entry sBadType eB[2]; };
cell tServer okServer {};
cell tClient okClient { cS = okServer.eS; };
cell tClient unjoined {};
cell tClient joinMissing { cS = nowhere.eS; };
cell tNoSig sigMissing {};
cell tBadType ctypeMissing {};
cell tNothing celltypeMissing {};
`;
const INCOMPLETE = ["celltypeMissing", "ctypeMissing", "joinMissing", "sigMissing"];

const load = () => {
  const loaded = CdlDocumentLoader.loadSingle(SOURCE, "main.cdl");
  return { ...loaded, incomplete: { structuralIssues: loaded.diagnostics, portTypes: loaded.portTypeIndex } };
};
const marked = (root: ParentNode, selector: string): string[] =>
  Array.from(root.querySelectorAll<SVGGElement>("#cells > g[data-cell-id]"))
    .filter((group) => group.querySelector(selector)).map((group) => group.dataset["cellId"]!).sort();

describe("incomplete cells (internal spec 5B.1, 6C.2)", () => {
  it("shows the badge and the dashed frame for all four causes, and only for them", () => {
    const { document: doc, incomplete } = load();
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    new SvgRenderer(svg).render(doc, defaultCanvasView(), SelectionState.empty(), incomplete);
    expect(marked(svg, ".badge-incomplete")).toEqual(INCOMPLETE);
    expect(marked(svg, ".cell-rect.unresolved")).toEqual(INCOMPLETE);
  });

  it("keeps the dashed frame when the status symbols are hidden", () => {
    const { document: doc, incomplete } = load();
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    new SvgRenderer(svg).render(doc, { ...defaultCanvasView(), showStatusSymbols: false }, SelectionState.empty(), incomplete);
    expect(marked(svg, ".badge-incomplete")).toEqual([]);
    expect(marked(svg, ".cell-rect.unresolved")).toEqual(INCOMPLETE);
  });

  it("redraws unchanged cells when only the resolution results change", () => {
    const { document: doc, incomplete } = load();
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const renderer = new SvgRenderer(svg);
    renderer.render(doc, defaultCanvasView(), SelectionState.empty(), incomplete);
    renderer.render(doc, defaultCanvasView(), SelectionState.empty(), { structuralIssues: [], portTypes: emptyPortTypeIndex() });
    expect(marked(svg, ".badge-incomplete")).toEqual(["celltypeMissing"]);
  });

  it("clears the mark once the call port is joined again", () => {
    const { document: doc, incomplete } = load();
    const id = (name: string) => doc.cellValues().find((cell) => cell.name === name)!.id;
    const joined = new CreateJoinCommand(id("joinMissing"), "cS", null, id("okServer"), "eS").apply(doc);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const renderer = new SvgRenderer(svg);
    renderer.render(doc, defaultCanvasView(), SelectionState.empty(), incomplete);
    renderer.render(joined, defaultCanvasView(), SelectionState.empty(), incomplete);
    expect(marked(svg, ".badge-incomplete")).toEqual(INCOMPLETE.filter((name) => name !== "joinMissing"));
    expect(marked(svg, ".cell-rect.unresolved")).not.toContain("joinMissing");
  });

  it("exports the same marks as the canvas", () => {
    const { document: doc, incomplete } = load();
    const { svg } = SvgExporter.build(doc, defaultCanvasView(), "paper", "main", incomplete);
    expect(svg.match(/badge-incomplete/g)).toHaveLength(4);
  });

  it("explains the reason in the property panel once per port", () => {
    const { document: doc, diagnostics, portTypeIndex } = load();
    const store = new AppStore();
    store.loadDocument(doc, null, diagnostics, [], new Map(), [], undefined, [], portTypeIndex);
    const root = document.createElement("div");
    const panel = new PropertyPanelView(root, store);
    const reason = (name: string): string => {
      store.setSelection(SelectionState.ofCells([doc.cellValues().find((cell) => cell.name === name)!.id]));
      panel.render();
      return root.querySelector(".prop-incomplete-reasons")?.textContent ?? "";
    };
    expect(reason("joinMissing")).toContain("結合先のセルが見つかりません");
    expect(reason("sigMissing")).toContain("ポート eX");
    expect(reason("ctypeMissing").match(/ポート eB/g)).toHaveLength(1);
    expect(reason("celltypeMissing")).toContain("セルタイプ");
    expect(reason("okClient")).toBe("");
    expect(reason("unjoined")).toBe("");
  });

  it.each([0.05, 0.5, 1, 2])("scales labels and badges with the zoom and keeps badges inside the cell (%s)", (zoom) => {
    const loaded = CdlDocumentLoader.loadSingle(SOURCE, "main.cdl", false); // RO も並ぶ最も広い組み合わせ
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    new SvgRenderer(svg).render(loaded.document, { ...defaultCanvasView(), zoom }, SelectionState.empty(),
      { structuralIssues: loaded.diagnostics, portTypes: loaded.portTypeIndex });
    for (const cell of loaded.document.cellValues()) {
      const content = svg.querySelector<SVGGElement>(`#cells > [data-cell-id="${cell.id}"] > .cell-content`)!;
      const k = MM_TO_PX * zoom;
      const [x, y, scale] = content.getAttribute("transform")!.match(/[\d.]+/g)!.map(Number) as [number, number, number];
      expect(x).toBeCloseTo((cell.x + cell.width / 2) * k);
      expect(y).toBeCloseTo((cell.y + cell.height / 2) * k);
      expect(scale).toBe(zoom);
      expect(content.querySelector(".cell-label")).not.toBeNull();
      expect(content.querySelector(".cell-status-badges")).not.toBeNull();
    }
  });

  it("shrinks the badge row so that it fits a very small cell", () => {
    const loaded = CdlDocumentLoader.loadSingle(
      `${SOURCE}\n__tool_info__("tecscde") {"cell_list":{"joinMissing":{"location":[20,20,8,5],"region":"::"}}}`, "main.cdl", false);
    const cell = loaded.document.cellValues().find((candidate) => candidate.name === "joinMissing")!;
    expect([cell.width, cell.height]).toEqual([8, 5]);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    new SvgRenderer(svg).render(loaded.document, defaultCanvasView(), SelectionState.empty(),
      { structuralIssues: loaded.diagnostics, portTypes: loaded.portTypeIndex });
    const row = svg.querySelector(`#cells > [data-cell-id="${cell.id}"] .cell-status-badges`)!;
    expect(row.children).toHaveLength(3);
    const [, bottom, scale] = /translate\(0, ([\d.]+)\) scale\(([\d.]+)\)/.exec(row.getAttribute("transform")!)!.map(Number) as [number, number, number];
    expect(42 * scale).toBeLessThanOrEqual(cell.width * MM_TO_PX);
    expect(bottom).toBeLessThanOrEqual((cell.height * MM_TO_PX) / 2);
    expect(13 * scale).toBeLessThanOrEqual(cell.height * MM_TO_PX);
  });
});
