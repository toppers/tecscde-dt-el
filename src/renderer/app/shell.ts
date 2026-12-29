// [[TECSCDE-DT-EL内部仕様]] 第2章2.3節「G: UIシェル」— 最小 UI シェル。
//
// index.html が用意した DOM（ツールバー・スクロールコンテナ内の <svg>・ステータスバー）を
// 受け取り、モジュールE（`SvgRenderer`/`GestureController`）・F（`ViewState`）・
// D（`History` 経由の `AppStore.dispatch`）を配線する。ここが `SvgRenderer`/
// `GestureController`/`ViewState` を初めて実 DOM 上で動かす層である
// （[[TECSCDE-DT-EL実装]] 「次のステップ」）。
//
// スコープ: キャンバス・save/saveAs・ファイルブラウザ経由のopen・Undo/Redo・ズーム・グリッド・ステータスバー・
// キーボード・Copy/Cut/Paste、およびモジュールG次段のパレット／プロパティパネル／
// 検索ボックス／ナビゲータパネル／診断パネル（2026-09-11・09-12、各パネルは専用クラスへ委譲する）。

import { GestureController } from "../render/gesture-controller";
import { SelectionState } from "../render/view";
import { SvgRenderer } from "../render/svg-renderer";
import type { Point } from "../model/geometry";
import { PaperSpec, type PaperOrientation, type PaperSize } from "../model/paper";
import { ChangePaperCommand, DeleteCommand, deletableCellIds } from "../commands";
import type { TecscdeDocument } from "../model/document";
import { snapZoom } from "../view-state/view-state";
import type { FileGateway } from "../gateways/file-gateway";
import type { ClipboardGateway } from "../gateways/clipboard-gateway";
import type { TecsgenGateway } from "../gateways/tecsgen-gateway";
import type { WindowGateway } from "../gateways/window-gateway";
import type { MenuGateway } from "../gateways/menu-gateway";
import { MENU_CHECKBOXES, MENU_SELECTS, readMenuState } from "./menu-state";
import { AppGestureHost } from "./gesture-host";
import { addAsReference, baseName, getSavePlan, loadOptionsFile, newDocument, openFromPath, removeReference, save, saveAs } from "./file-actions";
import { confirmReferenceRemoval, FileBrowserView } from "./file-browser-panel";
import { pasteFromClipboard } from "./clipboard-actions";
import { actionFailureDiagnostic } from "./action-failure";
import { createLogAppender } from "./log-warning";
import { generate, tecsgenCommandLine } from "./tecsgen-actions";
import { panCenterFromScroll, scrollForPanCenter } from "./pan-scroll";
import { PaletteView } from "./palette";
import { APP_COMMIT, APP_VERSION } from "../app-info";
import { CDE_FORMAT_VERSION } from "../model/tool-info-types";
import type { RuntimeVersions } from "../../shared/ipc-types.js";
import { AboutDialogView } from "./about-dialog";
import { alignSelection, canAlign } from "./align-actions";
import { autoPlace, canAutoPlace } from "./auto-place-actions";
import { regionStatusText } from "./status-region";
import { RegionFilterPanel } from "./region-filter-panel";
import { RegionLegendView } from "./region-legend";
import { NamespaceLegendView } from "./namespace-legend";
import { NamespaceDetailsView } from "./namespace-details-view";
import { PropertyPanelView } from "./property-panel";
import { SearchBoxView } from "./search-box";
import { searchDocument } from "../view-state/search";
import { SvgExporter, type SvgExportRange } from "../export/svg-exporter";
import { PngExporter, PngExportTooLargeError, type PngScale } from "../export/png-exporter";
import type { ExportFormat, MenuState, PdfPage, TextEditCommand } from "../../shared/ipc-types";
import type { CellId, JoinId, RegionId } from "../model/ids";
import type { Cell } from "../model/cell";
import { definitionLocation, type DefinitionSource } from "./definition-source";
import { NavigatorView } from "./navigator-panel";
import { DiagnosticsPanelView } from "./diagnostics-panel";
import { DiagnosticNavigator } from "./diagnostic-navigator";
import type { AppStore, InputMode } from "./store";
import { InformationDialog } from "./information-dialog";
import type { SettingsGateway } from "../gateways/settings-gateway";
import { LogGateway } from "../gateways/log-gateway";
import { checkTecsgenVersion } from "./tecsgen-version";
import { ModelessDialog } from "./modeless-dialog";
import { documentStatusText, documentTitle, inputModeLabel } from "./status-text";
import { DefinitionFileView } from "./definition-file-view";
import { CelltypeDetailsView } from "./celltype-details-view";
import { resolveHighlightedJoinIds } from "../render/connection-focus";
import { canMoveActiveToTop, prepareMoveActiveToTop, MoveActiveCellsToTopCommand } from "../commands/move-active-to-top";
import { activeTopFailed, activeTopOverflow } from "../cdl/messages";

/** 案内・拒否理由をステータスバーに残す時間（ms）。 */
const STATUS_MESSAGE_MS = 5000;
const TEXT_INPUT_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const TEXT_EDITS: ReadonlySet<string> = new Set<TextEditCommand>(["undo", "redo", "cut", "copy", "paste", "selectAll"]);

/** 文字を編集する欄か。チェックボックス・スライダー・選択リストは含めない（第2C章2C.3）。 */
function isTextField(element: Element | null): boolean {
  return element?.tagName === "TEXTAREA" ||
    (element?.tagName === "INPUT" && ["text", "search", "number"].includes((element as HTMLInputElement).type));
}

/** Ctrl（macOSではCommand）と一緒に押すキーの操作。 */
function shortcutAction(key: string, shift: boolean): string | undefined {
  switch (key.toLowerCase()) {
    case "z": return shift ? "redo" : "undo";
    case "y": return "redo";
    case "s": return "save";
    case "c": return "copy";
    case "x": return "cut";
    case "v": return "paste";
    case "a": return "selectAll";
    case "=": case "+": return "zoomIn";
    case "-": case "_": return "zoomOut";
    case "0": return "zoomReset";
    default: return undefined;
  }
}

export interface AppShellOptions {
  /** 要素の探索起点（Electron では document、テストでは差し込んだ DOM）。 */
  readonly root: ParentNode;
  readonly store: AppStore;
  readonly gateway: FileGateway;
  /** 第4章4.1節: Copy/Cut/PasteのOSクリップボード連携。 */
  readonly clipboard: ClipboardGateway;
  /** 第9章9.5節: tecsgenの「実行(Generate)」操作。 */
  readonly tecsgen: TecsgenGateway;
  readonly settings?: SettingsGateway;
  /** 第7章7.9節: 未保存かどうかをmain（CloseGuard）へ知らせる。省略時は通知しない（テスト用）。 */
  readonly windowGateway?: Pick<WindowGateway, "setDirty">;
  /** 第2C章: メニューバーからの操作。省略時はメニューなし（テスト用）。 */
  readonly menu?: Pick<MenuGateway, "onAction" | "editText" | "setState">;
  /** 外部仕様3.8: バージョン情報ダイアログに出す実行環境の版。省略時は「不明」と表示する（テスト用）。 */
  readonly runtimeVersions?: RuntimeVersions;
  /** window 相当（キーボード・スクロールの結線先）。既定は globalThis の window。 */
  readonly win?: Window;
}

function requireEl<T extends Element>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`AppShell: 要素が見つかりません: ${selector}`);
  return el;
}

export class AppShell {
  private readonly store: AppStore;
  private readonly gateway: FileGateway;
  private readonly clipboard: ClipboardGateway;
  private readonly tecsgen: TecsgenGateway;
  private readonly settings?: SettingsGateway;
  private readonly windowGateway: Pick<WindowGateway, "setDirty"> | undefined;
  private readonly menu: AppShellOptions["menu"];
  private sentMenuState = "";
  private readonly win: Window;

  private readonly svg: SVGSVGElement;
  private readonly scrollEl: HTMLElement;
  private readonly toolbar: HTMLElement;
  private readonly zoomSlider: HTMLInputElement;
  private readonly paperSelect: HTMLSelectElement;
  /** 6C.1: toolbar display settings (color, signature labels and name emphasis). */
  private readonly filterColor: HTMLInputElement;
  private readonly filterSignature: HTMLInputElement;
  private readonly filterEmphasize: HTMLInputElement;
  private readonly filterActiveOnly: HTMLInputElement | null;
  private readonly filterCelltypeName: HTMLInputElement | null;
  private readonly filterCellName: HTMLSelectElement | null;
  private readonly filterStatusSymbols: HTMLInputElement | null;
  private readonly filterNamespace: HTMLSelectElement | null;
  private readonly statusLegend: HTMLElement | null;
  private readonly statusPos: HTMLElement;
  private readonly statusZoom: HTMLElement;
  private readonly statusFile: HTMLElement;
  private readonly statusRegion: HTMLElement;
  private readonly statusSelection: HTMLElement;
  private readonly saveTargets: HTMLDetailsElement;
  private readonly saveTargetList: HTMLElement;
  private readonly statusMessage: HTMLElement;
  private readonly statusMode: HTMLElement;
  private statusMessageTimer: number | undefined;
  private readonly exportDialog: HTMLElement;
  private readonly exportFormat: HTMLSelectElement;
  private readonly exportRange: HTMLSelectElement;
  private readonly pngScaleField: HTMLElement;
  private readonly pngScale: HTMLSelectElement;
  private readonly exportConfirm: HTMLButtonElement;

  private readonly renderer: SvgRenderer;
  /** ドラッグ FSM。DOM 結線は `attach` 済み。テストはこの公開メソッドを直接叩ける。 */
  readonly gesture: GestureController;

  /** モジュールG次段（外部仕様3.3〜3.5節）。各パネルは自身のDOM配線・描画を持つ。 */
  private readonly palette: PaletteView;
  private readonly celltypeDetails: CelltypeDetailsView;
  private readonly aboutDialog: AboutDialogView;
  private readonly regionFilter: RegionFilterPanel;
  private readonly regionLegend: RegionLegendView;
  private readonly namespaceLegend: NamespaceLegendView | undefined;
  private readonly namespaceDetails: NamespaceDetailsView;
  private readonly propertyPanel: PropertyPanelView;
  private readonly searchBox: SearchBoxView;
  private readonly navigator: NavigatorView;
  private readonly diagnosticsPanel: DiagnosticsPanelView;
  private readonly fileBrowser: FileBrowserView;
  private readonly information: InformationDialog | undefined;
  private readonly fileDialog: ModelessDialog;
  private readonly celltypesDialog: ModelessDialog;
  private readonly definitionView: DefinitionFileView;

  private readonly disposers: Array<() => void> = [];

  /** render() が発火させたスクロール書き込みを scroll ハンドラが無視するためのフラグ。 */
  private applyingScroll = false;
  /** scroll ハンドラ由来の setView で、続く render() のスクロール同期を1回だけ抑止する。 */
  private suppressScrollSync = false;
  private spaceHeld = false;
  private panDragLast: Point | undefined;
  private copyCommandGeneration = 0;
  private exportBusy = false;

  constructor(opts: AppShellOptions) {
    this.store = opts.store;
    this.gateway = opts.gateway;
    this.clipboard = opts.clipboard;
    this.tecsgen = opts.tecsgen;
    this.settings = opts.settings;
    this.information = opts.settings ? new InformationDialog({
      document: (opts.root as Document).ownerDocument ?? opts.root as Document,
      settings: opts.settings, tecsgen: opts.tecsgen, clipboard: opts.clipboard,
      cdlFiles: { settings: opts.settings, file: opts.gateway },
      getTecsgenStatus: () => this.store.getTecsgenStatus(),
      // 版の行も、単一のappender（書込失敗の警告を診断一覧へ出す）を通す（三者相違一覧9-1）。
      onSaved: (settings) => checkTecsgenVersion(this.store, this.tecsgen, { append: createLogAppender(new LogGateway(), this.store) },
        () => this.openDiagnostics(), settings.effectiveCommand, settings.revision),
    }) : undefined;
    this.windowGateway = opts.windowGateway;
    this.menu = opts.menu;
    this.win = opts.win ?? (globalThis as unknown as { window: Window }).window;

    const { root } = opts;
    this.svg = requireEl<SVGSVGElement>(root, "#canvas");
    this.scrollEl = requireEl<HTMLElement>(root, "#canvas-scroll");
    this.toolbar = requireEl<HTMLElement>(root, "#toolbar");
    this.zoomSlider = requireEl<HTMLInputElement>(root, "#zoom-slider");
    this.paperSelect = requireEl<HTMLSelectElement>(root, "#paper-select");
    this.filterColor = requireEl<HTMLInputElement>(root, "#filter-color");
    this.filterSignature = requireEl<HTMLInputElement>(root, "#filter-signature");
    this.filterEmphasize = requireEl<HTMLInputElement>(root, "#filter-emphasize");
    this.filterActiveOnly = root.querySelector<HTMLInputElement>("#filter-active-only");
    this.filterCelltypeName = root.querySelector<HTMLInputElement>("#filter-celltype-name");
    this.filterCellName = root.querySelector<HTMLSelectElement>("#filter-cell-name");
    this.filterStatusSymbols = root.querySelector<HTMLInputElement>("#filter-status-symbols");
    this.filterNamespace = root.querySelector<HTMLSelectElement>("#filter-namespace");
    this.statusLegend = root.querySelector<HTMLElement>("#status-legend");
    this.statusPos = requireEl<HTMLElement>(root, "#status-pos");
    this.statusZoom = requireEl<HTMLElement>(root, "#status-zoom");
    this.statusFile = requireEl<HTMLElement>(root, "#status-file");
    this.statusRegion = requireEl<HTMLElement>(root, "#status-region");
    this.statusSelection = requireEl<HTMLElement>(root, "#status-selection");
    this.saveTargets = requireEl<HTMLDetailsElement>(root, "#save-targets");
    this.saveTargetList = requireEl<HTMLElement>(root, "#save-target-list");
    this.statusMessage = requireEl<HTMLElement>(root, "#status-message");
    this.statusMode = requireEl<HTMLElement>(root, "#status-mode");
    this.exportDialog = requireEl<HTMLElement>(root, "#export-dialog");
    this.exportFormat = requireEl<HTMLSelectElement>(root, "#export-format");
    this.exportRange = requireEl<HTMLSelectElement>(root, "#export-range");
    this.pngScaleField = requireEl<HTMLElement>(root, "#png-scale-field");
    this.pngScale = requireEl<HTMLSelectElement>(root, "#png-scale");
    this.exportConfirm = requireEl<HTMLButtonElement>(root, "#export-confirm");

    this.renderer = new SvgRenderer(this.svg);
    const host = new AppGestureHost(
      this.store,
      () => this.render(),
      (p) => this.updateStatusPos(p),
      (msg) => this.showMessage(msg),
    );
    this.gesture = new GestureController(this.renderer, host);

    const docForViews = this.svg.ownerDocument;
    this.definitionView = new DefinitionFileView({ document: docForViews, readFile: (path) => this.gateway.readDefinitionFile(path) });
    this.aboutDialog = new AboutDialogView(
      requireEl<HTMLDialogElement>(root, "#about-dialog"),
      () => ({
        appVersion: APP_VERSION,
        commit: APP_COMMIT,
        formatVersion: CDE_FORMAT_VERSION,
        ...(this.store.getTecsgenInfo() ? { tecsgen: this.store.getTecsgenInfo()! } : {}),
        ...(opts.runtimeVersions ? { runtime: opts.runtimeVersions } : {}),
      }),
      (text) => this.clipboard.writeText(text),
      (err) => this.reportActionError("about", err),
    );
    this.celltypeDetails = new CelltypeDetailsView({ document: docForViews, store: this.store,
      onShowDefinition: (source) => void this.definitionView.open(source, "セルタイプ定義ファイルウィンドウ") });
    this.palette = new PaletteView(requireEl<HTMLElement>(root, "#palette"), this.store, (name) => this.celltypeDetails.open(name));
    this.regionFilter = new RegionFilterPanel(requireEl<HTMLElement>(root, "#region-filter"), this.store);
    this.regionLegend = new RegionLegendView(requireEl<HTMLElement>(root, "#region-legend"), this.store);
    this.namespaceDetails = new NamespaceDetailsView({
      document: docForViews,
      store: this.store,
      onShowFile: (source) => void this.definitionView.open(source, "ファイル"),
    });
    const namespaceLegendEl = root.querySelector<HTMLElement>("#namespace-legend");
    this.namespaceLegend = namespaceLegendEl
      ? new NamespaceLegendView(namespaceLegendEl, this.store, (ns) => this.namespaceDetails.open(ns))
      : undefined;
    this.propertyPanel = new PropertyPanelView(requireEl<HTMLElement>(root, "#property-panel"), this.store,
      { onShowDefinition: (source) => void this.definitionView.open(source, "セル定義ファイルウィンドウ") },
      (msg) => this.showMessage(msg),
    );
    this.searchBox = new SearchBoxView(requireEl<HTMLElement>(root, "#search-box"), this.store);
    this.navigator = new NavigatorView(requireEl<HTMLElement>(root, "#navigator"), this.store, this.scrollEl);
    this.diagnosticsPanel = new DiagnosticsPanelView(
      requireEl<HTMLButtonElement>(root, "#status-diag"),
      requireEl<HTMLElement>(root, "#diagnostics-panel"),
      this.store,
      new DiagnosticNavigator(this.store, this.definitionView),
    );
    this.fileBrowser = new FileBrowserView(
      requireEl<HTMLElement>(root, "#file-browser"),
      this.store,
      this.gateway,
      (path) =>
        void openFromPath(this.store, this.gateway, this.tecsgen, path, { settingsGateway: this.settings }).catch((err: unknown) =>
          this.reportActionError("openFolder", err),
        ),
      (path) =>
        void addAsReference(this.store, this.gateway, this.tecsgen, path).catch((err: unknown) =>
          this.reportActionError("addAsReference", err),
        ),
      (path) =>
        void loadOptionsFile(this.store, this.gateway, this.tecsgen, path, { settingsGateway: this.settings }).catch((err: unknown) =>
          this.reportActionError("loadOptionsFile", err),
        ),
      (path) => void removeReference(this.store, this.gateway, this.tecsgen, path,
        (source) => confirmReferenceRemoval(docForViews, source))
        .catch((err: unknown) => this.reportActionError("参照 CDL の読み込み解除", err)),
    );
    const doc = this.svg.ownerDocument;
    const fileRoot = requireEl<HTMLElement>(root, "#file-browser");
    const paletteRoot = requireEl<HTMLElement>(root, "#palette");
    fileRoot.hidden = false;
    paletteRoot.hidden = false;
    const fileContent = doc.createElement("div");
    const chooseFolder = doc.createElement("button");
    chooseFolder.type = "button";
    chooseFolder.dataset["action"] = "chooseFolder";
    chooseFolder.textContent = "フォルダを開く";
    const onChooseFolder = (): void => {
      void this.fileBrowser.chooseRoot().catch((error: unknown) => this.reportActionError("chooseFolder", error));
    };
    chooseFolder.addEventListener("click", onChooseFolder);
    this.disposers.push(() => chooseFolder.removeEventListener("click", onChooseFolder));
    fileContent.append(chooseFolder, fileRoot);
    this.fileDialog = new ModelessDialog({ document: doc, title: "ファイル", id: "file-browser-dialog",
      content: fileContent, initialPosition: { x: 16, y: 110 } });
    this.celltypesDialog = new ModelessDialog({ document: doc, title: "セルタイプ一覧", id: "celltypes-dialog",
      content: paletteRoot, initialPosition: { x: 280, y: 110 } });
  }

  /** 配線を張り、初回描画する。返り値でなく `dispose()` で解除する。 */
  start(): void {
    this.disposers.push(this.store.subscribe(() => this.render()));
    this.disposers.push(this.gesture.attach(this.svg));
    this.bindToolbar();
    const refreshSaveTargets = (): void => this.refreshSaveTargets();
    this.saveTargets.addEventListener("toggle", refreshSaveTargets);
    this.disposers.push(() => this.saveTargets.removeEventListener("toggle", refreshSaveTargets));
    this.bindExportDialog();
    this.bindZoomSlider();
    this.bindPaperSelect();
    this.bindDisplayControls();
    this.disposers.push(() => this.regionFilter.dispose());
    this.disposers.push(() => this.palette.dispose());
    this.disposers.push(() => this.celltypeDetails.dispose());
    this.bindKeyboard();
    this.bindMenu();
    this.bindSpacePan();
    this.bindWheel();
    this.bindScroll();
    this.bindCanvasResize();
    this.bindDirtyReport();
    // 三者相違一覧2-7（監査#41）+ V0.3.1 段2: 保存済みの既定用紙・表示切替4種があれば起動時に復元する。
    void this.settings?.getToolSettings().then((s) => {
      if (s.defaultPaperSize) {
        this.store.setDefaultPaper(PaperSpec.create(s.defaultPaperSize, s.defaultPaperOrientation ?? "LANDSCAPE"));
      }
      let nextFilters = this.store.view.filters;
      if (s.showCelltypeName !== undefined) nextFilters = nextFilters.withShowCelltypeName(s.showCelltypeName);
      if (s.cellNameDisplay !== undefined) nextFilters = nextFilters.withCellNameDisplay(s.cellNameDisplay);
      if (s.showStatusSymbols !== undefined) nextFilters = nextFilters.withShowStatusSymbols(s.showStatusSymbols);
      if (s.namespaceDisplay !== undefined) nextFilters = nextFilters.withNamespaceDisplay(s.namespaceDisplay);
      if (!nextFilters.equals(this.store.view.filters)) {
        this.store.setView(this.store.view.withFilters(nextFilters));
      }
    }).catch(() => undefined);
    // 7.6.6節: 記憶済みのルートフォルダがあれば起動時に一度だけ自動復元する。
    this.gateway.onRestoreFileBrowserRoot((path) =>
      void this.fileBrowser.restoreRoot(path).catch((err: unknown) => this.reportActionError("restoreFileBrowserRoot", err)),
    );
    this.render();
  }

  /** 診断パネルを開く（起動時のtecsgenの版の警告など、利用者の操作によらない診断を見せるため）。 */
  openDiagnostics(): void {
    this.diagnosticsPanel.open();
  }

  dispose(): void {
    this.definitionView.dispose();
    this.namespaceDetails.dispose();
    this.celltypeDetails.dispose();
    this.copyCommandGeneration++;
    this.information?.dispose();
    this.palette.dispose();
    this.fileBrowser.dispose();
    this.fileDialog.dispose();
    this.celltypesDialog.dispose();
    for (const d of this.disposers.splice(0)) d();
  }

  // --- 描画ループ ---

  render(): void {
    this.celltypeDetails.render();
    this.information?.refreshStatus();
    const doc = this.store.getDocument();
    const view = this.store.view;
    const focusedJoinIds =
      this.store.isConnectionFocusEnabled() && this.store.selection.ports.length > 0
        ? resolveHighlightedJoinIds(doc, this.store.selection.ports)
        : undefined;
    const canvasView = view.toCanvasView(doc.regions, focusedJoinIds);
    const hits = searchDocument(doc, view.searchQuery, canvasView.hiddenRegionIds);
    const cellIds = new Set<CellId>();
    const joinIds = new Set<JoinId>();
    for (const hit of hits) {
      if (hit.kind === "cell") cellIds.add(hit.cellId);
      else joinIds.add(hit.joinId);
    }
    this.renderer.render(doc, canvasView, this.store.selection, {
      joinPreview: this.gesture.currentJoinPreview(),
      searchHighlights: { cellIds, joinIds },
      ...this.store.getCellStateInputs(),
    });
    this.syncScrollFromPan(doc);
    this.refreshToolbarState();
    this.refreshStatus();
    this.palette.render();
    this.regionFilter.render();
    this.regionLegend.render();
    this.namespaceLegend?.render();
    this.namespaceDetails.render();
    this.propertyPanel.render();
    this.searchBox.render(hits);
    this.navigator.render();
    this.diagnosticsPanel.render();
    this.fileBrowser.render();
    this.syncMenu();
  }

  private syncScrollFromPan(doc: TecscdeDocument): void {
    if (this.suppressScrollSync) {
      this.suppressScrollSync = false;
      return;
    }
    const k = this.store.view.pxPerMm;
    if (!Number.isFinite(k) || k <= 0) return;
    const { width, height } = doc.paper.contentSize();
    const viewport = { width: this.scrollEl.clientWidth, height: this.scrollEl.clientHeight };
    const content = { width: width * k, height: height * k };
    const { left, top } = scrollForPanCenter(k, this.store.view.panCenter, viewport, content);
    this.applyingScroll = true;
    this.scrollEl.scrollLeft = left;
    this.scrollEl.scrollTop = top;
    this.applyingScroll = false;
  }

  // --- ツールバー ---

  private bindToolbar(): void {
    const selector = this.toolbar.querySelector<HTMLSelectElement>("#tecsgen-copy-shell");
    const onCopyShellChange = (): void => {
      this.copyCommandGeneration++;
      const result = this.toolbar.querySelector<HTMLElement>("#tecsgen-copy-result");
      if (result) result.textContent = "";
    };
    selector?.addEventListener("change", onCopyShellChange);
    this.disposers.push(() => selector?.removeEventListener("change", onCopyShellChange));
    const onClick = (e: Event): void => {
      const target = e.target as HTMLElement | null;
      // 三者相違一覧2-8: ツールバーの「選択」「セル新規作成」ボタンからもモードを切り替えられるようにする。
      const modeAttr = target?.closest<HTMLElement>("#toolbar-mode [data-mode]")?.dataset["mode"];
      if (modeAttr === "select" || modeAttr === "newCell") {
        this.store.setMode(modeAttr as InputMode);
        return;
      }
      const action = target?.closest<HTMLElement>("[data-action]")?.dataset["action"];
      if (!action) return;
      this.runAction(action);
    };
    this.toolbar.addEventListener("click", onClick);
    this.disposers.push(() => this.toolbar.removeEventListener("click", onClick));
  }

  private bindMenu(): void {
    if (!this.menu) return;
    const doc = this.svg.ownerDocument;
    const sync = (): void => this.syncMenu();
    const unsubscribe = this.menu.onAction((action) => {
      this.runMenuAction(action);
      // 選んだ時点で Electron が ✓ を切り替えるので、断ったときのために必ず送り直す。
      this.sentMenuState = "";
      this.syncMenu();
    });
    // 次の2つは store の変更通知を伴わずに変わる: 入力欄のフォーカスと、パネルの開閉。
    doc.addEventListener("focusin", sync);
    doc.addEventListener("focusout", sync);
    const observer = new MutationObserver(sync);
    for (const id of ["navigator", "diagnostics-panel"]) {
      const panel = doc.getElementById(id);
      if (panel) observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
    }
    this.disposers.push(unsubscribe, () => observer.disconnect(), () => {
      doc.removeEventListener("focusin", sync);
      doc.removeEventListener("focusout", sync);
    });
  }

  private menuState(): MenuState {
    const doc = this.svg.ownerDocument;
    return readMenuState({
      toolbar: this.toolbar, store: this.store,
      navigatorShown: doc.getElementById("navigator")?.hidden === false,
      diagnosticsShown: doc.getElementById("diagnostics-panel")?.hidden === false,
      editingText: isTextField(doc.activeElement),
      hasCelltype: this.menuCelltype() !== undefined,
      hasDefinition: this.menuDefinition() !== undefined,
    });
  }

  private syncMenu(): void {
    if (!this.menu) return;
    const state = this.menuState();
    const serialized = JSON.stringify(state);
    if (serialized === this.sentMenuState) return;
    this.sentMenuState = serialized;
    this.menu.setState(state);
  }

  private selectedCell(): Cell | undefined {
    const ids = [...this.store.selection.cellIds];
    return ids.length === 1 ? this.store.getDocument().getCell(ids[0]!) : undefined;
  }

  /** 「セルタイプの詳細…」の対象: 1つだけ選んだセルの型。なければ、セルタイプ一覧で選んでいる型。 */
  private menuCelltype(): string | undefined {
    const name = this.selectedCell()?.celltypeName ?? this.store.getActiveCelltypeName();
    return name && this.store.getDocument().getCelltype(name) ? name : undefined;
  }

  /** 「定義ファイルを表示…」の対象: 1つだけ選んだセルの定義元（プロパティ欄の「参照」と同じ）。 */
  private menuDefinition(): DefinitionSource | undefined {
    const cell = this.selectedCell();
    return cell ? definitionLocation(cell.locale, this.store.getGeneratedTypeSources()).source : undefined;
  }

  /** メニューからの入口。実行してよいかを、第2C章2C.3の順で判断する。 */
  private runMenuAction(action: string): void {
    const doc = this.svg.ownerDocument;
    const name = action.split(":")[0]!;
    if (TEXT_EDITS.has(name) && isTextField(doc.activeElement)) {
      this.menu?.editText(name as TextEditCommand);
      return;
    }
    if (!this.exportDialog.hidden || doc.querySelector("dialog:modal")) return;
    const { disabled } = this.menuState();
    if (disabled.includes(name) || disabled.includes(action)) return;
    this.runAction(action);
  }

  /** ツールバー・キーボード・メニュー共通のコマンド入口。`名前:値` の形で値を渡せる。 */
  runAction(actionWithValue: string): void {
    const colon = actionWithValue.indexOf(":");
    const action = colon < 0 ? actionWithValue : actionWithValue.slice(0, colon);
    const value = colon < 0 ? undefined : actionWithValue.slice(colon + 1);
    if ((this.information?.isOpen && action !== "information") || this.celltypeDetails.isOpen) return;
    switch (action) {
      case "openFileBrowser":
        this.fileDialog.open();
        break;
      case "openCelltypes":
        this.celltypesDialog.open();
        break;
      case "information":
        void this.information?.open().catch((error) => this.reportActionError(action, error));
        break;
      case "openFolder":
        void this.fileBrowser.chooseRoot().catch((err: unknown) => this.reportActionError(action, err));
        break;
      case "save":
        void save(this.store, this.gateway).catch((err: unknown) => this.reportActionError(action, err));
        break;
      case "saveAs":
        void saveAs(this.store, this.gateway).catch((err: unknown) => this.reportActionError(action, err));
        break;
      case "exportDiagram":
        if (this.exportBusy) break;
        this.exportDialog.hidden = false;
        this.exportFormat.value = "svg";
        this.exportRange.value = "paper";
        this.pngScale.value = "2";
        this.pngScaleField.hidden = true;
        this.exportFormat.focus();
        break;
      case "clear":
        void newDocument(this.store, this.gateway).catch((err: unknown) => this.reportActionError(action, err));
        break;
      case "deleteCells": {
        if (this.gesture.stateKind !== "idle") break;
        const ids = deletableCellIds(this.store.getDocument(), this.store.selection.cellIds);
        if (ids.length === 0) break;
        this.store.dispatch(new DeleteCommand(ids));
        this.store.setSelection(SelectionState.empty());
        break;
      }
      case "setDefaultPaper": {
        const paper = this.store.getDocument().paper;
        this.store.setDefaultPaper(paper);
        const label = `${paper.size} ${paper.orientation === "LANDSCAPE" ? "横" : "縦"}`;
        if (this.settings) {
          void this.settings.updateToolSettings({
            defaultPaperSize: paper.size,
            defaultPaperOrientation: paper.orientation,
          }).then((res) => {
            if (res.ok) this.showMessage(`新規作成時の既定用紙を ${label} に設定しました`);
            else this.reportActionError(action, new Error(res.error));
          }).catch((err: unknown) => this.reportActionError(action, err));
        } else {
          this.showMessage(`新規作成時の既定用紙を ${label} に設定しました`);
        }
        break;
      }
      case "alignTop":
        alignSelection(this.store, "top");
        break;
      case "alignLeft":
        alignSelection(this.store, "left");
        break;
      case "moveActiveToTop": {
        const doc = this.store.getDocument();
        const plan = prepareMoveActiveToTop(doc);
        // 実際に位置が変わるセルの数（三者相違一覧6-13）。何も動かないときは、履歴もdirtyも変えない。
        const movedIds: string[] = [];
        for (const [id, pos] of plan.moves) {
          const cell = doc.getCell(id);
          if (cell && (cell.x !== pos.x || cell.y !== pos.y)) movedIds.push(id);
        }
        if (!plan.success) {
          this.store.setTransientActionDiagnostics([activeTopFailed()]);
        } else {
          const moved = movedIds.length;
          if (moved === 0) {
            // 置き場所は「他のセルに重ならない、いちばん上の空き位置」。上の行が他のセルで埋まっていると、すでにその位置に
            // あっても、最上段には無い。実機の調査で、この場合に「すでに最上段」と案内して紛らわしかった（2026-11-18）。
            this.showMessage(plan.spilledCellIds.length === 0
              ? "アクティブなセルは、すでに最上段にあります"
              : `アクティブなセルは、他のセルを避けて置ける最も上の位置に、すでに並んでいます（最上段 ${plan.topRowCellIds.length} 個、次の行以降 ${plan.spilledCellIds.length} 個）`);
            break;
          }
          this.store.dispatch(new MoveActiveCellsToTopCommand(plan));
          if (plan.spilledCellIds.length > 0) {
            this.store.setCommandDiagnostics(this.store.history.nodeId, [activeTopOverflow(plan.spilledCellIds.length)]);
          }
          // 一過性の操作結果は、時間で消える案内欄へ出す（所属リージョン欄は固定情報。三者相違一覧2-11）。
          this.showMessage(`アクティブなセル ${moved} 個を最上段へ移動しました`);
        }
        break;
      }
      case "toggleConnectionFocus":
        this.store.toggleConnectionFocus();
        break;
      case "toggleRegionOutlineMode":
        this.store.setView(this.store.view.toggleRegionOutlineMode());
        break;
      case "autoPlace":
        autoPlace(this.store, "selection");
        break;
      case "autoPlaceAll":
        autoPlace(this.store, "all");
        break;
      case "copy":
        this.store.copySelection(this.clipboard);
        break;
      case "cut":
        this.store.cutSelection(this.clipboard);
        break;
      case "paste":
        void pasteFromClipboard(this.store, this.clipboard);
        break;
      case "selectAll": {
        const doc = this.store.getDocument();
        if (doc.cellCount > 0) this.store.setSelection(SelectionState.ofCells(doc.cellValues().map((c) => c.id)));
        break;
      }
      case "mode":
        if (value === "select" || value === "newCell") this.store.setMode(value);
        break;
      case "celltypeDetails": {
        const name = this.menuCelltype();
        if (name) this.celltypeDetails.open(name);
        break;
      }
      case "showDefinition": {
        const source = this.menuDefinition();
        if (source) void this.definitionView.open(source, "セル定義ファイルウィンドウ");
        break;
      }
      case "namespaceDetails":
        if (value) this.namespaceDetails.open(value);
        break;
      case "toggleDiagnostics":
        this.diagnosticsPanel.toggle();
        break;
      case "toggleRegion": {
        const id = value as RegionId, filters = this.store.view.filters;
        this.store.setView(this.store.view.withFilters(filters.withRegionHidden(id, !filters.hiddenRegions.has(id))));
        break;
      }
      case "showAllRegions":
        this.store.setView(this.store.view.withFilters(this.store.view.filters.withAllRegionsShown()));
        break;
      case "showSaveTargets":
        this.saveTargets.open = true;
        this.saveTargets.querySelector("summary")?.focus();
        break;
      case "focusSearch":
        this.searchBox.focus();
        break;
      case "undo":
        this.store.undo();
        break;
      case "redo":
        this.store.redo();
        break;
      case "zoomIn":
        this.stepZoom(1);
        break;
      case "zoomOut":
        this.stepZoom(-1);
        break;
      case "zoomTo":
        this.zoomTo(Number(value) / 100);
        break;
      case "zoomReset":
        this.store.setView(this.store.view.resetZoom());
        break;
      case "toggleGrid":
        this.store.setView(this.store.view.toggleGrid());
        break;
      case "toggleNavigator":
        this.navigator.toggle();
        break;
      case "searchNext":
        this.searchBox.next();
        break;
      case "searchPrev":
        this.searchBox.prev();
        break;
      case "generate":
        void generate(this.store, this.gateway, this.tecsgen)
          .then(() => this.diagnosticsPanel.open())
          .catch((err: unknown) => this.reportActionError(action, err));
        break;
      case "copyTecsgenCommand":
        this.copyTecsgenCommand(value);
        break;
      case "tecsgenSettings":
        void this.information?.openAt("tecsgen").catch((error) => this.reportActionError(action, error));
        break;
      case "cdlFileList":
        void this.information?.openAt("cdlFiles").catch((error) => this.reportActionError(action, error));
        break;
      case "about":
        // ツールバーの「情報」ボタン（data-action="about"）の入口。設定の入口（settings）があるときは、
        // バージョン情報に加えて tecsgen 設定・CDLファイル一覧作成を持つ「情報」ダイアログを開く
        // （内部仕様 02B 2B.2、外部仕様 3.8）。無いとき（テスト用）は、バージョン情報だけの旧ダイアログにもどる。
        if (this.information) {
          void this.information.open().catch((error) => this.reportActionError(action, error));
        } else {
          this.aboutDialog.open(this.toolbar.querySelector<HTMLElement>("[data-action='about']") ?? this.toolbar);
        }
        break;
      default: {
        // 表示の切り替えは、ツールバーの部品を操作して、同じ処理（設定の保存を含む）を通す。
        const box = MENU_CHECKBOXES[action], list = MENU_SELECTS[action];
        if (box) this.toolbar.querySelector<HTMLInputElement>(box)?.click();
        const select = list ? this.toolbar.querySelector<HTMLSelectElement>(list) : null;
        if (select && !select.disabled && value && select.value !== value) {
          select.value = value;
          select.dispatchEvent(new Event("change", { bubbles: true }));
        }
        break;
      }
    }
  }

  /**
   * ツールバー由来の非同期操作（fire-and-forget）が失敗した際、コンソールへ記録する。
   * 対処せず投げっぱなしだと、失敗が画面上は完全に無音のまま消える
   * （実機確認で判明: WASM CSPエラー・clipboard未定義エラーがいずれもこの形で埋もれていた）。
   */
  private reportActionError(action: string, err: unknown): void {
    console.error(`[AppShell] action "${action}" failed:`, err);
    // 画面にも出す（診断一覧と診断ログへ。三者相違一覧4-1・5-14、2026-11-17 決定）。
    this.store.setTransientActionDiagnostics([actionFailureDiagnostic(action, err)]);
  }

  private bindExportDialog(): void {
    const cancel = requireEl<HTMLButtonElement>(this.exportDialog, "#export-cancel");
    const onCancel = (): void => { this.exportDialog.hidden = true; };
    const onConfirm = (): void => { void this.exportDiagram(); };
    const onFormat = (): void => { this.pngScaleField.hidden = this.exportFormat.value !== "png"; };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
      } else if (event.key === "Tab") {
        const first = this.exportFormat;
        const last = this.exportConfirm;
        if (event.shiftKey && this.win.document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && this.win.document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
      // ダイアログ表示中に背後の編集ショートカットへ伝えない。
      event.stopPropagation();
    };
    const onWindowKey = (event: KeyboardEvent): void => {
      if (this.exportDialog.hidden || this.exportDialog.contains(event.target as Node)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.key === "Escape") onCancel();
    };
    cancel.addEventListener("click", onCancel);
    this.exportConfirm.addEventListener("click", onConfirm);
    this.exportFormat.addEventListener("change", onFormat);
    this.exportDialog.addEventListener("keydown", onKey);
    this.win.addEventListener("keydown", onWindowKey, true);
    this.disposers.push(() => {
      cancel.removeEventListener("click", onCancel);
      this.exportConfirm.removeEventListener("click", onConfirm);
      this.exportFormat.removeEventListener("change", onFormat);
      this.exportDialog.removeEventListener("keydown", onKey);
      this.win.removeEventListener("keydown", onWindowKey, true);
    });
  }

  private async exportDiagram(): Promise<void> {
    if (this.exportBusy) return;
    this.exportBusy = true;
    this.exportConfirm.disabled = true;
    const doc = this.store.getDocument();
    const view = this.store.view.toCanvasView(doc.regions);
    const stateInputs = this.store.getCellStateInputs();
    const range = this.exportRange.value as SvgExportRange;
    const format = this.exportFormat.value as ExportFormat;
    const scale = Number(this.pngScale.value) as PngScale;
    const title = this.store.filePath ? baseName(this.store.filePath) : "untitled";
    const suggestedName = `${title.replace(/\.[^.]+$/, "")}.${format}`;
    this.exportDialog.hidden = true;
    try {
      const path = await this.gateway.chooseExportPath(format, suggestedName);
      if (!path) return;
      const result = SvgExporter.build(doc, view, range, title, stateInputs);
      if (format === "pdf") {
        const page: PdfPage = result.range === "paper"
          ? { kind: "paper", size: doc.paper.size, orientation: doc.paper.orientation }
          : { kind: "custom", widthMm: result.widthMm, heightMm: result.heightMm };
        await this.gateway.exportPdf(path, result.svg, page);
      } else {
        const data = format === "svg" ? result.svg : await PngExporter.rasterize(result, scale);
        await this.gateway.export(path, data);
      }
      this.store.setExportDiagnostics([]);
    } catch (err: unknown) {
      this.reportActionError("exportDiagram", err);
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof PngExportTooLargeError ? "E-EXPORT-TOO-LARGE" : "E-EXPORT-FAILED";
      this.store.setExportDiagnostics([{ severity: "error", code, message }]);
      this.diagnosticsPanel.open();
    } finally {
      this.exportBusy = false;
      this.exportConfirm.disabled = false;
    }
  }

  /** 外部仕様8.4.2: 実行に加えて、生成コマンドの提示・コピー経路も残す。 */
  private copyTecsgenCommand(requested?: string): void {
    const generation = ++this.copyCommandGeneration;
    const selected = requested ?? this.toolbar.querySelector<HTMLSelectElement>("#tecsgen-copy-shell")?.value;
    const shell = selected === "powershell5" || selected === "cmd" ? selected : "powershell7";
    const result = this.toolbar.querySelector<HTMLElement>("#tecsgen-copy-result");
    if (result) result.textContent = "";
    void tecsgenCommandLine(this.store, this.gateway, this.tecsgen, shell)
      .then(async (commandLine) => {
        if (!commandLine || generation !== this.copyCommandGeneration) return;
        await this.clipboard.writeText(commandLine);
        if (result && generation === this.copyCommandGeneration) {
          const label = shell === "cmd" ? "コマンドプロンプト" : shell === "powershell5" ? "PowerShell 5.1" : "PowerShell 7";
          result.textContent = `${label}用をコピーしました。`;
        }
      })
      .catch((err: unknown) => {
        if (result && generation === this.copyCommandGeneration) result.textContent = `コピーできませんでした: ${err instanceof Error ? err.message : String(err)}`;
        this.reportActionError("copyTecsgenCommand", err);
      });
  }

  /** 倍率を 5% 刻みで 1 段変える（Ctrl+／Ctrl−／Ctrl+ホイール。外部仕様7.1.2、三者相違一覧7-10）。 */
  private stepZoom(direction: 1 | -1, anchor?: Point): void {
    const a = anchor ?? this.store.view.panCenter;
    this.store.setView(this.store.view.stepZoom(a, direction));
  }

  /**
   * スライダ用: 絶対倍率（比率、1.0=100%）へ変更する。アンカー省略で`zoomBy`が
   * 既定として使う`panCenter`（表示中央のモデル座標）がそのまま使われるため、
   * 外部仕様7.1.2「倍率変更時は表示中央を保つ」を満たす。
   */
  private zoomTo(targetZoom: number): void {
    if (this.store.view.zoom <= 0) return;
    // 5% の倍数の整数%へ丸める（スライダの値と内部の値を常に一致させる）。
    this.store.setView(this.store.view.zoomToAt(this.store.view.panCenter, snapZoom(targetZoom)));
  }

  private bindZoomSlider(): void {
    const onInput = (): void => {
      const percent = Number(this.zoomSlider.value);
      if (!Number.isFinite(percent) || percent <= 0) return;
      this.zoomTo(percent / 100);
    };
    this.zoomSlider.addEventListener("input", onInput);
    this.disposers.push(() => this.zoomSlider.removeEventListener("input", onInput));
  }

  private bindPaperSelect(): void {
    const onChange = (): void => {
      if (this.store.isEditingFileReadOnlySystemDefined()) return;
      const [size, orientation] = this.paperSelect.value.split(":") as [PaperSize, PaperOrientation];
      if (!(["A4", "A3", "A2"] as string[]).includes(size) ||
          !(["LANDSCAPE", "PORTRAIT"] as string[]).includes(orientation)) return;
      const paper = this.store.getDocument().paper;
      if (size === paper.size && orientation === paper.orientation) return;
      this.store.dispatch(new ChangePaperCommand(size, orientation));
    };
    this.paperSelect.addEventListener("change", onChange);
    this.disposers.push(() => this.paperSelect.removeEventListener("change", onChange));
  }

  /** 6C.1: toolbar display controls retain the existing DisplayFilters state. */
  private bindDisplayControls(): void {
    const onColor = (): void => {
      const f = this.store.view.filters;
      this.store.setView(this.store.view.withFilters(f.withColorByRegion(this.filterColor.checked)));
    };
    const onSignature = (): void => {
      const f = this.store.view.filters;
      this.store.setView(this.store.view.withFilters(f.withShowSignatureNames(this.filterSignature.checked)));
    };
    const onEmphasize = (): void => {
      const f = this.store.view.filters;
      this.store.setView(this.store.view.withFilters(f.withEmphasizeCellName(this.filterEmphasize.checked)));
    };
    const onActiveOnly = (): void => {
      if (!this.filterActiveOnly) return;
      const f = this.store.view.filters;
      this.store.setView(this.store.view.withFilters(f.withActiveOnly(this.filterActiveOnly.checked)));
    };
    const onCelltypeName = (): void => {
      if (!this.filterCelltypeName) return;
      const on = this.filterCelltypeName.checked;
      this.store.setView(this.store.view.withFilters(this.store.view.filters.withShowCelltypeName(on)));
      void this.settings?.updateToolSettings({ showCelltypeName: on }).catch(() => undefined);
    };
    const onCellName = (): void => {
      if (!this.filterCellName) return;
      const val = this.filterCellName.value;
      if (val !== "show" && val !== "shorten" && val !== "hide") return;
      this.store.setView(this.store.view.withFilters(this.store.view.filters.withCellNameDisplay(val)));
      void this.settings?.updateToolSettings({ cellNameDisplay: val }).catch(() => undefined);
    };
    const onStatusSymbols = (): void => {
      if (!this.filterStatusSymbols) return;
      const on = this.filterStatusSymbols.checked;
      this.store.setView(this.store.view.withFilters(this.store.view.filters.withShowStatusSymbols(on)));
      void this.settings?.updateToolSettings({ showStatusSymbols: on }).catch(() => undefined);
    };
    const onNamespace = (): void => {
      if (!this.filterNamespace) return;
      const val = this.filterNamespace.value;
      if (val !== "show" && val !== "dot") return;
      this.store.setView(this.store.view.withFilters(this.store.view.filters.withNamespaceDisplay(val)));
      void this.settings?.updateToolSettings({ namespaceDisplay: val }).catch(() => undefined);
    };
    this.filterColor.addEventListener("change", onColor);
    this.filterSignature.addEventListener("change", onSignature);
    this.filterEmphasize.addEventListener("change", onEmphasize);
    this.filterActiveOnly?.addEventListener("change", onActiveOnly);
    this.filterCelltypeName?.addEventListener("change", onCelltypeName);
    this.filterCellName?.addEventListener("change", onCellName);
    this.filterStatusSymbols?.addEventListener("change", onStatusSymbols);
    this.filterNamespace?.addEventListener("change", onNamespace);
    this.disposers.push(() => {
      this.filterColor.removeEventListener("change", onColor);
      this.filterSignature.removeEventListener("change", onSignature);
      this.filterEmphasize.removeEventListener("change", onEmphasize);
      this.filterActiveOnly?.removeEventListener("change", onActiveOnly);
      this.filterCelltypeName?.removeEventListener("change", onCelltypeName);
      this.filterCellName?.removeEventListener("change", onCellName);
      this.filterStatusSymbols?.removeEventListener("change", onStatusSymbols);
      this.filterNamespace?.removeEventListener("change", onNamespace);
    });
  }

  private refreshToolbarState(): void {
    this.setDisabled("[data-action='undo']", !this.store.canUndo);
    this.setDisabled("[data-action='redo']", !this.store.canRedo);
    const doc = this.store.getDocument();
    const cells = this.store.selection.cellIds;
    const deletable = deletableCellIds(doc, cells).length;
    this.setDisabled("[data-action='deleteCells']", deletable === 0);
    if (cells.size === 1) {
      const cell = doc.getCell([...cells][0]!);
      const source = cell?.locale ?? this.store.filePath ?? "保存先未指定の主ファイル";
      this.statusSelection.textContent = cell
        ? `${source}（${deletable ? "編集可" : "閲覧専用・削除対象なし"}）`
        : "";
    } else {
      this.statusSelection.textContent = cells.size > 0
        ? `選択 ${cells.size} 件（削除対象 ${deletable} 件、対象外 ${cells.size - deletable} 件）`
        : "";
    }
    // 三者相違一覧2-8: ツールバーのモード切替ボタンをストアのモードと同期する。
    const mode = this.store.getMode();
    for (const btn of Array.from(this.toolbar.querySelectorAll<HTMLButtonElement>("#toolbar-mode [data-mode]"))) {
      const active = btn.dataset["mode"] === mode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
    // 外部仕様7.3.2: 整列は複数選択で、実際に動くセルがあるときだけ有効。
    this.setDisabled("[data-action='alignTop']", !canAlign(this.store, "top"));
    this.setDisabled("[data-action='alignLeft']", !canAlign(this.store, "left"));
    // 外部仕様7.3.x: 自動配置は、動かせる（編集できる）対象のセルがあるときだけ有効。
    // 第6C章6C.4節: activeかつ編集可能なセルが1つ以上あるときだけ有効。
    this.setDisabled("[data-action='moveActiveToTop']", !canMoveActiveToTop(this.store.getDocument()));
    this.setDisabled("[data-action='autoPlace']", !canAutoPlace(this.store, "selection"));
    this.setDisabled("[data-action='autoPlaceAll']", !canAutoPlace(this.store, "all"));
    const canGenerate = this.store.filePath !== null && !this.store.isGenerating;
    this.setDisabled("[data-action='generate']", !canGenerate);
    this.setDisabled("[data-action='copyTecsgenCommand']", this.store.filePath === null);
    // 外部仕様3.2.1: スライダはボタン・ホイール・キーボードいずれのズーム変更にも追従する。
    this.zoomSlider.value = String(Math.round(this.store.view.zoom * 100));
    const paper = this.store.getDocument().paper;
    this.paperSelect.value = `${paper.size}:${paper.orientation}`;
    this.paperSelect.disabled = this.store.isEditingFileReadOnlySystemDefined();
    // 第6B章6B.6 / 第6C章6C.1: 表示制御バーのチェックは常に `DisplayFilters` の状態に従う。
    const filters = this.store.view.filters;
    this.filterColor.checked = filters.colorByRegion;
    this.filterSignature.checked = filters.showSignatureNames;
    this.filterEmphasize.checked = filters.emphasizeCellName;
    this.filterEmphasize.disabled = filters.cellNameDisplay === "hide";
    if (this.filterActiveOnly) this.filterActiveOnly.checked = filters.activeOnly;
    if (this.filterCelltypeName) this.filterCelltypeName.checked = filters.showCelltypeName;
    if (this.filterCellName) this.filterCellName.value = filters.cellNameDisplay;
    if (this.filterStatusSymbols) this.filterStatusSymbols.checked = filters.showStatusSymbols;
    if (this.filterNamespace) this.filterNamespace.value = filters.namespaceDisplay;
    if (this.statusLegend) this.statusLegend.hidden = !filters.showStatusSymbols;
    // 第6C章6C.3 / 6C.5: トグルの aria-pressed 同期
    const cfBtn = this.toolbar.querySelector<HTMLButtonElement>("[data-action='toggleConnectionFocus']");
    if (cfBtn) cfBtn.setAttribute("aria-pressed", String(this.store.isConnectionFocusEnabled()));
    const roBtn = this.toolbar.querySelector<HTMLButtonElement>("[data-action='toggleRegionOutlineMode']");
    if (roBtn) roBtn.setAttribute("aria-pressed", String(this.store.view.regionOutlineMode));
  }

  private setDisabled(selector: string, disabled: boolean): void {
    const el = this.toolbar.querySelector<HTMLButtonElement>(selector);
    if (el) el.disabled = disabled;
  }

  // --- ステータスバー ---

  private refreshStatus(): void {
    this.statusZoom.textContent = `${Math.round(this.store.view.zoom * 100)}%`;
    // 外部仕様4.9.2 / 第6C章6C.3節: 選択したセルの所属リージョン、またはポート選択時の「結合なし」をステータス表示に示す。
    if (this.store.selection.ports.length > 0) {
      const highlighted = resolveHighlightedJoinIds(this.store.getDocument(), this.store.selection.ports);
      this.statusRegion.textContent = highlighted.size === 0 ? "結合なし" : regionStatusText(this.store.getDocument(), this.store.selection);
    } else {
      this.statusRegion.textContent = regionStatusText(this.store.getDocument(), this.store.selection);
    }
    this.statusMode.textContent = inputModeLabel(this.store.getMode());
    const path = this.store.filePath;
    const dirty = this.store.isDirty();
    this.statusFile.textContent = documentStatusText(path, dirty);
    const title = documentTitle(path, dirty);
    if (this.svg.ownerDocument.title !== title) this.svg.ownerDocument.title = title;
    // 末尾の記号だけでは見落とされやすい（実機確認で判明）ため、太字/色でも示す。
    this.statusFile.classList.toggle("dirty", dirty);
    this.refreshSaveTargets();
    // 診断の件数表示・一覧パネル・ジャンプ機構は `DiagnosticsPanelView`（8.4節）が持つ。
  }

  private refreshSaveTargets(): void {
    const encodings = this.store.getLegacyEncodings();
    // 閉じていても、UTF-8に変わるファイルがあるときだけ見出しで知らせる（外部仕様5.4節）。
    const plan = this.saveTargets.open || encodings.size > 0 ? getSavePlan(this.store) : undefined;
    const converted = [...(plan?.references ?? []), plan?.primaryPath ?? ""].filter((path) => encodings.has(path));
    this.saveTargets.querySelector("summary")!.textContent = converted.length > 0 ? "保存先を確認（UTF-8 に変換あり）" : "保存先を確認";
    if (!plan || !this.saveTargets.open) return;
    const { references, primaryPath, choosePrimaryPath, readOnlyPrimary } = plan;
    const lines = references.map((path) => `参照 CDL → ${path}`);
    if (primaryPath !== null) lines.push(`主ファイル → ${primaryPath}`);
    if (converted.length > 0) {
      lines.push(`UTF-8 に変換して保存 → ${converted.map((path) => `${baseName(path)}（${encodings.get(path)}）`).join("、")}`);
    }
    if (choosePrimaryPath) lines.push("主ファイルの保存先を指定してください");
    if (readOnlyPrimary) lines.push("主ファイルは閲覧専用です");
    this.saveTargetList.textContent = lines.join("\n") || "変更のあるファイルはありません";
  }

  /** 操作の拒否理由や案内をステータスバーに出す。マウス移動では消えず、一定時間後に消える。 */
  private showMessage(message: string): void {
    this.statusMessage.textContent = message;
    if (this.statusMessageTimer !== undefined) this.win.clearTimeout(this.statusMessageTimer);
    this.statusMessageTimer = this.win.setTimeout(() => {
      this.statusMessage.textContent = "";
      this.statusMessageTimer = undefined;
    }, STATUS_MESSAGE_MS);
  }

  private updateStatusPos(p: Point | undefined): void {
    this.statusPos.textContent = p ? `x:${p.x.toFixed(1)} y:${p.y.toFixed(1)} mm` : "";
  }

  // --- キーボード・ホイール・スクロール ---

  private bindKeyboard(): void {
    const onKey = (e: KeyboardEvent): void => {
      if (this.information?.isOpen || this.celltypeDetails.isOpen) return;
      // External spec 7.4.2: clear search even while the search input has focus.
      // Keep selection and filters, and let gestures also handle Escape.
      if (e.key === "Escape" && !e.isComposing && this.store.view.searchQuery !== null) {
        e.preventDefault();
        this.store.setView(this.store.view.withSearchQuery(null));
        return;
      }
      const t = e.target as HTMLElement | null;
      if (t && TEXT_INPUT_TAGS.has(t.tagName)) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const action = shortcutAction(e.key, e.shiftKey);
      if (!action) return;
      e.preventDefault();
      this.runAction(action);
    };
    this.win.addEventListener("keydown", onKey);
    this.disposers.push(() => this.win.removeEventListener("keydown", onKey));
  }

  /** 外部仕様7.1.2: スペースを押している間は左ドラッグで表示を移動する。 */
  private bindSpacePan(): void {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (this.information?.isOpen || this.celltypeDetails.isOpen) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (e.code !== "Space" || e.ctrlKey || e.metaKey || e.altKey ||
          (target && (TEXT_INPUT_TAGS.has(target.tagName) || target.isContentEditable ||
            target.closest("button, a, [role='button']")))) return;
      e.preventDefault();
      this.spaceHeld = true;
      this.svg.style.cursor = "grab";
    };
    const stop = (): void => {
      this.spaceHeld = false;
      this.panDragLast = undefined;
      this.svg.style.cursor = "";
    };
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.code === "Space") stop();
    };
    const onDown = (e: MouseEvent): void => {
      if (!this.spaceHeld || e.button !== 0 || this.gesture.stateKind !== "idle") return;
      e.preventDefault();
      e.stopPropagation();
      this.panDragLast = { x: e.clientX, y: e.clientY };
      this.svg.style.cursor = "grabbing";
    };
    const onMove = (e: MouseEvent): void => {
      const last = this.panDragLast;
      if (!last) return;
      this.panDragLast = { x: e.clientX, y: e.clientY };
      const k = this.store.view.pxPerMm;
      if (!Number.isFinite(k) || k <= 0) return;
      const next = this.store.view.panBy({
        x: (last.x - e.clientX) / k,
        y: (last.y - e.clientY) / k,
      });
      const viewport = { width: this.scrollEl.clientWidth, height: this.scrollEl.clientHeight };
      const paper = this.store.getDocument().paper.contentSize();
      const scroll = scrollForPanCenter(k, next.panCenter, viewport, {
        width: paper.width * k,
        height: paper.height * k,
      });
      this.store.setView(next.panTo(panCenterFromScroll(k, scroll, viewport)));
    };
    const onUp = (e: MouseEvent): void => {
      if (e.button !== 0 || !this.panDragLast) return;
      this.panDragLast = undefined;
      this.svg.style.cursor = this.spaceHeld ? "grab" : "";
    };
    this.win.addEventListener("keydown", onKeyDown);
    this.win.addEventListener("keyup", onKeyUp);
    this.win.addEventListener("blur", stop);
    this.svg.addEventListener("mousedown", onDown, true);
    this.win.addEventListener("mousemove", onMove);
    this.win.addEventListener("mouseup", onUp);
    this.disposers.push(() => {
      stop();
      this.win.removeEventListener("keydown", onKeyDown);
      this.win.removeEventListener("keyup", onKeyUp);
      this.win.removeEventListener("blur", stop);
      this.svg.removeEventListener("mousedown", onDown, true);
      this.win.removeEventListener("mousemove", onMove);
      this.win.removeEventListener("mouseup", onUp);
    });
  }

  private bindWheel(): void {
    const onWheel = (e: WheelEvent): void => {
      if (!(e.ctrlKey || e.metaKey)) return; // プレーンホイールはスクロールコンテナの既定動作
      e.preventDefault();
      const rect = this.svg.getBoundingClientRect();
      const canvasView = this.store.view.toCanvasView(this.store.getDocument().regions);
      const anchor = this.renderer.screenToModel(
        { x: e.clientX - rect.left, y: e.clientY - rect.top },
        canvasView,
      );
      this.stepZoom(e.deltaY < 0 ? 1 : -1, anchor);
    };
    this.scrollEl.addEventListener("wheel", onWheel, { passive: false });
    this.disposers.push(() => this.scrollEl.removeEventListener("wheel", onWheel));
  }

  private bindScroll(): void {
    const onScroll = (): void => {
      if (this.applyingScroll) return;
      const k = this.store.view.pxPerMm;
      if (!Number.isFinite(k) || k <= 0) return;
      const viewport = { width: this.scrollEl.clientWidth, height: this.scrollEl.clientHeight };
      const panCenter = panCenterFromScroll(
        k,
        { left: this.scrollEl.scrollLeft, top: this.scrollEl.scrollTop },
        viewport,
      );
      this.suppressScrollSync = true;
      this.store.setView(this.store.view.panTo(panCenter));
    };
    this.scrollEl.addEventListener("scroll", onScroll);
    this.disposers.push(() => this.scrollEl.removeEventListener("scroll", onScroll));
  }

  /** 8.7節: 高さの変化では表示中心だけを追従させ、用紙の左上とスクロール位置を保つ。 */
  private bindCanvasResize(): void {
    const onResize = (): void => {
      this.diagnosticsPanel.updateHeightLimit();
      const k = this.store.view.pxPerMm;
      if (!Number.isFinite(k) || k <= 0) return;
      const panCenter = panCenterFromScroll(k,
        { left: this.scrollEl.scrollLeft, top: this.scrollEl.scrollTop },
        { width: this.scrollEl.clientWidth, height: this.scrollEl.clientHeight });
      if (panCenter.x === this.store.view.panCenter.x && panCenter.y === this.store.view.panCenter.y) return;
      this.suppressScrollSync = true;
      this.store.setView(this.store.view.panTo(panCenter));
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(this.scrollEl);
    this.disposers.push(() => observer.disconnect());
  }

  /**
   * 第7章7.9節: 未保存かどうかが変わるたびにmainへ知らせる。ウィンドウを閉じるときの確認は
   * mainの`CloseGuard`が行う（`beforeunload`は使わない。実機で確認なしに終了したため）。
   */
  private bindDirtyReport(): void {
    const gateway = this.windowGateway;
    if (!gateway) return;
    let reported = this.store.isDirty();
    gateway.setDirty(reported);
    this.disposers.push(
      this.store.subscribe(() => {
        const dirty = this.store.isDirty();
        if (dirty === reported) return;
        reported = dirty;
        gateway.setDirty(dirty);
      }),
    );
  }
}
