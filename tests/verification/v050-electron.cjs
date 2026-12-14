// Build first. Pass a packaged executable to run the same checks on an installation.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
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
  const exe = process.argv[2] ? resolve(process.argv[2]) : require("electron");
  const entry = process.argv[2] ? [] : [resolve(__dirname, "../..")];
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

async function verifyDialog(app, click) {
  const sizes = [];
  await app.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const height of [730, 340]) {
    await app.main(`win.setContentSize(1200, ${height}); win.focus();`);
    await app.send("Emulation.setDeviceMetricsOverride", { width: 1200, height, deviceScaleFactor: 1, mobile: false });
    await waitFor("Electron viewport did not resize", () => app.evaluate(`innerHeight === ${height}`));
    await click('[data-action="about"]');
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
      return { viewport: [innerWidth, innerHeight], samples };
    })()`));
    assert.ok(measurements.samples[1].scrollTop > 0);
    assert.ok(measurements.samples[2].scrollTop > measurements.samples[1].scrollTop);
    assert.ok(measurements.samples.every(({ clickable }) => clickable));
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
    assert.equal(await app.evaluate('document.querySelector("[data-action=deleteCells]").disabled'), true);
    const selectAll = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 };
    await app.send("Input.dispatchKeyEvent", { type: "keyDown", ...selectAll });
    await app.send("Input.dispatchKeyEvent", { type: "keyUp", ...selectAll });
    assert.match(await selectionText(), /削除対象 2 件、対象外 1 件/);
    await click("#canvas-scroll", 0.15, 0.6);
    assert.equal(await selectionText(), "");
    await click('[data-cell-id="refCell"] .cell-rect');
    assert.match(await selectionText(), /ref\.cdl.*編集可/);
    await click("[data-action=deleteCells]");
    assert.deepEqual(await cells(), ["mainCell", "readOnlyCell"]);
    await click("[data-action=undo]");
    assert.deepEqual(await cells(), ["mainCell", "readOnlyCell", "refCell"]);
    await click("[data-action=redo]");
    assert.deepEqual(await cells(), ["mainCell", "readOnlyCell"]);
    await click("#save-targets summary");
    const targets = () => app.evaluate('document.querySelector("#save-target-list").textContent');
    await waitFor("Save target not displayed", async () => (await targets()).includes("ref.cdl"));
    assert.doesNotMatch(await targets(), /main\.cdl|readonly\.cdl/);
    await click("[data-action=save]");
    await waitFor("Reference CDL was not saved", () => !readFileSync(reference, "utf8").includes("cell tRef refCell"))
      .catch(async (error) => {
        throw new Error(error.message + "\n" + await app.evaluate(
          'document.querySelector("#diagnostics-panel").textContent'), { cause: error });
      });
    await waitFor("Saved reference is still listed", async () => (await targets()).includes("変更のあるファイルはありません"));
    assert.deepEqual([main, readOnly].map((path) => [readFileSync(path, "utf8"), statSync(path).mtimeMs]), unchanged);
    await click("#save-targets summary");
    await click("[data-action=clear]");
    assert.deepEqual(await cells(), ["readOnlyCell"]);
    await click("#save-targets summary");
    await waitFor("Unnamed primary has no prompt", async () => (await targets()).includes("保存先を指定"));
    await app.evaluate("setTimeout(() => window.close(), 20); true");
    app.disconnectMain();
    assert.equal(await Promise.race([app.exited, delay(7000, false)]), true);
    app = await start(directory);
    ({ cells } = diagram(app));
    await waitFor("Session was not restored", async () => (await cells()).length > 0);
    assert.deepEqual(await cells(), ["readOnlyCell"]);
    assert.equal(await app.evaluate('document.querySelector("[data-action=generate]").disabled'), true);
    console.log("PASS: selection, deletion, undo/redo, reference save, unchanged files, new document, session reload");
  } finally {
    await app.stop();
  }
}

async function verifyClose(directory, useMenu) {
  const options = join(directory, "fixture.tecsgen-opts");
  const requestClose = useMenu ? `
    const exit = electron.Menu.getApplicationMenu().items.find(item => item.label === "ファイル").submenu.items[0];
    if (exit.label !== "終了") throw new Error("Missing File → Exit");
    exit.click({}, win, win.webContents);
  ` : "win.close();";
  for (const dirty of [false, true]) {
    const app = await start(directory, options);
    try {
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
        await app.main(requestClose);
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
      await app.main(`setTimeout(() => { ${requestClose} }, 100);`);
      app.disconnectMain();
      assert.equal(await Promise.race([app.exited, delay(7000, false)]), true);
    } finally {
      await app.stop();
    }
  }
  console.log(`PASS: ${useMenu ? "File → Exit" : "BrowserWindow.close"}, clean exit, cancel and discard`);
}

async function verifyPartialSave(directory) {
  mkdirSync(directory);
  const { main, reference, options } = fixture(directory);
  const app = await start(directory, options);
  try {
    const { cells, click } = diagram(app);
    await waitFor("Partial save fixture did not load", async () => (await cells()).length === 3);
    await app.evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true }))');
    await click("[data-action=deleteCells]");
    assert.deepEqual(await cells(), ["readOnlyCell"]);
    const backup = reference + ".backup";
    renameSync(reference, backup);
    mkdirSync(reference);
    await click("[data-action=save]");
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
    await click("[data-action=save]");
    await waitFor("Failed CDL could not be retried", () => !readFileSync(reference, "utf8").includes("cell tRef refCell"));
    assert.equal(statSync(main).mtimeMs, mainWriteTime);
    assert.equal(await app.evaluate('document.querySelector("#status-file").classList.contains("dirty")'), false);
    console.log("PASS: a failed CDL is reported and retried without rewriting the successful CDL");
  } finally {
    await app.stop();
  }
}

async function run() {
  const directory = mkdtempSync(join(tmpdir(), "tecscde-v050-"));
  try {
    if (process.argv[3] === "--baseline-close") {
      fixture(directory);
      await verifyClose(directory, false);
      return;
    }
    await verify(directory);
    await verifyClose(directory, false);
    await verifyClose(directory, true);
    await verifyPartialSave(join(directory, "partial-save"));
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
