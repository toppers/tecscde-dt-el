// [[TECSCDE-DT-EL内部仕様 - 02C メニューバー設計]] 2C.6: メニューの ✓・●・有効／無効。
// ツールバーは常に画面の状態と一致するので、そこから読み取り、条件を二重に書かない。

import type { MenuState } from "../../shared/ipc-types";
import type { AppStore } from "./store";
import { collectRows } from "./region-filter-panel";

/** 操作の名前と、同じ働きのツールバーのチェックボックス。 */
export const MENU_CHECKBOXES: Readonly<Record<string, string>> = {
  colorByRegion: "#filter-color",
  signatureNames: "#filter-signature",
  emphasizeCellName: "#filter-emphasize",
  celltypeName: "#filter-celltype-name",
  statusSymbols: "#filter-status-symbols",
  activeOnly: "#filter-active-only",
};

/** 操作の名前（`名前:値`）と、同じ働きのツールバーの選択リスト。 */
export const MENU_SELECTS: Readonly<Record<string, string>> = {
  cellName: "#filter-cell-name",
  namespace: "#filter-namespace",
  paper: "#paper-select",
};

export interface MenuStateInput {
  readonly toolbar: HTMLElement;
  readonly store: AppStore;
  readonly navigatorShown: boolean;
  readonly diagnosticsShown: boolean;
  /** 文字の入力欄にフォーカスがあるか。元に戻す・やり直しが文字に働くので、無効にしない。 */
  readonly editingText: boolean;
  readonly hasCelltype: boolean;
  readonly hasDefinition: boolean;
}

export function readMenuState(input: MenuStateInput): MenuState {
  const { toolbar, store } = input;
  const disabled = new Set<string>();
  const checked: string[] = [];
  const mark = (name: string, isChecked: boolean, isDisabled = false): void => {
    if (isChecked) checked.push(name);
    if (isDisabled) disabled.add(name);
  };

  for (const button of Array.from(toolbar.querySelectorAll<HTMLButtonElement>("button[data-action]"))) {
    mark(button.dataset["action"]!, button.getAttribute("aria-pressed") === "true", button.disabled);
  }
  for (const [name, selector] of Object.entries(MENU_CHECKBOXES)) {
    const box = toolbar.querySelector<HTMLInputElement>(selector);
    mark(name, box?.checked === true, box?.disabled !== false);
  }
  for (const [name, selector] of Object.entries(MENU_SELECTS)) {
    const select = toolbar.querySelector<HTMLSelectElement>(selector);
    if (select) checked.push(`${name}:${select.value}`);
    if (select?.disabled !== false) disabled.add(name);
  }
  if (input.editingText) for (const name of ["undo", "redo"]) disabled.delete(name);

  mark(`mode:${store.getMode()}`, true);
  mark("toggleGrid", store.view.gridVisible);
  mark("toggleNavigator", input.navigatorShown);
  mark("toggleDiagnostics", input.diagnosticsShown, store.getReport().isEmpty);
  mark("celltypeDetails", false, !input.hasCelltype);
  mark("showDefinition", false, !input.hasDefinition);

  const document = store.getDocument();
  const { hiddenRegions } = store.view.filters;
  const rows = collectRows(document.regions.root, hiddenRegions);
  for (const row of rows) {
    mark(`toggleRegion:${row.id}`, !(row.ancestorHidden || hiddenRegions.has(row.id)), row.ancestorHidden);
  }
  mark("showAllRegions", false, !rows.some((row) => hiddenRegions.has(row.id)));

  return {
    disabled: [...disabled],
    checked,
    namespaces: [...document.namespaceFiles.keys()].sort((a, b) => a.localeCompare(b)),
    regions: rows.map((row) => ({ id: row.id, label: `${"　".repeat(row.depth)}${row.label}（${row.cellCount}）` })),
  };
}
