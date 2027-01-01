// [[TECSCDE-DT-EL内部仕様 - 02C メニューバー設計]]: メニューの項目一覧。
// 選ばれた操作の名前を画面へ送るだけで、実行してよいかは画面側（AppShell.runMenuAction）が決める。

import type { BaseWindow, Menu, MenuItemConstructorOptions, WebContents } from "electron";
import type { MenuState, TextEditCommand } from "../shared/ipc-types.js";

export interface MenuHandlers {
  send(window: BaseWindow | undefined, action: string): void;
  openLogs(window: BaseWindow | undefined): void;
}

export function buildMenuTemplate(
  platform: NodeJS.Platform, appName: string, handlers: MenuHandlers,
  lists: Pick<MenuState, "namespaces" | "regions"> = { namespaces: [], regions: [] },
): MenuItemConstructorOptions[] {
  const mac = platform === "darwin";
  const separator: MenuItemConstructorOptions = { type: "separator" };
  // キーは表示だけで、処理は画面の keydown が行う。registerAccelerator は macOS では効かないので、キー自体を出さない（2C.2）。
  const item = (label: string, action: string, accelerator?: string): MenuItemConstructorOptions => ({
    label,
    id: action,
    click: (_item, window) => handlers.send(window, action),
    ...(accelerator && !mac ? { accelerator, registerAccelerator: false } : {}),
  });
  const check = (label: string, action: string): MenuItemConstructorOptions => ({ ...item(label, action), type: "checkbox" });
  const radio = (label: string, action: string): MenuItemConstructorOptions => ({ ...item(label, action), type: "radio" });
  const about = item("バージョン情報…", "about");
  // Windows・Linux の「終了」は、タイトルバーの閉じる操作と同じ CloseGuard を通る。
  const exit: MenuItemConstructorOptions = platform === "win32"
    ? { label: "終了", role: "close" }
    : { label: "終了", click: (_item, window) => window?.close() };

  return [
    ...(mac ? [{ label: appName, submenu: [about, separator, { label: "終了", role: "quit" as const }] }] : []),
    { label: "ファイル", submenu: [
      item("新規作成", "clear"),
      item("ファイルブラウザ…", "openFileBrowser"),
      separator,
      item("保存", "save", "CmdOrCtrl+S"),
      item("名前を付けて保存…", "saveAs"),
      item("保存先を確認…", "showSaveTargets"),
      separator,
      item("図をエクスポート…", "exportDiagram"),
      ...(mac ? [] : [separator, exit]),
    ] },
    { label: "編集", submenu: [
      item("元に戻す", "undo", "CmdOrCtrl+Z"),
      item("やり直し", "redo", "CmdOrCtrl+Y"),
      separator,
      item("切り取り", "cut", "CmdOrCtrl+X"),
      item("コピー", "copy", "CmdOrCtrl+C"),
      item("貼り付け", "paste", "CmdOrCtrl+V"),
      item("選択セルを削除", "deleteCells", "Delete"),
      item("すべて選択", "selectAll", "CmdOrCtrl+A"),
      separator,
      item("検索", "focusSearch"),
      item("次のヒット", "searchNext"),
      item("前のヒット", "searchPrev"),
      separator,
      { label: "編集モード", submenu: [radio("選択", "mode:select"), radio("セル新規作成", "mode:newCell")] },
    ] },
    { label: "セル", submenu: [
      item("セルタイプ一覧…", "openCelltypes"),
      item("セルタイプの詳細…", "celltypeDetails"),
      item("定義ファイルを表示…", "showDefinition"),
      { label: "名前空間詳細", enabled: lists.namespaces.length > 0,
        submenu: lists.namespaces.map((name) => item(name, `namespaceDetails:${name}`)) },
    ] },
    { label: "配置", submenu: [
      item("上端をそろえる", "alignTop"),
      item("左端をそろえる", "alignLeft"),
      item("アクティブを最上段へ", "moveActiveToTop"),
      separator,
      item("再配置（選択セル）", "autoPlace"),
      item("全体再配置", "autoPlaceAll"),
      separator,
      { label: "用紙", submenu: ["A4", "A3", "A2"].flatMap((size) => [
        radio(`${size} 横`, `paper:${size}:LANDSCAPE`), radio(`${size} 縦`, `paper:${size}:PORTRAIT`),
      ]) },
      item("現在の用紙を既定に設定", "setDefaultPaper"),
    ] },
    { label: "表示", submenu: [
      item("拡大", "zoomIn", "CmdOrCtrl+Plus"),
      item("縮小", "zoomOut", "CmdOrCtrl+-"),
      item("100% に戻す", "zoomReset", "CmdOrCtrl+0"),
      { label: "倍率", submenu: [50, 100, 150, 200].map((percent) => item(`${percent}%`, `zoomTo:${percent}`)) },
      separator,
      check("グリッド", "toggleGrid"),
      check("ナビゲータ", "toggleNavigator"),
      check("診断一覧", "toggleDiagnostics"),
      separator,
      { label: "セル名", submenu: [
        radio("表示", "cellName:show"), radio("短縮", "cellName:shorten"), radio("非表示", "cellName:hide"),
      ] },
      { label: "名前空間", submenu: [radio("表示", "namespace:show"), radio("黒丸", "namespace:dot")] },
      check("セルタイプ名", "celltypeName"),
      check("セル名強調", "emphasizeCellName"),
      check("セル状態記号", "statusSymbols"),
      check("シグニチャ名", "signatureNames"),
      check("アクティブのみ", "activeOnly"),
      check("結合強調", "toggleConnectionFocus"),
      { label: "リージョン", submenu: [
        check("色分け", "colorByRegion"),
        check("リージョン矩形", "toggleRegionOutlineMode"),
        ...(lists.regions.length > 0 ? [separator] : []),
        ...lists.regions.map((region) => check(region.label, `toggleRegion:${region.id}`)),
        separator,
        item("すべて表示", "showAllRegions"),
      ] },
    ] },
    { label: "ツール", submenu: [
      item("tecsgen を実行", "generate"),
      { label: "tecsgen コマンドをコピー", submenu: [
        item("PowerShell 7", "copyTecsgenCommand:powershell7"),
        item("Windows PowerShell 5", "copyTecsgenCommand:powershell5"),
        item("コマンドプロンプト", "copyTecsgenCommand:cmd"),
      ] },
      separator,
      item("tecsgen の設定…", "tecsgenSettings"),
      item("CDL ファイル一覧の作成…", "cdlFileList"),
    ] },
    { label: "ヘルプ", submenu: [
      { label: "ログのフォルダを開く", click: (_item, window) => handlers.openLogs(window) },
      ...(mac ? [] : [separator, about]),
    ] },
  ];
}

/** 画面の状態を、作成済みのメニューへ書き込む。`名前` だけの無効は、`名前:値` の項目すべてに効く。 */
export function applyMenuState(menu: Pick<Menu, "items">, state: MenuState): void {
  const disabled = new Set(state.disabled), checked = new Set(state.checked);
  for (const item of menu.items) {
    if (item.submenu) applyMenuState(item.submenu, state);
    else if (item.id) {
      item.enabled = !disabled.has(item.id) && !disabled.has(item.id.split(":")[0]!);
      if (item.type === "checkbox") item.checked = checked.has(item.id);
      // Electron の radio は、checked への代入が値によらず「選択」になる。
      else if (item.type === "radio" && checked.has(item.id)) item.checked = true;
    }
  }
}

const TEXT_EDITS: readonly unknown[] = ["undo", "redo", "cut", "copy", "paste", "selectAll"] satisfies TextEditCommand[];

/** 入力欄の文字の編集（2C.3 の1）。画面から来た値なので、決まった名前だけを実行する。 */
export function runTextEdit(contents: Pick<WebContents, TextEditCommand>, command: unknown): void {
  if (TEXT_EDITS.includes(command)) contents[command as TextEditCommand]();
}

/** 外部仕様9.5: 開けなかったときは、画面に示す理由を返す。 */
export async function openLogsFolder(
  dir: string, exists: (path: string) => Promise<boolean>, open: (path: string) => Promise<string>,
): Promise<string | undefined> {
  if (!await exists(dir)) return `ログのフォルダは、まだありません。\n${dir}`;
  const error = await open(dir);
  return error ? `${error}\n${dir}` : undefined;
}
