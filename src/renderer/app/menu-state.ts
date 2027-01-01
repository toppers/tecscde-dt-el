// [[TECSCDE-DT-EL内部仕様 - 02C メニューバー設計]] 2C.6・2C.9.1: メニューの ✓・●・有効／無効。
// ストアの状態だけから求める。条件は、各操作の判定関数をそのまま使い、ここに書き写さない。

import type { MenuState, ToolSettingsUpdate } from "../../shared/ipc-types";
import { deletableCellIds } from "../commands";
import { canMoveActiveToTop } from "../commands/move-active-to-top";
import type { DisplayFilters } from "../view-state/display-filters";
import { canAlign } from "./align-actions";
import { canAutoPlace } from "./auto-place-actions";
import type { AppStore } from "./store";
import { collectRows } from "./region-filter-panel";

/** オン・オフの表示設定。`saved` があるものだけ、変えたときに settings.json へ保存する。 */
export const DISPLAY_TOGGLES: Readonly<Record<string, {
  isOn(filters: DisplayFilters): boolean;
  set(filters: DisplayFilters, on: boolean): DisplayFilters;
  saved?(on: boolean): ToolSettingsUpdate;
}>> = {
  colorByRegion: { isOn: (f) => f.colorByRegion, set: (f, on) => f.withColorByRegion(on) },
  signatureNames: { isOn: (f) => f.showSignatureNames, set: (f, on) => f.withShowSignatureNames(on) },
  emphasizeCellName: { isOn: (f) => f.emphasizeCellName, set: (f, on) => f.withEmphasizeCellName(on) },
  activeOnly: { isOn: (f) => f.activeOnly, set: (f, on) => f.withActiveOnly(on) },
  celltypeName: { isOn: (f) => f.showCelltypeName, set: (f, on) => f.withShowCelltypeName(on),
    saved: (on) => ({ showCelltypeName: on }) },
  statusSymbols: { isOn: (f) => f.showStatusSymbols, set: (f, on) => f.withShowStatusSymbols(on),
    saved: (on) => ({ showStatusSymbols: on }) },
};

/** 1つを選ぶ表示設定。操作の名前は `名前:値`。`set` は、知らない値には undefined を返す。 */
export const DISPLAY_CHOICES: Readonly<Record<string, {
  value(filters: DisplayFilters): string;
  set(filters: DisplayFilters, value: string): { filters: DisplayFilters; saved: ToolSettingsUpdate } | undefined;
}>> = {
  cellName: {
    value: (f) => f.cellNameDisplay,
    set: (f, value) => value === "show" || value === "shorten" || value === "hide"
      ? { filters: f.withCellNameDisplay(value), saved: { cellNameDisplay: value } } : undefined,
  },
  namespace: {
    value: (f) => f.namespaceDisplay,
    set: (f, value) => value === "show" || value === "dot"
      ? { filters: f.withNamespaceDisplay(value), saved: { namespaceDisplay: value } } : undefined,
  },
};

export interface MenuStateInput {
  readonly store: AppStore;
  readonly navigatorShown: boolean;
  readonly diagnosticsShown: boolean;
  /** 文字の入力欄にフォーカスがあるか。元に戻す・やり直しが文字に働くので、無効にしない。 */
  readonly editingText: boolean;
  readonly hasCelltype: boolean;
  readonly hasDefinition: boolean;
}

/** ストアの状態から決まる、今は実行できない操作。メニューとツールバーが共用する。 */
export function disabledActions(store: AppStore): string[] {
  const document = store.getDocument();
  const enabled: Readonly<Record<string, boolean>> = {
    undo: store.canUndo,
    redo: store.canRedo,
    deleteCells: deletableCellIds(document, store.selection.cellIds).length > 0,
    // 外部仕様7.3.2: 整列は複数選択で、実際に動くセルがあるときだけ有効。
    alignTop: canAlign(store, "top"),
    alignLeft: canAlign(store, "left"),
    // 第6C章6C.4節: activeかつ編集可能なセルが1つ以上あるときだけ有効。
    moveActiveToTop: canMoveActiveToTop(document),
    // 外部仕様7.3.x: 自動配置は、動かせる（編集できる）対象のセルがあるときだけ有効。
    autoPlace: canAutoPlace(store, "selection"),
    autoPlaceAll: canAutoPlace(store, "all"),
    generate: store.filePath !== null && !store.isGenerating,
    copyTecsgenCommand: store.filePath !== null,
    paper: !store.isEditingFileReadOnlySystemDefined(),
    emphasizeCellName: store.view.filters.cellNameDisplay !== "hide",
  };
  return Object.keys(enabled).filter((name) => !enabled[name]);
}

export function readMenuState(input: MenuStateInput): MenuState {
  const { store } = input;
  const document = store.getDocument();
  const { filters } = store.view;
  const disabled = disabledActions(store).filter((name) => !(input.editingText && (name === "undo" || name === "redo")));
  const checked: string[] = [];
  const enable = (name: string, isEnabled: boolean): void => { if (!isEnabled) disabled.push(name); };
  const check = (name: string, isChecked: boolean): void => { if (isChecked) checked.push(name); };

  enable("toggleDiagnostics", !store.getReport().isEmpty);
  enable("celltypeDetails", input.hasCelltype);
  enable("showDefinition", input.hasDefinition);

  for (const [name, toggle] of Object.entries(DISPLAY_TOGGLES)) check(name, toggle.isOn(filters));
  for (const [name, choice] of Object.entries(DISPLAY_CHOICES)) checked.push(`${name}:${choice.value(filters)}`);
  checked.push(`paper:${document.paper.size}:${document.paper.orientation}`, `mode:${store.getMode()}`);
  check("toggleConnectionFocus", store.isConnectionFocusEnabled());
  check("toggleRegionOutlineMode", store.view.regionOutlineMode);
  check("toggleGrid", store.view.gridVisible);
  check("toggleNavigator", input.navigatorShown);
  check("toggleDiagnostics", input.diagnosticsShown);

  const { hiddenRegions } = filters;
  const rows = collectRows(document.regions.root, hiddenRegions);
  for (const row of rows) {
    check(`toggleRegion:${row.id}`, !(row.ancestorHidden || hiddenRegions.has(row.id)));
    enable(`toggleRegion:${row.id}`, !row.ancestorHidden);
  }
  enable("showAllRegions", rows.some((row) => hiddenRegions.has(row.id)));

  return {
    disabled,
    checked,
    namespaces: [...document.namespaceFiles.keys()].sort((a, b) => a.localeCompare(b)),
    regions: rows.map((row) => ({ id: row.id, label: `${"　".repeat(row.depth)}${row.label}（${row.cellCount}）` })),
  };
}
