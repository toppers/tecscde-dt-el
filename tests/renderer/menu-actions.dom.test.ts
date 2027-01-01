/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AppShell } from "../../src/renderer/app/shell";
import { AppStore } from "../../src/renderer/app/store";
import { SelectionState } from "../../src/renderer/render/view";
import { CdlDocumentLoader } from "../../src/renderer/cdl/document-builder";
import { buildMenuTemplate } from "../../src/main/menu";
import { DISPLAY_CHOICES, DISPLAY_TOGGLES, readMenuState } from "../../src/renderer/app/menu-state";
import type { MenuState } from "../../src/shared/ipc-types";
import type { MenuItemConstructorOptions } from "electron";

// 外部仕様3.9、内部仕様2C.3: メニューから届いた操作を、実行してよいか画面側で判断する。
const regions = "namespace nX { celltype tX { attr { int v = 1; }; }; }; region rA { region rB { cell tMain C {}; }; };";
const source = "signature sMain { void f(void); }; celltype tMain { entry sMain e; }; cell tMain A {}; cell tMain B {};";
const tick = () => new Promise((done) => setTimeout(done, 0));
const toolSettings = {
  revision: 1, tecsgenPath: "", tecspath: "", effectiveSource: "settings", effectiveCommand: "tecsgen",
  executable: "tecsgen", prefixArgs: [], override: false, pluginTypeSource: "external", cdlFilesRoot: "",
};

let shell: AppShell | undefined;
let modalOpen = false;

function mount(cdl = source) {
  const html = readFileSync(resolve(__dirname, "../../src/renderer/index.html"), "utf8");
  document.body.innerHTML = html.split("<body>")[1]!.split("</body>")[0]!.replace(/<script[\s\S]*?<\/script>/g, "");
  const store = new AppStore(CdlDocumentLoader.loadSingle(cdl, "/project/main.cdl").document);
  const clipboard = { writeText: vi.fn(async () => {}), readText: vi.fn(async () => "") };
  const tecsgen = { checkPath: vi.fn(), commandLine: vi.fn(async () => "tecsgen main.cdl") };
  const settings = {
    getToolSettings: vi.fn(async () => toolSettings), getAppInformation: vi.fn(async () => ({})),
    updateToolSettings: vi.fn(async () => ({ ok: true, settings: toolSettings })),
  };
  const gateway = { onRestoreFileBrowserRoot: vi.fn(), resolveImports: vi.fn(async () => []) };
  let choose: (action: string) => void = () => { throw new Error("メニューが結線されていない"); };
  const unsubscribe = vi.fn();
  const editText = vi.fn();
  const setState = vi.fn<(state: MenuState) => void>();
  shell = new AppShell({
    root: document, store, win: window, gateway: gateway as never, clipboard: clipboard as never,
    tecsgen: tecsgen as never, settings: settings as never,
    menu: { onAction: (listener) => { choose = listener; return unsubscribe; }, editText, setState },
  });
  shell.start();
  const state = () => setState.mock.lastCall![0];
  return { shell, store, clipboard, tecsgen, settings, setState, state, editText, unsubscribe, choose: (action: string) => choose(action) };
}
const selectAll = (store: AppStore) =>
  store.setSelection(SelectionState.ofCells(store.getDocument().cellValues().map((cell) => cell.id)));

beforeEach(() => {
  modalOpen = false;
  vi.spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (this: HTMLDialogElement) { this.open = true; });
  // happy-dom は :modal を判定できないので、この問い合わせだけを差し替える。実際の判定はビルドした版で確かめる。
  const query = document.querySelector.bind(document);
  vi.spyOn(document, "querySelector").mockImplementation(((selector: string) =>
    selector === "dialog:modal" ? (modalOpen ? document.body : null) : query(selector)) as never);
});
afterEach(() => { shell?.dispose(); shell = undefined; document.body.replaceChildren(); vi.restoreAllMocks(); });

describe("menu actions", () => {
  it("runs the same actions as the keys", () => {
    const { store, clipboard, choose } = mount();
    choose("selectAll");
    expect(store.selection.cellIds.size).toBe(2);
    choose("copy");
    expect(clipboard.writeText).toHaveBeenCalledOnce();
    choose("deleteCells");
    expect(store.getDocument().cellCount).toBe(0);
    choose("undo");
    expect(store.getDocument().cellCount).toBe(2);
    choose("zoomTo:150");
    expect(store.view.zoom).toBeCloseTo(1.5);
    choose("zoomReset");
    expect(store.view.zoom).toBeCloseTo(1);
  });

  it("edits the text, not the cells, while a text field has the focus", () => {
    const { store, clipboard, editText, choose } = mount();
    selectAll(store);
    choose("focusSearch");
    expect(document.activeElement?.id).toBe("search-input");
    for (const action of ["cut", "copy", "paste", "selectAll", "undo", "redo"]) choose(action);
    expect(editText.mock.calls.flat()).toEqual(["cut", "copy", "paste", "selectAll", "undo", "redo"]);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(store.getDocument().cellCount).toBe(2);
  });

  it("copies the cells while the slider has the focus", () => {
    const { store, clipboard, editText, choose } = mount();
    selectAll(store);
    document.querySelector<HTMLInputElement>("#zoom-slider")!.focus();
    choose("copy");
    expect(clipboard.writeText).toHaveBeenCalledOnce();
    expect(editText).not.toHaveBeenCalled();
  });

  it("does nothing while a modal or the export dialog is open, except editing text", () => {
    const { store, editText, choose } = mount();
    selectAll(store);
    modalOpen = true;
    choose("deleteCells");
    document.querySelector<HTMLInputElement>("#search-input")!.focus();
    choose("paste");
    expect(editText).toHaveBeenCalledWith("paste");
    modalOpen = false;
    choose("exportDiagram");
    choose("deleteCells");
    expect(store.getDocument().cellCount).toBe(2);
  });

  it("ignores an item that the menu shows as disabled", () => {
    const { store, tecsgen, state, choose } = mount();
    expect(state().disabled).toContain("copyTecsgenCommand");
    expect(store.filePath).toBeNull();
    choose("copyTecsgenCommand:cmd");
    expect(tecsgen.commandLine).not.toHaveBeenCalled();
  });

  // 内部仕様2C.9.1: 状態も条件もストアから求める。条件の一覧は同節の表。
  it("derives the disabled actions from the store alone", () => {
    const { store, choose } = mount(source + regions);
    const listed = ["undo", "redo", "deleteCells", "alignTop", "alignLeft", "moveActiveToTop", "autoPlace", "autoPlaceAll",
      "generate", "copyTecsgenCommand", "paper", "emphasizeCellName"];
    const disabled = (): string[] => {
      const state = readMenuState({ store, navigatorShown: false, diagnosticsShown: false, editingText: false, hasCelltype: false, hasDefinition: false });
      return listed.filter((name) => state.disabled.includes(name));
    };
    const noFile = ["generate", "copyTecsgenCommand"];
    expect(disabled()).toEqual(["undo", "redo", "deleteCells", "alignTop", "alignLeft", "moveActiveToTop", "autoPlace", ...noFile]);
    selectAll(store);
    expect(disabled()).toEqual(["undo", "redo", "alignTop", "moveActiveToTop", ...noFile]);
    choose("alignLeft");
    expect(disabled()).toEqual(["redo", "alignTop", "alignLeft", "moveActiveToTop", ...noFile]);
    choose("deleteCells");
    expect(disabled()).toEqual(["redo", "deleteCells", "alignTop", "alignLeft", "moveActiveToTop", "autoPlace", "autoPlaceAll", ...noFile]);
    choose("undo");
    expect(disabled()).not.toContain("redo");
    choose("cellName:hide");
    expect(disabled()).toContain("emphasizeCellName");
    store.markSaved("/project/main.cdl");
    expect(disabled()).not.toContain("generate");
    store.setGenerating(true);
    expect(disabled()).toContain("generate");
    expect(disabled()).not.toContain("copyTecsgenCommand");
  });

  it("toggles each display setting, and saves only the ones that settings.json holds", () => {
    const { store, settings, state, choose } = mount();
    for (const name of Object.keys(DISPLAY_TOGGLES)) {
      const before = state().checked.includes(name);
      choose(name);
      expect([name, state().checked.includes(name)]).toEqual([name, !before]);
    }
    expect(store.view.filters).toMatchObject({ colorByRegion: true, showSignatureNames: false, emphasizeCellName: true,
      showCelltypeName: false, showStatusSymbols: false, activeOnly: true });
    choose("namespace:dot"); choose("namespace:dot"); choose("cellName:unknown");
    expect((settings.updateToolSettings.mock.calls as unknown[][]).flat())
      .toEqual([{ showCelltypeName: false }, { showStatusSymbols: false }, { namespaceDisplay: "dot" }]);
  });

  it("copies the command for the chosen shell and says so", async () => {
    const { store, tecsgen, choose } = mount();
    store.markSaved("/project/main.cdl");
    choose("copyTecsgenCommand:cmd");
    await tick();
    expect(tecsgen.commandLine.mock.calls[0]).toContain("cmd");
    expect(document.querySelector("#status-message")!.textContent).toBe("tecsgen コマンドをコピーしました（コマンドプロンプト 用）");
  });

  it.each([["tecsgenSettings", "information-tecsgen-path"], ["cdlFileList", "cdl-list-root"]])(
    "opens the information dialog at %s", async (action, field) => {
      const { choose } = mount();
      choose(action);
      await tick(); await tick();
      expect(document.querySelector<HTMLDialogElement>("#information-dialog")!.open).toBe(true);
      expect(document.activeElement?.id).toBe(field);
    });

  it("opens the save targets and stops listening on dispose", () => {
    const { shell: mounted, unsubscribe, choose } = mount();
    choose("showSaveTargets");
    expect(document.querySelector("#save-plan-dialog p")!.textContent).toBe("主ファイルの保存先を指定してください");
    document.querySelector<HTMLButtonElement>("#save-plan-dialog button")!.click();
    expect(document.querySelector("#save-plan-dialog")).toBeNull();
    mounted.dispose();
    shell = undefined;
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("keeps the keys away from the diagram while a modal is open, wherever the focus is", () => {
    const { store } = mount();
    selectAll(store);
    const press = (key: string, ctrlKey: boolean) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true }));
    store.setView(store.view.withSearchQuery("A"));
    modalOpen = true;
    press("Delete", false); press("x", true); press("Escape", false);
    expect(store.getDocument().cellCount).toBe(2);
    expect(store.view.searchQuery).toBe("A");
    modalOpen = false;
    press("Delete", false);
    expect(store.getDocument().cellCount).toBe(0);
    modalOpen = true;
    press("z", true);
    expect(store.getDocument().cellCount).toBe(0);
  });

  it("runs a key once and never through the menu", () => {
    const { store, editText } = mount();
    selectAll(store);
    const undo = vi.spyOn(store, "undo");
    const event = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    expect(undo).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
    expect(editText).not.toHaveBeenCalled();
  });

  it("reports the state, whichever entry changed it", async () => {
    const { store, state, setState, choose } = mount();
    expect(state().disabled).toEqual(expect.arrayContaining(["undo", "redo", "deleteCells", "alignTop", "showDefinition"]));
    expect(state().checked).toEqual(expect.arrayContaining(["mode:select", "cellName:show", "namespace:show", "paper:A4:LANDSCAPE", "celltypeName"]));
    store.setView(store.view.withFilters(store.view.filters.withColorByRegion(true)));
    expect(state().checked).toContain("colorByRegion");
    choose("deleteCells");
    selectAll(store);
    expect(state().disabled).not.toContain("deleteCells");
    choose("deleteCells");
    expect(state().disabled).not.toContain("undo");
    const calls = setState.mock.calls.length;
    store.setView(store.view);
    expect(setState.mock.calls.length).toBe(calls);
  });

  it("switches the display, the mode and the paper", () => {
    const { store, settings, state, choose } = mount();
    choose("cellName:hide");
    expect(store.view.filters.cellNameDisplay).toBe("hide");
    expect(settings.updateToolSettings).toHaveBeenCalledWith({ cellNameDisplay: "hide" });
    expect(state().disabled).toContain("emphasizeCellName");
    choose("emphasizeCellName");
    expect(store.view.filters.emphasizeCellName).toBe(false);
    choose("mode:newCell");
    expect(state().checked).toContain("mode:newCell");
    choose("paper:A2:PORTRAIT");
    expect(store.getDocument().paper).toMatchObject({ size: "A2", orientation: "PORTRAIT" });
    choose("toggleGrid");
    expect(state().checked).toContain("toggleGrid");
  });

  it("sends the state again after a refused choice, because Electron has already flipped the mark", () => {
    const { setState, choose } = mount();
    modalOpen = true;
    const calls = setState.mock.calls.length;
    choose("toggleGrid");
    expect(setState.mock.calls.length).toBe(calls + 1);
    expect(setState.mock.lastCall![0].checked).not.toContain("toggleGrid");
  });

  it("hides and shows regions, and keeps descendants of a hidden region disabled", () => {
    const { store, state, choose } = mount(source + regions);
    const ids = state().regions.map((region) => region.id);
    const outer = ids.find((id) => id.endsWith("rA"))!, inner = ids.find((id) => id.endsWith("rB"))!;
    expect(inner).toContain("::");
    choose(`toggleRegion:${outer}`);
    expect(store.view.filters.hiddenRegions.has(outer as never)).toBe(true);
    expect(state().disabled).toContain(`toggleRegion:${inner}`);
    expect(state().checked).not.toContain(`toggleRegion:${inner}`);
    choose(`toggleRegion:${inner}`);
    expect(store.view.filters.hiddenRegions.size).toBe(1);
    choose("showAllRegions");
    expect(store.view.filters.hiddenRegions.size).toBe(0);
    expect(state().disabled).toContain("showAllRegions");
  });

  it("keeps undo available for the text while a text field has the focus", () => {
    const { state } = mount();
    expect(state().disabled).toContain("undo");
    document.querySelector<HTMLInputElement>("#search-input")!.focus();
    expect(state().disabled).not.toContain("undo");
    document.querySelector<HTMLInputElement>("#search-input")!.blur();
    expect(state().disabled).toContain("undo");
  });

  it("follows the navigator, and opens the celltype details of the selected cell", async () => {
    const { store, state, choose } = mount();
    const shown = state().checked.includes("toggleNavigator");
    choose("toggleNavigator");
    await tick();
    expect(state().checked.includes("toggleNavigator")).toBe(!shown);
    store.setSelection(SelectionState.ofCells([store.getDocument().cellValues()[0]!.id]));
    choose("celltypeDetails");
    expect(document.querySelector("dialog[open]")!.textContent).toContain("tMain");
  });

  it("handles every action name that the menu can send", () => {
    const sent: string[] = [];
    const collect = (items: readonly MenuItemConstructorOptions[]): void => items.forEach((item) => {
      if (Array.isArray(item.submenu)) collect(item.submenu);
      else item.click?.({} as never, { close() {} } as never, {} as never);
    });
    collect(buildMenuTemplate("win32", "app", { send: (_window, action) => sent.push(action), openLogs() {} },
      { namespaces: ["nX"], regions: [{ id: "rA", label: "rA" }] }));
    const code = readFileSync(resolve(__dirname, "../../src/renderer/app/shell.ts"), "utf8");
    expect(sent.length).toBeGreaterThan(60);
    expect(sent.map((action) => action.split(":")[0]!)
      .filter((name) => !(name in DISPLAY_TOGGLES) && !(name in DISPLAY_CHOICES) && !code.includes(`case "${name}":`))).toEqual([]);
  });
});

// 外部仕様5.4節
describe("save targets", () => {
  it("names the files that a save converts to UTF-8, and only those", () => {
    const { store, choose } = mount();
    store.markSaved("/project/main.cdl");
    store.noteEncodings([{ path: "/project/main.cdl", content: "", legacyEncoding: "Shift_JIS" }, { path: "/project/other.cdl", content: "", legacyEncoding: "EUC-JP" }]);
    const notice = () => document.querySelector("#status-encoding")!.textContent;
    const list = () => {
      choose("showSaveTargets");
      const dialog = document.querySelector<HTMLDialogElement>("#save-plan-dialog")!;
      const text = dialog.querySelector("p")!.textContent!;
      dialog.close();
      return text;
    };
    expect(notice()).toBe("");
    expect(list()).not.toContain("UTF-8");
    selectAll(store); choose("deleteCells");
    expect(notice()).toBe("UTF-8 に変換あり");
    expect(list().split("\n")).toContain("UTF-8 に変換して保存 → main.cdl（Shift_JIS）");
    store.noteEncodings([{ path: "/project/main.cdl", content: "" }]);
    choose("undo"); choose("redo");
    expect(notice()).toBe("");
    expect(list()).not.toContain("UTF-8");
  });
});

