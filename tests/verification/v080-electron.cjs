// メニューの全項目を1つずつ選び、画面・メニュー・設定の状態を v080-menu-baseline.json と比べる。
// 基準は V0.7.0 のソースで記録し、仕様で変えた箇所だけを記録し直した（差分は git の履歴で確かめられる）。
// そのあと、V0.8.0 で足した動作を1つずつ確かめる。ツールバーの部品を減らしても、メニューの結果が変わらないことを確かめる。
// Build first. node tests/verification/v080-electron.cjs [展開した実行ファイル] [--record]
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { choose, diagram, saveTargets, start, waitFor } = require("./v050-electron.cjs");

const BASELINE = join(__dirname, "v080-menu-baseline.json");
// 終了は v050-electron.cjs が確かめる。入力欄の文字の編集は、本物のクリップボードを使うので動かさない。
const cell = (name) => `click [data-cell-id="${name}"] .cell-rect`;
const PAPERS = ["A4:PORTRAIT", "A3:LANDSCAPE", "A3:PORTRAIT", "A2:LANDSCAPE", "A2:PORTRAIT", "A4:LANDSCAPE"].map((paper) => `paper:${paper}`);
const TOGGLES = ["toggleGrid", "toggleNavigator", "celltypeName", "emphasizeCellName", "statusSymbols", "signatureNames",
  "activeOnly", "toggleConnectionFocus", "colorByRegion", "toggleRegionOutlineMode", "toggleDiagnostics"];
const STEPS = [
  // 何も選んでいない状態。使えない項目は、選んでも何も起きない。
  "undo", "redo", "deleteCells", "alignTop", "alignLeft", "autoPlace", "celltypeDetails", "showDefinition", "showAllRegions",
  // 選択と編集
  cell("a1"), "copy", "paste", "undo", "redo", "undo", "cut", "undo", "deleteCells", "undo",
  cell("a1"), "celltypeDetails", "showDefinition", cell("locked"), "deleteCells", "autoPlace",
  "selectAll", "alignTop", "undo", "alignLeft", "undo", "autoPlace", "undo", "autoPlaceAll", "undo", "moveActiveToTop", "undo",
  "mode:newCell", "mode:select", "openCelltypes", "namespaceDetails:nX",
  // 検索
  "focusSearch", "type a", "searchNext", "searchNext", "searchPrev", "type ",
  // 表示
  "zoomIn", "zoomOut", "zoomOut", "zoomReset", "zoomTo:50", "zoomTo:100", "zoomTo:150", "zoomTo:200", "zoomTo:100",
  ...TOGGLES, ...TOGGLES,
  "click [data-cell-id=\"act\"] .port-symbol", "toggleConnectionFocus", "toggleConnectionFocus",
  "cellName:shorten", "cellName:hide", "emphasizeCellName", "cellName:show", "namespace:dot", "namespace:show",
  "toggleRegion:::rA", "toggleRegion:::rA::rB", "toggleRegion:::rA", "toggleRegion:::rA::rB", "toggleRegion:::nX", "showAllRegions",
  // 用紙
  ...PAPERS, "paper:A4:LANDSCAPE", "paper:A3:LANDSCAPE", "setDefaultPaper",
  // ファイルとツール
  "showSaveTargets", "openFileBrowser", "exportDiagram", "saveAs", "save", "showSaveTargets",
  "generate", "copyTecsgenCommand:powershell7", "copyTecsgenCommand:powershell5", "copyTecsgenCommand:cmd",
  "tecsgenSettings", "cdlFileList", "about", "openLogs",
  // 再起動後に残る表示設定を、既定と違う値にしておく。
  "celltypeName", "cellName:shorten", "statusSymbols", "namespace:dot", "colorByRegion", "activeOnly",
  "clear", "generate", "copyTecsgenCommand:cmd",
];

function fixture(directory) {
  const layout = (cells) => `\n__tool_info__("tecscde") ${JSON.stringify({ cell_list: cells })}`;
  const at = (x, y, region) => ({ location: [x, y, 36, 18], region });
  writeFileSync(join(directory, "main.cdl"), `signature sMain { void f(void); };
namespace nX { celltype tX { attr { int v = 1; }; }; };
celltype tMain { entry sMain eE; attr { int value = 1; }; };
[active] celltype tAct { call sMain cC; };
cell tMain a1 {};
namespace nX { cell nX::tX inNamespace {}; };
cell tMain aCellNameLongEnoughToBeShortened {};
region rA { cell tMain inA {}; region rB { cell nX::tX inner {}; }; };
cell tAct act { cC = a1.eE; };` + layout({
    a1: at(20, 60, "::"), inA: at(80, 70, "::rA"), inner: at(140, 95, "::rA::rB"), act: at(150, 40, "::"),
    "nX::inNamespace": at(80, 120, "::nX"), aCellNameLongEnoughToBeShortened: at(90, 20, "::"),
  }));
  mkdirSync(join(directory, "sys"));
  writeFileSync(join(directory, "sys", "locked.cdl"), "celltype tLocked { attr { int v = 1; }; };\ncell tLocked locked {};" + layout({ locked: at(30, 110, "::") }));
  const options = join(directory, "fixture.tecsgen-opts");
  writeFileSync(options, "-S sys sys/locked.cdl main.cdl");
  return options;
}

const MAIN_HELPERS = `
  globalThis.v080 = globalThis.v080 ?? { calls: [], clipboard: "" };
  const leaves = (items) => items.flatMap((item) => item.submenu ? leaves(item.submenu.items) : [item]);
  const items = leaves(electron.Menu.getApplicationMenu().items);
  const find = (id) => items.find((item) => id === "openLogs" ? item.label === "ログのフォルダを開く" : item.id === id);
`;

// 利用者のクリップボード・エクスプローラー・OS のダイアログには触れず、呼ばれたことだけを記録する。
const STUBS = `${MAIN_HELPERS}
  const log = (name, value) => v080.calls.push(name + (value === undefined ? "" : ": " + value));
  electron.clipboard.writeText = (text) => { v080.clipboard = text; log("clipboard.writeText", text); };
  electron.clipboard.readText = () => { log("clipboard.readText"); return v080.clipboard; };
  electron.shell.openPath = async (path) => { log("shell.openPath", path); return ""; };
  electron.dialog.showSaveDialog = async () => { log("showSaveDialog"); return { canceled: true, filePath: "" }; };
  electron.dialog.showOpenDialog = async () => { log("showOpenDialog"); return { canceled: true, filePaths: [] }; };
  electron.dialog.showMessageBox = async (...args) => { log("showMessageBox", args.at(-1).message); return { response: 0, checkboxChecked: false }; };
  return true;`;

const RENDERER_STATE = `(() => {
  const text = (id) => document.getElementById(id)?.textContent ?? "";
  return {
    texts: [...document.querySelectorAll("#canvas text")].map((e) => e.textContent).join("|"),
    canvas: ["width", "height"].map((name) => document.getElementById("canvas").getAttribute(name)) + document.getElementById("canvas").innerHTML,
    status: Object.fromEntries(["mode", "zoom", "region", "selection", "message", "diag", "file"].map((id) => [id, text("status-" + id)])),
    dialogs: [...document.querySelectorAll("dialog[open]")].map((dialog) => dialog.querySelector("h2")?.textContent ?? dialog.id)
      .concat(document.getElementById("export-dialog").hidden ? [] : ["export"]),
    focus: document.activeElement?.id ?? "",
    search: [text("search-count"), text("search-results")],
    navigator: !document.getElementById("navigator").hidden,
    diagnostics: document.getElementById("diagnostics-panel").hidden ? null : text("diagnostics-panel"),
    legends: [!document.getElementById("status-legend").hidden, ...["namespace-legend", "region-legend"].map((id) => document.getElementById(id).hidden ? "" : document.getElementById(id).innerHTML)],
    regions: text("region-filter-toggle"),
    saveTargets: document.querySelector("#save-plan-dialog p")?.textContent ?? "",
  };
})()`;

const CLOSE_DIALOGS = `(() => {
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  if (!document.getElementById("export-dialog").hidden) document.getElementById("export-cancel").click();
  document.getElementById("status-message").textContent = "";
  if (document.activeElement?.id !== "search-input") document.activeElement?.blur();
  return true;
})()`;

async function record(directory, options) {
  const settingsFile = join(directory, "tecscde-dt-el", "settings.json");
  const clean = (value) => JSON.parse(JSON.stringify(value).replaceAll(JSON.stringify(directory).slice(1, -1), "<dir>"));
  const results = [];
  let app = await start(directory, options);
  const read = async () => {
    const state = await app.evaluate(RENDERER_STATE);
    state.canvas = createHash("sha256").update(state.canvas).digest("hex").slice(0, 16);
    const main = await app.main(`${MAIN_HELPERS}
      return { calls: v080.calls, menu: items.filter((item) => item.id).map((item) =>
        (item.enabled ? "" : "-") + item.id + (item.checked ? " *" : "")) };`);
    return { ...state, ...main };
  };
  /** 続けて3回読んで変わらなければ、操作の結果が出そろったとみなす。 */
  const settled = async () => {
    let previous = "", same = 0;
    const state = await waitFor("State did not settle", async () => {
      const current = await read(), serialized = JSON.stringify(current);
      same = serialized === previous ? same + 1 : 0;
      previous = serialized;
      return same === 2 ? current : null;
    });
    // ファイルは落ち着いてから1回だけ読む。Windows では、読んでいる間の保存（置き換え）が EPERM で失敗する。
    const { lastSession: _session, ...settings } = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, "utf8")) : {};
    // 保存した CDL にはアプリの版が入る。基準を記録した 0.7.0 にそろえて比べる。
    const saved = readFileSync(join(directory, "main.cdl"), "utf8").replaceAll(`"${require("../../package.json").version}"`, '"0.7.0"');
    const file = createHash("sha256").update(saved.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>")).digest("hex").slice(0, 16);
    return clean({ ...state, settings, file });
  };
  const ready = async () => {
    await app.main("win.setContentSize(1200, 800);");
    await app.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 800, deviceScaleFactor: 1, mobile: false });
    await app.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await waitFor("Fixture did not load", async () => (await diagram(app).cells()).includes("locked"))
      .catch(async (error) => { throw new Error(`${error.message}\n${await app.evaluate('document.getElementById("diagnostics-panel").textContent')}`); });
    await app.main(STUBS);
  };
  try {
    await ready();
    results.push({ step: "start", state: await settled() });
    const all = results[0].state.menu.map((entry) => entry.replace(/^-| \*$/g, ""));
    assert.deepEqual(all.filter((id) => !STEPS.includes(id)), [], "動かしていないメニューの項目がある");
    for (const step of STEPS) {
      await app.main(`${MAIN_HELPERS} v080.calls.length = 0;`);
      if (step.startsWith("click ")) await diagram(app).click(step.slice(6));
      else if (step.startsWith("type ")) {
        await app.evaluate(`(() => { const input = document.getElementById("search-input"); input.value = ${JSON.stringify(step.slice(5))};
          input.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      } else {
        assert.equal(await app.main(`${MAIN_HELPERS} const item = find(${JSON.stringify(step)}); item?.click({}, win, win.webContents); return !!item;`),
          true, `メニューに項目がない: ${step}`);
      }
      results.push({ step, state: await settled() });
      await app.evaluate(CLOSE_DIALOGS);
      // 検索欄にフォーカスがあると、編集の項目が文字に働くので、検索の手順のあとで外す。
      if (step === "type ") await app.evaluate("document.activeElement.blur(); true");
    }
    await app.stop();
    app = await start(directory, options);
    await ready();
    results.push({ step: "restart", state: await settled() });
    return results;
  } finally {
    await app.stop();
  }
}

/** 変わった値だけを `項目: 前 → 後` で返す。 */
function differences(before, after, path = "") {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (Array.isArray(before) && Array.isArray(after)) {
    const removed = before.filter((value) => !after.includes(value)), added = after.filter((value) => !before.includes(value));
    return [`${path}: ${JSON.stringify(removed)} → ${JSON.stringify(added)}`];
  }
  if (before && after && typeof before === "object" && typeof after === "object") {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => differences(before[key], after[key], path ? `${path}.${key}` : key));
  }
  return [`${path}: ${JSON.stringify(before)} → ${JSON.stringify(after)}`];
}

/** 2C.9.3: 操作を止めるダイアログの間は、どこにフォーカスがあっても、キーで図が変わらない。 */
async function verifyModalKeys(directory) {
  mkdirSync(directory);
  const options = fixture(directory);
  const reference = join(directory, "reference.cdl");
  writeFileSync(reference, "celltype tRef { attr { int v = 1; }; };\ncell tRef refCell {};");
  // 「蛇」は Shift_JIS で 0x8E 0xD6。保存すると UTF-8 に変わる。
  const main = join(directory, "main.cdl");
  writeFileSync(main, Buffer.concat([Buffer.from([0x2f, 0x2f, 0x20, 0x8e, 0xd6, 0x0a]), readFileSync(main)]));
  const app = await start(directory, options);
  const key = async (name, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ["rawKeyDown", "keyUp"]) await app.send("Input.dispatchKeyEvent", { type, key: name, code, windowsVirtualKeyCode, modifiers });
  };
  const blur = () => app.evaluate("document.activeElement.blur(); document.activeElement === document.body");
  const unchanged = async (phase) => {
    const before = await diagram(app).cells();
    for (const focused of [true, false]) {
      if (!focused) await blur();
      await key("Delete", "Delete", 46); await key("z", "KeyZ", 90, 2); await key("x", "KeyX", 88, 2);
      assert.deepEqual(await diagram(app).cells(), before, `${phase}, focus in the dialog: ${focused}`);
    }
  };
  const encoding = () => app.evaluate('document.getElementById("status-encoding").textContent');
  try {
    await waitFor("Fixture did not load", async () => (await diagram(app).cells()).includes("locked"));
    await app.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await app.main(STUBS);
    assert.equal(await encoding(), "");
    await diagram(app).click('[data-cell-id="inA"] .cell-rect');
    await choose(app, "deleteCells");
    await waitFor("No conversion notice", async () => await encoding() === "UTF-8 に変換あり");
    assert.match(await saveTargets(app), /UTF-8 に変換して保存 → main\.cdl（Shift_JIS）/);
    await diagram(app).click('[data-cell-id="a1"] .cell-rect');
    await choose(app, "showSaveTargets");
    await waitFor("Save plan dialog did not open", () => app.evaluate('!!document.querySelector("#save-plan-dialog:modal")'));
    await unchanged("save plan");
    await key("Escape", "Escape", 27);
    await waitFor("Escape did not close the dialog", () => app.evaluate('!document.querySelector("#save-plan-dialog")'));

    await app.main(`electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(directory)}] });`);
    await choose(app, "openFileBrowser");
    await app.evaluate('document.querySelector("[data-action=chooseFolder]").click(); true');
    await waitFor("Reference not listed", () => app.evaluate('!!document.querySelector(\'#file-browser [data-path$="reference.cdl"]\')'));
    await app.evaluate(`document.querySelector('#file-browser [data-path$="reference.cdl"]').dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })); true`);
    await waitFor("Reference not loaded", async () => (await diagram(app).cells()).includes("refCell"));
    await app.evaluate('document.querySelector("#file-browser").closest("dialog").close(); true');
    await diagram(app).click('[data-cell-id="refCell"] .cell-rect');
    await choose(app, "deleteCells");
    await diagram(app).click('[data-cell-id="a1"] .cell-rect');
    await app.evaluate('document.querySelector("[data-remove-reference]").click(); true');
    await waitFor("No confirmation", () => app.evaluate('!!document.querySelector("dialog[data-reference-removal]:modal")'));
    await unchanged("reference removal");
    await app.evaluate('document.querySelector("dialog[data-reference-removal] [value=cancel]").click(); true');
    await key("z", "KeyZ", 90, 2);
    await waitFor("Undo does not work after the dialog", async () => (await diagram(app).cells()).includes("refCell"));
    console.log("PASS: keys do not change the diagram while a modal dialog is open; conversion notice");
  } finally {
    await app.stop();
  }
}

/** CDL ファイル一覧の作成（`stage3-electron-smoke.mjs` から移した）。7G.6。 */
async function verifyCdlFileList(directory) {
  mkdirSync(directory);
  const options = fixture(directory);
  const tree = join(directory, "tree");
  mkdirSync(join(tree, "child"), { recursive: true });
  for (const [path, text] of [["b.cdl", "// b\nsignature sB { void f(void); };\nregion rB {\n  [allocator(eA.f.x = cA.g)]\n  cell tA InB { };\n};\n"], ["a.CDL", "// a\n[active]\ncelltype tA { attr { int v = 1; }; };\ncell = ;\n"], [join("child", "Child.CDL"), "// child\n"],
    ["_ROOT_CDL_FILES.txt", "V0.7.0 root list\n"]]) writeFileSync(join(tree, path), text);
  const read = (...path) => readFileSync(join(tree, ...path), "utf8");
  const app = await start(directory, options);
  const status = (text) => waitFor(`CDL list status: ${text}`, () => app.evaluate(
    `document.querySelector(".cdl-file-list-section [role=status]").textContent.includes(${JSON.stringify(text)})`));
  /** 一覧を作る。上書きの確認が出たら `response` で答え、確認の内容を返す。 */
  const generate = async (text, response = 1) => {
    await app.main(`v080.boxes = []; electron.dialog.showMessageBox = async (...args) => { v080.boxes.push(args.at(-1)); return { response: ${response} }; };`);
    await app.evaluate('document.querySelector(".cdl-file-list-section [role=status]").textContent = ""; document.querySelector("[data-list-action=generate]").click(); true');
    await status(text);
    return app.main("return v080.boxes;");
  };
  try {
    await waitFor("Fixture did not load", async () => (await diagram(app).cells()).includes("locked"));
    await app.main(STUBS);
    await app.main(`electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(tree)}] });`);
    await choose(app, "cdlFileList");
    await waitFor("CDL list section did not open", () => app.evaluate('!!document.querySelector("dialog[open] #cdl-list-root")'));
    await app.evaluate('document.querySelector("[data-list-action=browse]").click(); true');
    await waitFor("Folder not chosen", () => app.evaluate(`document.querySelector("#cdl-list-root").value === ${JSON.stringify(tree)}`));
    assert.deepEqual(await generate("子一覧: 2件"), []);
    assert.equal(read("_CDL_FILES.txt"), "a.CDL\nb.cdl\n");
    assert.equal(read("child", "_CDL_FILES.txt"), "Child.CDL\n");
    const root = read("_ROOT_CDL_FILES.tsv");
    for (const [index, line] of root.trimEnd().split("\n").entries()) {
      const [number, timestamp, md5, path] = line.split("\t");
      assert.deepEqual([number, path], [String(index + 1), join(tree, index === 0 ? "" : "child", "_CDL_FILES.txt")]);
      assert.equal(md5, createHash("md5").update(readFileSync(path)).digest("hex"));
      assert.equal(Date.parse(timestamp), Math.floor(statSync(path).mtimeMs / 1000) * 1000);
    }
    // 索引を番号からたどった CDL の、その行に定義がある（外部仕様5.3.z項目2）。
    const definitions = read("_TECS_DEF.tsv").trimEnd().split("\n").map((line) => line.split("\t"));
    assert.deepEqual(definitions.map((columns) => columns.slice(0, 4)),
      [["signature", "sB", "1-2", "2"], ["celltype", "tA", "1-1", "2"], ["cell", "rB::InB", "1-2", "4"]]);
    const starts = definitions.map(([, , ref, line, md5]) => {
      const [list, position] = ref.split("-");
      const listPath = root.split("\n")[list - 1].split("\t")[3];
      const bytes = readFileSync(join(dirname(listPath), readFileSync(listPath, "utf8").split("\n")[position - 1]));
      assert.equal(md5, createHash("md5").update(bytes).digest("hex"));
      return bytes.toString("utf8").split("\n")[line - 1].trim();
    });
    assert.deepEqual(starts, ["signature sB { void f(void); };", "[active]", "[allocator(eA.f.x = cA.g)]"]);
    await status("a.CDL（構文エラー）");
    // 更新日時だけが変わっても、確認は出ず、書き込みもしない。
    utimesSync(join(tree, "_CDL_FILES.txt"), new Date(0), new Date(0));
    assert.deepEqual(await generate("変更なしの一覧: 4件"), []);
    assert.equal(read("_ROOT_CDL_FILES.tsv"), root);

    writeFileSync(join(tree, "_CDL_FILES.txt"), "keep this existing list\n");
    const boxes = await generate("キャンセル");
    assert.equal(boxes.length, 1);
    assert.deepEqual([boxes[0].defaultId, boxes[0].cancelId], [1, 1]);
    assert.deepEqual([read("_CDL_FILES.txt"), read("_ROOT_CDL_FILES.tsv")], ["keep this existing list\n", root]);
    assert.equal((await generate("子一覧: 2件", 0)).length, 1);
    assert.equal(read("_CDL_FILES.txt"), "a.CDL\nb.cdl\n");

    // 一覧にないファイルは、import の探索で見つからない。
    writeFileSync(join(tree, "hidden.cdl"), "// hidden\n");
    assert.equal(read("_ROOT_CDL_FILES.txt"), "V0.7.0 root list\n");
    const found = await app.evaluate(`window.tecscde.file.resolveImports(${JSON.stringify(join(directory, "main.cdl"))},
      ["a.CDL", "hidden.cdl", "child/Child.CDL"].map((specifier) => ({ kind: "import", specifier })),
      { importPaths: [${JSON.stringify(tree)}], systemDirs: [${JSON.stringify(tree)}] })`);
    assert.deepEqual(found.map((item) => item.content ?? item.error), [read("a.CDL"), "not-found", "// child\n"]);
    console.log("PASS: CDL file lists are written, confirmed before overwriting, and used by import");
  } finally {
    await app.stop();
  }
}

async function run() {
  // tecsgen は環境によって有無が違うので、見つからない状態にそろえる。
  process.env.PATH = process.platform === "win32" ? join(process.env.SystemRoot, "System32") : "/usr/bin:/bin";
  const directory = mkdtempSync(join(tmpdir(), "tecscde-v080-"));
  try {
    const results = await record(directory, fixture(directory));
    // 手順ごとに、直前から変わった値だけを残す（全部を残すと大きく、差分が読めない）。
    const steps = results.map(({ step, state }, index) => ({ step, changes: index === 0 ? state : differences(results[index - 1].state, state) }));
    if (!process.argv.includes("--record")) {
      await verifyModalKeys(join(directory, "modal-keys"));
      await verifyCdlFileList(join(directory, "cdl-list"));
    }
    if (process.argv.includes("--record")) {
      writeFileSync(BASELINE, JSON.stringify(steps, null, 1) + "\n");
      console.log(`RECORDED: ${steps.length} steps`);
      return;
    }
    const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
    const failed = steps.flatMap((actual, index) => {
      const expected = baseline[index];
      return JSON.stringify(actual) === JSON.stringify(expected) ? [] : [{ index, expected, actual }];
    });
    for (const failure of failed.slice(0, 20)) console.error("DIFF " + JSON.stringify(failure, null, 1));
    assert.equal(failed.length, 0, `${failed.length} steps differ from the baseline`);
    assert.equal(steps.length, baseline.length);
    console.log(`PASS: ${steps.length} menu steps match the baseline`);
  } finally {
    await delay(200);
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
