import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import { applyMenuState, buildMenuTemplate, openLogsFolder, runTextEdit } from "../../src/main/menu.js";

type Item = MenuItemConstructorOptions;
const build = (platform: NodeJS.Platform) => {
  const send = vi.fn(), openLogs = vi.fn();
  const menus = buildMenuTemplate(platform, "tecscde-dt-el", { send, openLogs });
  const items = (label: string): Item[] => menus.find((menu) => menu.label === label)!.submenu as Item[];
  return { send, openLogs, menus, items };
};
const flat = (items: readonly Item[]): Item[] =>
  items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flat(item.submenu) : [])]);

// 外部仕様3.9、内部仕様2C。
describe("application menu", () => {
  it.each(["win32", "linux"] as const)("shows keys without registering them on %s", (platform) => {
    const keyed = flat(build(platform).menus).filter((item) => item.accelerator);
    expect(keyed.map((item) => item.accelerator)).toEqual([
      "CmdOrCtrl+S", "CmdOrCtrl+Z", "CmdOrCtrl+Y", "CmdOrCtrl+X", "CmdOrCtrl+C", "CmdOrCtrl+V", "Delete", "CmdOrCtrl+A",
      "CmdOrCtrl+Plus", "CmdOrCtrl+-", "CmdOrCtrl+0",
    ]);
    expect(keyed.every((item) => item.registerAccelerator === false)).toBe(true);
  });

  it("shows no keys on macOS and puts quit and version in the application menu", () => {
    const { menus, items } = build("darwin");
    expect(flat(menus).filter((item) => item.accelerator)).toEqual([]);
    expect(items("tecscde-dt-el").map((item) => item.label)).toEqual(["バージョン情報…", undefined, "終了"]);
    expect(flat(items("ファイル")).map((item) => item.label)).not.toContain("終了");
    expect(items("ヘルプ").map((item) => item.label)).toEqual(["ログのフォルダを開く"]);
  });

  it("only registers roles that the renderer does not handle", () => {
    // 編集系のroleは既定のキーを登録し、セルのコピー等を横取りする（2026-09-20の不具合）。
    expect(flat(build("win32").menus).flatMap((item) => item.role ?? [])).toEqual(["close"]);
    expect(flat(build("linux").menus).flatMap((item) => item.role ?? [])).toEqual([]);
  });

  it("sends the chosen action to the window", () => {
    const { items, send, openLogs } = build("win32");
    const window = {} as never;
    const click = (list: Item[], label: string) =>
      flat(list).find((item) => item.label === label)!.click!({} as never, window, {} as never);
    click(items("ファイル"), "保存");
    click(items("表示"), "150%");
    click(items("ツール"), "コマンドプロンプト");
    expect(send.mock.calls).toEqual([[window, "save"], [window, "zoomTo:150"], [window, "copyTecsgenCommand:cmd"]]);
    click(items("ヘルプ"), "ログのフォルダを開く");
    expect(openLogs).toHaveBeenCalledWith(window);
  });

  it("lists the namespaces and the regions", () => {
    const menus = buildMenuTemplate("win32", "app", { send: vi.fn(), openLogs: vi.fn() },
      { namespaces: ["nA::nB"], regions: [{ id: "rA::rB", label: "　rB（2）" }] });
    const ids = flat(menus).map((item) => item.id);
    expect(ids).toContain("namespaceDetails:nA::nB");
    expect(ids).toContain("toggleRegion:rA::rB");
    expect(flat(build("win32").menus).find((item) => item.label === "名前空間詳細")!.enabled).toBe(false);
  });

  it("applies the state, disabling a whole group by its name", () => {
    const item = (id: string, type = "normal") => ({ id, type, enabled: true, checked: false });
    const undo = item("undo"), grid = item("toggleGrid", "checkbox"), quit = item("");
    const small = item("paper:A4:LANDSCAPE", "radio"), large = item("paper:A2:PORTRAIT", "radio");
    const menu = { items: [undo, grid, quit, { submenu: { items: [small, large] } }] };
    applyMenuState(menu as never, { disabled: ["undo", "paper"], checked: ["toggleGrid", "paper:A2:PORTRAIT"], namespaces: [], regions: [] });
    expect([undo, grid, quit, small, large].map((i) => [i.enabled, i.checked])).toEqual(
      [[false, false], [true, true], [true, false], [false, false], [false, true]]);
    applyMenuState(menu as never, { disabled: [], checked: [], namespaces: [], regions: [] });
    expect([undo.enabled, grid.checked, small.enabled]).toEqual([true, false, true]);
  });

  it("runs only the known text-edit commands", () => {
    const contents = { paste: vi.fn(), close: vi.fn() };
    runTextEdit(contents as never, "paste");
    runTextEdit(contents as never, "close");
    runTextEdit(contents as never, { toString: () => "close" });
    expect(contents.paste).toHaveBeenCalledOnce();
    expect(contents.close).not.toHaveBeenCalled();
  });

  it("reports a missing or unopenable log folder", async () => {
    const open = vi.fn().mockResolvedValue("");
    expect(await openLogsFolder("/logs", async () => true, open)).toBeUndefined();
    expect(await openLogsFolder("/logs", async () => false, open)).toContain("まだありません");
    expect(open).toHaveBeenCalledOnce();
    open.mockResolvedValue("denied");
    expect(await openLogsFolder("/logs", async () => true, open)).toContain("denied");
  });
});
