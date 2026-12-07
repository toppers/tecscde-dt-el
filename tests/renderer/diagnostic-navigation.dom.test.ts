/** @vitest-environment happy-dom */
import { describe, expect, it, vi } from "vitest";
import { AppStore } from "../../src/renderer/app/store";
import { DefinitionFileView } from "../../src/renderer/app/definition-file-view";
import { DiagnosticsPanelView } from "../../src/renderer/app/diagnostics-panel";
import { DiagnosticNavigator } from "../../src/renderer/app/diagnostic-navigator";
import { DiagnosticSourceRegistry } from "../../src/renderer/diagnostics/diagnostic-source-registry";
import { CdlDocumentLoader } from "../../src/renderer/cdl/document-builder";
import { asCellId } from "../../src/renderer/model/ids";
import type { Diagnostic } from "../../src/renderer/diagnostics/types";

const doc = () => CdlDocumentLoader.loadSingle("celltype t {} ; cell t A {};", "/model.cdl").document;
const position = { file: "/src.cdl", line: 2, column: 5 };
const coordinates = { lineBase: 1, columnBase: 1, columnUnit: "utf8-byte" } as const;
const diagnostic = (extra: Partial<Diagnostic>): Diagnostic => ({
  severity: "error", code: "G1016", message: "invalid", ...extra,
});

describe("diagnostic navigation", () => {
  it("offers diagram and source actions independently and keeps source navigation read-only", () => {
    const store = new AppStore(doc());
    const sourceRef = new DiagnosticSourceRegistry().capture({
      sourceId: "plugin:src", displayName: "plugin:src", origin: "generated", matchesAnalyzedInput: true,
    }, "first\r\n\t日<img>");
    const source = { location: position, coordinateKind: coordinates, sourceRef };
    store.setTecsgenDiagnostics([
      diagnostic({ relatedCellId: asCellId("A"), ...source }),
      diagnostic({ relatedCellId: asCellId("A") }),
      diagnostic({ relatedCellId: asCellId("gone"), ...source }),
      diagnostic({ location: position }),
    ]);
    const readFile = vi.fn();
    const view = new DefinitionFileView({ document, readFile });
    try {
      const root = document.createElement("section");
      const panel = new DiagnosticsPanelView(document.createElement("button"), root, store, new DiagnosticNavigator(store, view));
      panel.open();
      const rows = root.querySelectorAll(".diag-item");
      expect(rows[0]!.lastElementChild?.textContent).toContain("ジャンプ");
      expect(rows[0]!.lastElementChild?.textContent).toContain("ソースへ");
      expect(rows[1]!.lastElementChild?.textContent).toBe("ジャンプ");
      expect(rows[2]!.lastElementChild?.textContent).toBe("ソースへ");
      expect(rows[3]!.lastElementChild?.textContent).toContain("移動先なし");
      const before = [store.getDocument(), store.history, store.selection, store.view, store.isDirty()];
      rows[2]!.querySelector("button")!.click();
      const body = document.querySelector(".definition-file-window pre")!;
      expect(body.querySelector("img")).toBeNull();
      expect(body.querySelector(".diagnostic-source-line")?.textContent).toContain("\t日<img>");
      expect(body.querySelector(".diagnostic-source-caret")?.previousSibling?.textContent).toBe("\t日");
      expect(readFile).not.toHaveBeenCalled();
      expect([store.getDocument(), store.history, store.selection, store.view, store.isDirty()])
        .toEqual(before);
    } finally {
      view.dispose();
    }
  });

  it("ignores a pending read after the diagnostic generation changes", async () => {
    const store = new AppStore(doc());
    const item = diagnostic({ location: position, sourceRef: {
      origin: "file", sourceId: "/src.cdl", displayName: "/src.cdl", absolutePath: "/src.cdl",
    } });
    store.setTecsgenDiagnostics([item]);
    let finish!: (value: { path: string; content: string }) => void;
    const view = new DefinitionFileView({ document, readFile: () => new Promise(resolve => { finish = resolve; }) });
    try {
      const navigator = new DiagnosticNavigator(store, view);
      const pending = navigator.openSource(item);
      store.setTecsgenDiagnostics([]);
      finish({ path: "/src.cdl", content: "obsolete" });
      await pending;
      expect(document.querySelector(".definition-file-window pre")?.textContent).not.toContain("obsolete");
    } finally {
      view.dispose();
    }
  });
});
