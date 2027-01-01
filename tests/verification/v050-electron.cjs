// Build first. Pass a packaged executable to run the same checks on an installation.
const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

async function waitFor(description, probe) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const result = await probe();
    if (result) return result;
    await delay(100);
  }
  throw new Error(description);
}

async function start(directory, optionsFile) {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  const packaged = process.argv.slice(2).find((value) => !value.startsWith("--"));
  const exe = packaged ? resolve(packaged) : require("electron");
  const entry = packaged ? [] : [resolve(__dirname, "../..")];
  const arguments_ = [...entry, "--remote-debugging-port=" + port, "--inspect=127.0.0.1:0",
    "--user-data-dir=" + join(directory, "profile")];
  if (optionsFile) arguments_.push(optionsFile);
  const child = spawn(exe, arguments_, {
    env: { ...process.env, LOCALAPPDATA: directory }, stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = new Promise((done) => {
    child.once("error", () => done(false));
    child.once("exit", (code) => done(code === 0));
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-32000); });
  const sockets = [];
  const stop = async () => {
    for (const socket of sockets) socket.close();
    if (child.exitCode === null) child.kill();
    await exited;
  };
  try {
    const page = await waitFor("Electron renderer unavailable", async () => {
      const entries = await fetch(`http://127.0.0.1:${port}/json/list`).then((response) => response.json()).catch(() => []);
      return entries.find((entry) => entry.url.endsWith("/index.html"));
    });
    async function connect(url) {
      const socket = new WebSocket(url);
      sockets.push(socket);
      await once(socket, "open");
      let id = 0;
      function send(method, params = {}) {
        const requestId = ++id;
        return new Promise((done, reject) => {
          const timeout = setTimeout(() => {
            socket.removeEventListener("message", receive);
            reject(new Error(`Timed out: ${method}`));
          }, 5000);
          function receive(event) {
            const response = JSON.parse(event.data);
            if (response.id !== requestId) return;
            clearTimeout(timeout);
            socket.removeEventListener("message", receive);
            if (response.error) reject(new Error(response.error.message));
            else done(response.result);
          }
          socket.addEventListener("message", receive);
          socket.send(JSON.stringify({ id: requestId, method, params }));
        });
      }
      return {
        send, disconnect: () => socket.close(),
        async evaluate(expression) {
          const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
          if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description);
          return response.result.value;
        },
      };
    }
    const renderer = await connect(page.webSocketDebuggerUrl);
    const inspector = await waitFor("Electron main inspector unavailable",
      () => stderr.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1]);
    const main = await connect(inspector);
    const mainExpression = `
      const electron = process.getBuiltinModule("node:module").createRequire(process.execPath)("electron");
      const win = electron.BrowserWindow.getAllWindows()[0];
    `;
    return { ...renderer, exited, stop, disconnectMain: main.disconnect,
      main: (body) => main.evaluate(`(() => {${mainExpression}${body}})()`) };
  } catch (error) {
    await stop();
    throw error;
  }
}

function fixture(directory) {
  mkdirSync(join(directory, "sys"));
  const source = (text, cell, x) => text + "\n__tool_info__(\"tecscde\") " +
    JSON.stringify({ cell_list: { [cell]: { location: [x, 35, 36, 18], region: "::" } } });
  const main = join(directory, "main.cdl");
  const reference = join(directory, "ref.cdl");
  const readOnly = join(directory, "sys", "readonly.cdl");
  writeFileSync(main, source("celltype tMain { attr { int value; }; };\ncell tMain mainCell { value = 1; };", "mainCell", 35));
  writeFileSync(reference, source("celltype tRef { attr { int value; }; };\ncell tRef refCell { value = 2; };", "refCell", 92));
  writeFileSync(readOnly, source("cell tRef readOnlyCell {};", "readOnlyCell", 149));
  const options = join(directory, "fixture.tecsgen-opts");
  writeFileSync(options, "-S sys ref.cdl sys/readonly.cdl main.cdl");
  return { main, reference, readOnly, options };
}

function diagram(app) {
  const evaluate = app.evaluate;
  return {
    cells: () => evaluate('Array.from(document.querySelectorAll("g[data-cell-id]"), item => item.dataset.cellId).sort()'),
    click: async (selector, xFraction = 0.5, yFraction = 0.5) => {
      const point = await evaluate(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        element.scrollIntoView({ block: "nearest", inline: "nearest" });
        const bounds = element.getBoundingClientRect();
        const x = Math.floor(bounds.x + bounds.width * ${xFraction});
        const y = Math.floor(bounds.y + bounds.height * ${yFraction});
        const top = document.elementFromPoint(x, y);
        return { x, y, reachable: element.contains(top) || !!top?.closest("g[data-cell-id]")?.contains(element),
          covering: top?.outerHTML.slice(0, 140) };
      })()`);
      assert.ok(point.reachable, `${selector} is covered by ${point.covering}`);
      const mouse = { x: point.x, y: point.y, button: "left", clickCount: 1 };
      await app.send("Input.dispatchMouseEvent", { type: "mousePressed", ...mouse });
      await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...mouse });
    },
  };
}

/** メニューの項目を選ぶ（V0.8.0 から、操作の入口はメニュー）。項目の状態は画面から遅れて届くので、選べるようになるまで待つ。 */
async function choose(app, id) {
  await waitFor(`メニューの項目を選べない: ${id}`, () => app.main(`const item = electron.Menu.getApplicationMenu().getMenuItemById(${JSON.stringify(id)});
    if (item?.enabled) item.click({}, win, win.webContents); return item?.enabled === true;`));
}

/** メニューの項目が無効になるのを待つ。 */
async function waitDisabled(app, id) {
  await waitFor(`メニューの項目が無効にならない: ${id}`,
    () => app.main(`return electron.Menu.getApplicationMenu().getMenuItemById(${JSON.stringify(id)})?.enabled === false;`));
}

/** メニューの操作は画面へ遅れて届くので、セルの一覧がそろうまで待つ。 */
async function waitCells(app, expected) {
  await waitFor(`セルの一覧が ${expected} にならない`, async () => JSON.stringify(await diagram(app).cells()) === JSON.stringify(expected));
}

/** 保存先の確認のダイアログを開き、内容を読んで閉じる。 */
async function saveTargets(app) {
  await choose(app, "showSaveTargets");
  const text = await waitFor("Save plan dialog did not open", () => app.evaluate('document.querySelector("#save-plan-dialog p")?.textContent'));
  await app.evaluate('document.querySelector("#save-plan-dialog button").click(); true');
  await waitFor("Save plan dialog did not close", () => app.evaluate('!document.querySelector("#save-plan-dialog")'));
  return text;
}

async function verifyDialog(app, click) {
  const sizes = [];
  await app.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const height of [730, 340]) {
    await app.main(`win.setContentSize(1200, ${height}); win.focus();`);
    await app.send("Emulation.setDeviceMetricsOverride", { width: 1200, height, deviceScaleFactor: 1, mobile: false });
    await waitFor("Electron viewport did not resize", () => app.evaluate(`innerHeight === ${height}`));
    await choose(app, "about");
    const measurements = await waitFor("Information dialog did not open", () => app.evaluate(`(() => {
      const dialog = document.querySelector("#information-dialog");
      if (!dialog.open) return null;
      const body = dialog.querySelector(".information-body");
      const close = dialog.querySelector(".information-footer button");
      const samples = [0, 0.5, 1].map(fraction => {
        body.scrollTop = (body.scrollHeight - body.clientHeight) * fraction;
        const bounds = close.getBoundingClientRect();
        return {
          scrollTop: body.scrollTop,
          clickable: document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2) === close,
        };
      });
      const version = document.querySelector("#information-version").textContent;
      if (!version.includes("バージョン: ${require("../../package.json").version}")) return null;
      return { viewport: [innerWidth, innerHeight], samples, version };
    })()`));
    assert.ok(measurements.samples[1].scrollTop > 0);
    assert.ok(measurements.samples[2].scrollTop > measurements.samples[1].scrollTop);
    assert.ok(measurements.samples.every(({ clickable }) => clickable));
    const expectedCommit = process.env.TECSCDE_V050_TEST_COMMIT;
    if (expectedCommit) assert.ok(measurements.version.includes("Commit: " + expectedCommit));
    sizes.push(measurements.viewport);
    if (height === 730) {
      await click(".information-footer button");
    } else {
      assert.equal(await app.evaluate(`(() => {
        const button = document.querySelector(".information-footer button");
        button.focus();
        return document.activeElement === button;
      })()`), true);
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
      await app.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key });
      await app.send("Input.dispatchKeyEvent", { type: "char", text: "\r", ...key });
      await app.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    }
    await waitFor(`Information dialog did not close at ${height}px`,
      () => app.evaluate('!document.querySelector("#information-dialog").open'));
  }
  await app.send("Emulation.clearDeviceMetricsOverride");
  console.log("PASS: information dialog, viewport " + JSON.stringify(sizes));
}

async function verify(directory) {
  const { main, reference, readOnly, options } = fixture(directory);
  const unchanged = [main, readOnly].map((path) => [readFileSync(path, "utf8"), statSync(path).mtimeMs]);
  let app = await start(directory, options);
  try {
    let { cells, click } = diagram(app);
    await waitFor("CDL fixture did not load", async () => (await cells()).length === 3).catch(async (error) => {
      throw new Error(`${error.message}: ${JSON.stringify(await cells())}\n` + await app.evaluate(
        'document.querySelector("#diagnostics-panel").textContent'), { cause: error });
    });
    await verifyDialog(app, click);
    await app.main("win.setContentSize(1200, 730);");
    const selectionText = () => app.evaluate('document.querySelector("#status-selection").textContent');
    await click('[data-cell-id="readOnlyCell"] .cell-rect');
    assert.match(await selectionText(), /readonly\.cdl.*閲覧専用/);
    await waitDisabled(app, "deleteCells");
    const selectAll = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 };
    await app.send("Input.dispatchKeyEvent", { type: "keyDown", ...selectAll });
    await app.send("Input.dispatchKeyEvent", { type: "keyUp", ...selectAll });
    assert.match(await selectionText(), /削除対象 2 件、対象外 1 件/);
    await click("#canvas-scroll", 0.15, 0.6);
    assert.equal(await selectionText(), "");
    await click('[data-cell-id="refCell"] .cell-rect');
    assert.match(await selectionText(), /ref\.cdl.*編集可/);
    await choose(app, "deleteCells");
    await waitCells(app, ["mainCell", "readOnlyCell"]);
    await choose(app, "undo");
    await waitCells(app, ["mainCell", "readOnlyCell", "refCell"]);
    await choose(app, "redo");
    await waitCells(app, ["mainCell", "readOnlyCell"]);
    const targets = () => saveTargets(app);
    await waitFor("Save target not displayed", async () => (await targets()).includes("ref.cdl"));
    assert.doesNotMatch(await targets(), /main\.cdl|readonly\.cdl/);
    await choose(app, "save");
    await waitFor("Reference CDL was not saved", () => !readFileSync(reference, "utf8").includes("cell tRef refCell"))
      .catch(async (error) => {
        throw new Error(error.message + "\n" + await app.evaluate(
          'document.querySelector("#diagnostics-panel").textContent'), { cause: error });
      });
    await waitFor("Saved reference is still listed", async () => (await targets()).includes("変更のあるファイルはありません"));
    assert.deepEqual([main, readOnly].map((path) => [readFileSync(path, "utf8"), statSync(path).mtimeMs]), unchanged);
    await choose(app, "clear");
    await waitCells(app, ["readOnlyCell"]);
    await waitFor("Unnamed primary has no prompt", async () => (await targets()).includes("保存先を指定"));
    await app.evaluate("setTimeout(() => window.close(), 20); true");
    app.disconnectMain();
    assert.equal(await Promise.race([app.exited, delay(7000, false)]), true);
    app = await start(directory);
    ({ cells } = diagram(app));
    await waitFor("Session was not restored", async () => (await cells()).length > 0);
    assert.deepEqual(await cells(), ["readOnlyCell"]);
    await waitDisabled(app, "generate");
    console.log("PASS: selection, deletion, undo/redo, reference save, unchanged files, new document, session reload");
  } finally {
    await app.stop();
  }
}

async function verifyClose(directory, useMenu, nativeTitleBar = false) {
  const options = join(directory, "fixture.tecsgen-opts");
  const requestClose = useMenu ? `
    const exit = electron.Menu.getApplicationMenu().items.find(item => item.label === "ファイル").submenu.items.find(item => item.label === "終了");
    if (!exit) throw new Error("Missing File → Exit");
    exit.click({}, win, win.webContents);
  ` : "win.close();";
  for (const dirty of [false, true]) {
    const app = await start(directory, options);
    try {
      const nativeClose = nativeTitleBar && !useMenu;
      const handle = nativeClose ? await app.main("return win.getNativeWindowHandle().readBigUInt64LE().toString();") : undefined;
      const closeFromTitleBar = () => {
        // WM_SYSCOMMAND/SC_CLOSE follows the Windows title-bar close path.
        const command = `$ProgressPreference = 'SilentlyContinue'
          Add-Type -Name Native -Namespace Test -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);'
          if (-not [Test.Native]::PostMessage([IntPtr]${handle}, 0x112, [IntPtr]0xF060, [IntPtr]::Zero)) { exit 1 }`;
        execFileSync("powershell.exe", ["-NoProfile", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { windowsHide: true });
      };
      const { cells, click } = diagram(app);
      await waitFor("Close fixture did not load", async () => (await cells()).includes("mainCell"));
      if (dirty) {
        await click('[data-cell-id="mainCell"] .cell-rect');
        await app.evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }))');
        assert.equal(await app.evaluate('document.querySelector("#status-file").classList.contains("dirty")'), true);
      }
      await app.main(`
        globalThis.closeConfirmations = [];
        electron.dialog.showMessageBox = async (_owner, options) => {
          closeConfirmations.push({ message: options.message, defaultId: options.defaultId, cancelId: options.cancelId });
          return { response: closeConfirmations.length === 1 ? 1 : 0, checkboxChecked: false };
        };
      `);
      if (process.argv[3] === "--baseline-close") {
        assert.equal(await app.main("return electron.Menu.getApplicationMenu()"), null);
      }
      if (dirty) {
        if (nativeClose) closeFromTitleBar();
        else await app.main(requestClose);
        const prompts = await waitFor("Missing unsaved changes prompt", async () => {
          const prompts = await app.main("return closeConfirmations");
          return prompts.length ? prompts : null;
        });
        assert.deepEqual(prompts, [{ message: "未保存の変更があります", defaultId: 1, cancelId: 1 }]);
        assert.equal(await app.evaluate('document.querySelector("#status-file").classList.contains("dirty")'), true);
      } else {
        await app.main(`
          electron.dialog.showMessageBox = () => { throw new Error("Unexpected confirmation for a clean document"); };
        `);
      }
      if (nativeClose) {
        app.disconnectMain();
        closeFromTitleBar();
      } else {
        await app.main(`setTimeout(() => { ${requestClose} }, 100);`);
        app.disconnectMain();
      }
      assert.equal(await Promise.race([app.exited, delay(7000, false)]), true);
    } finally {
      await app.stop();
    }
  }
  const route = useMenu ? "File → Exit" : nativeTitleBar ? "Windows title-bar close" : "BrowserWindow.close";
  console.log(`PASS: ${route}, clean exit, cancel and discard`);
}

async function verifyV060(directory) {
  const { main, reference, options } = fixture(directory);
  writeFileSync(main, readFileSync(main, "utf8").replace("celltype tMain {", "signature sEmpty {}; celltype tMain { entry sEmpty eMain;"));
  writeFileSync(reference, readFileSync(reference, "utf8").replace("celltype tRef {", "celltype tRef { [optional] call sEmpty cMain;")
    .replace("value = 2;", "value = 2; cMain = mainCell.eMain;"));
  const extra = join(directory, "extra.cdl");
  const importer = join(directory, "importer.cdl");
  const original = "celltype tExtra { attr { int value; }; }; cell tExtra Extra { value = 1; };";
  writeFileSync(extra, original);
  writeFileSync(importer, 'import("extra.cdl");');
  let app = await start(directory, options);
  const press = (selector) => app.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
  const cells = () => diagram(app).cells();
  const displayed = (selector) => app.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
  const addReference = (name) => app.evaluate(`Array.from(document.querySelectorAll("#file-browser [data-path]")).find(
    (row) => row.dataset.path.endsWith(${JSON.stringify(name)})).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true })); true`);
  const openFileBrowser = async () => {
    await choose(app, "openFileBrowser");
    await waitFor("file browser did not open", () => displayed("dialog[open] #file-browser"));
  };
  const closeFileBrowser = () => app.evaluate('document.querySelector("#file-browser").closest("dialog").close(); true');
  const assertClean = async (phase) => {
    const dirty = await app.evaluate('document.querySelector("#status-file").classList.contains("dirty")');
    assert.equal(dirty, false, dirty ? `${phase}: ${await saveTargets(app)}` : "");
  };
  try {
    await waitFor("V0.6.0 fixture did not load", async () => (await cells()).includes("mainCell"));
    await assertClean("loaded fixture");
    await app.send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 730, deviceScaleFactor: 1, mobile: false });
    await assertClean("resized window");
    await diagram(app).click('[data-cell-id="mainCell"] .cell-rect');
    await assertClean("selected main cell");
    await press("#property-panel [data-show-definition]");
    const verifyCentered = async (title) => {
      const position = await waitFor(title, () => app.evaluate(`(() => {
        const dialog = document.querySelector(".definition-file-window");
        if (!dialog.open || !dialog.querySelector("pre").textContent || dialog.querySelector("h2").textContent !== ${JSON.stringify(title)}) return null;
        const { x, y, width, height } = dialog.getBoundingClientRect();
        return [x + width / 2 - innerWidth / 2, y + height / 2 - innerHeight / 2];
      })()`));
      assert.ok(position.every(offset => Math.abs(offset) < 2), JSON.stringify(position));
      await press("[data-close-definition]");
    };
    await verifyCentered("セル定義ファイルウィンドウ");
    await assertClean("cell dialog");
    await choose(app, "openCelltypes");
    await waitFor("celltype list did not open", () => displayed("dialog[open] [data-celltype-details=tMain]"));
    await press("[data-celltype-details=tMain]");
    await press("#celltype-details-dialog [data-show-definition]");
    await verifyCentered("セルタイプ定義ファイルウィンドウ");
    await assertClean("definition dialogs");
    console.log("PASS F1: both definition dialogs centered after source load");

    await waitFor("Read-only badge unavailable", () => displayed('[data-cell-id="readOnlyCell"] .cell-status-badges'));
    await choose(app, "statusSymbols");
    await waitFor("badges still shown", async () => !await displayed("#canvas .cell-status-badges"));
    await choose(app, "statusSymbols");
    await waitFor("badges not shown again", () => displayed('[data-cell-id="readOnlyCell"] .cell-status-badges'));
    await assertClean("status toggle");
    console.log("PASS F2: toggling state badges on the canvas");

    const entry = await app.evaluate(`(() => {
      const port = document.querySelector('[data-cell-id="mainCell"] .port-symbol-eport');
      const join = document.querySelector('[data-join-id="refCell.cMain"] .join-line');
      const { e, f } = port.parentElement.transform.baseVal.getItem(0).matrix;
      const end = join.points.getItem(join.points.numberOfItems - 1);
      return { fill: getComputedStyle(port).fill, endpointDistance: Math.hypot(end.x - e, end.y - f) };
    })()`);
    assert.equal(entry.fill, "rgb(51, 51, 51)");
    assert.ok(entry.endpointDistance < 0.01);
    console.log("PASS F3: filled entry port and its existing connection");

    for (const percent of [125, 75]) {
      await app.evaluate(`(() => {
        const slider = document.querySelector("#zoom-slider");
        slider.value = "${percent}";
        slider.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`);
      assert.match(await app.evaluate('document.querySelector("#status-zoom").textContent'), new RegExp(percent + "%"));
    }
    console.log("PASS F7 #1: zoom status follows zoom in and out");

    await app.main(`electron.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(directory)}] });`);
    await openFileBrowser();
    await press("[data-action=chooseFolder]");
    await waitFor("extra CDL not listed", () => displayed('#file-browser [data-path$="extra.cdl"]'));
    await assertClean("before addition");
    await addReference("extra.cdl");
    await waitFor("extra CDL not loaded", async () => (await cells()).includes("Extra"));
    await assertClean("addition");
    await app.evaluate(`(() => {
      const input = document.querySelector("#search-input");
      input.value = "Extra";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()`);
    await waitFor("extra CDL missing from search", () => app.evaluate('document.querySelector("#search-results").textContent.includes("Extra")'));
    await closeFileBrowser();
    await diagram(app).click('[data-cell-id="Extra"] .cell-rect');
    await choose(app, "deleteCells");
    await waitFor("Extra not deleted", async () => !(await cells()).includes("Extra"));
    await openFileBrowser();
    await press("[data-remove-reference]");
    await press('dialog[open][data-reference-removal] [value=cancel]');
    await waitFor("cancel did not close the prompt", async () => !await displayed('dialog[open][data-reference-removal] [value=cancel]'));
    assert.equal(await displayed("[data-remove-reference]"), true);
    await press("[data-remove-reference]");
    await press('dialog[open][data-reference-removal] [value=discard]');
    await waitFor("extra CDL not removed", async () => !await displayed("[data-remove-reference]")).catch(async (error) => {
      throw new Error(error.message + ": " + await app.evaluate(`JSON.stringify({
        status: document.querySelector("#status-message").textContent,
        diagnostics: document.querySelector("#diagnostics-panel").textContent,
        dialogs: Array.from(document.querySelectorAll("dialog[open]"), dialog => dialog.textContent)
      })`), { cause: error });
    });
    assert.equal(readFileSync(extra, "utf8"), original);
    assert.equal(await app.evaluate('document.querySelector("#search-results").textContent.includes("Extra")'), false);
    await assertClean("removal after discard");
    await app.main("setTimeout(() => win.close(), 100);");
    app.disconnectMain();
    assert.equal(await Promise.race([app.exited, delay(7000, false)]), true);
    app = await start(directory);
    await waitFor("primary not restored", async () => (await cells()).includes("mainCell"));
    assert.equal((await cells()).includes("Extra"), false);
    await openFileBrowser();
    await waitFor("file browser root not restored", () => displayed('#file-browser [data-path$="extra.cdl"]'));
    await addReference("extra.cdl");
    await waitFor("extra CDL not re-added", async () => (await cells()).includes("Extra"));
    await closeFileBrowser();
    await diagram(app).click('[data-cell-id="Extra"] .cell-rect');
    await choose(app, "deleteCells");
    await waitFor("Extra not deleted", async () => !(await cells()).includes("Extra"));
    await openFileBrowser();
    await press("[data-remove-reference]");
    await press('dialog[open][data-reference-removal] [value=save]');
    await waitFor("extra CDL not saved and removed", async () => !await displayed("[data-remove-reference]"));
    assert.doesNotMatch(readFileSync(extra, "utf8"), /cell tExtra Extra/);
    writeFileSync(extra, original);
    await addReference("importer.cdl");
    await waitFor("imported cell not loaded", async () => (await cells()).includes("Extra"));
    await addReference("extra.cdl");
    const extraRemove = '[data-remove-reference$="extra.cdl"]';
    await waitFor("imported CDL not listed as a direct reference", () => displayed(extraRemove));
    await press(extraRemove);
    await waitFor("direct reference not removed", async () => !await displayed(extraRemove));
    assert.ok((await cells()).includes("Extra"));
    await press('[data-remove-reference$="importer.cdl"]');
    await waitFor("orphaned import still loaded", async () => !(await cells()).includes("Extra"));
    assert.equal(readFileSync(extra, "utf8"), original);
    console.log("PASS F4: add, search, cancel, discard, restore, re-add, save, remove, retain reachable import");
  } finally {
    await app.stop();
  }
}

async function verifyPartialSave(directory) {
  mkdirSync(directory);
  const { main, reference, options } = fixture(directory);
  const app = await start(directory, options);
  try {
    const { cells } = diagram(app);
    await waitFor("Partial save fixture did not load", async () => (await cells()).length === 3);
    await app.evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true }))');
    await choose(app, "deleteCells");
    await waitCells(app, ["readOnlyCell"]);
    const backup = reference + ".backup";
    renameSync(reference, backup);
    mkdirSync(reference);
    await choose(app, "save");
    const diagnostic = await waitFor("Partial save was not reported", async () => {
      const text = await app.evaluate('document.querySelector("#diagnostics-panel").textContent');
      return text.includes("保存できたファイル") ? text : null;
    });
    assert.ok(diagnostic.includes(reference));
    assert.ok(diagnostic.includes(main));
    assert.doesNotMatch(readFileSync(main, "utf8"), /cell tMain mainCell/);
    const mainWriteTime = statSync(main).mtimeMs;
    rmdirSync(reference);
    renameSync(backup, reference);
    await choose(app, "save");
    await waitFor("Failed CDL could not be retried", () => !readFileSync(reference, "utf8").includes("cell tRef refCell"));
    assert.equal(statSync(main).mtimeMs, mainWriteTime);
    assert.equal(await app.evaluate('document.querySelector("#status-file").classList.contains("dirty")'), false);
    console.log("PASS: a failed CDL is reported and retried without rewriting the successful CDL");
  } finally {
    await app.stop();
  }
}

async function verifyDiagnosticSource(directory) {
  mkdirSync(directory);
  const source = join(directory, "diagnostic.cdl");
  writeFileSync(source, "// 診断ソースを確認する\r\n\t/* 日本語 */ }\r\n");
  const app = await start(directory, source);
  try {
    await waitFor("No diagnostic with a source location", () => app.evaluate(`(() => {
      const rows = document.querySelectorAll("#diagnostics-panel tr");
      return [...rows].some(row => row.textContent.includes("diagnostic.cdl:2")
        && row.querySelector("[data-diag-source]"));
    })()`));
    await app.evaluate(`(() => {
      document.querySelector("#status-diag").click();
      const rows = document.querySelectorAll("#diagnostics-panel tr");
      const row = [...rows].find(row => row.textContent.includes("diagnostic.cdl:2")
        && row.querySelector("[data-diag-source]"));
      row.querySelector("[data-diag-source]").click();
    })()`);
    await waitFor("Diagnostic source was not highlighted", () => app.evaluate(`(() => {
      const line = document.querySelector(".definition-file-window .diagnostic-source-line");
      return line?.textContent.includes("/* 日本語 */ }") && line.querySelector(".diagnostic-source-caret") !== null;
    })()`));
    console.log("PASS: diagnostic source jump opened the expected line and caret");
  } finally {
    await app.stop();
  }
}

async function run() {
  const directory = mkdtempSync(join(tmpdir(), "tecscde-v050-"));
  try {
    if (process.argv.includes("--v060")) {
      await verifyV060(directory);
      await verifyClose(directory, false, true);
      await verifyClose(directory, true);
      return;
    }
    if (process.argv[3] === "--baseline-close") {
      fixture(directory);
      await verifyClose(directory, false);
      return;
    }
    await verify(directory);
    await verifyClose(directory, false);
    await verifyClose(directory, true);
    await verifyPartialSave(join(directory, "partial-save"));
    await verifyDiagnosticSource(join(directory, "diagnostic-source"));
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

module.exports = { choose, diagram, saveTargets, start, waitFor };
if (require.main === module) run().catch((error) => { console.error(error); process.exitCode = 1; });
