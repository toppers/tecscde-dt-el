// Run with Node.js. The test owns its fixture until Electron exits.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const root = resolve(__dirname, "../..");

const fixtureSource = `
  import { AppStore } from "./src/renderer/app/store";
  import { DiagnosticsPanelView } from "./src/renderer/app/diagnostics-panel";
  import { DefinitionFileView } from "./src/renderer/app/definition-file-view";
  import { DiagnosticNavigator } from "./src/renderer/app/diagnostic-navigator";
  import { DiagnosticSourceRegistry } from "./src/renderer/diagnostics/diagnostic-source-registry";
  const store = new AppStore();
  const sourceRef = new DiagnosticSourceRegistry().capture({
    sourceId: "plugin:fixture.cdl", displayName: "plugin:fixture.cdl", origin: "generated", matchesAnalyzedInput: true,
  }, "// preceding line\\r\\n".repeat(80) + "\\t日<img>\\r\\n" + "// following line\\r\\n".repeat(80));
  store.setTecsgenDiagnostics(Array.from({ length: 12 }, () => ({
    severity: "error", code: "G1016", message: "invalid",
    sourceRef, location: { file: "fixture.cdl", line: 81, column: 5 },
    coordinateKind: { lineBase: 1, columnBase: 1, columnUnit: "utf8-byte" },
  })));
  const view = new DefinitionFileView({ readFile() { throw new Error("unexpected disk read"); } });
  const toggle = document.querySelector("#status-diag");
  const element = document.querySelector("#diagnostics-panel");
  const panel = new DiagnosticsPanelView(toggle, element, store, new DiagnosticNavigator(store, view));
  panel.open();
  window.inspectStage4 = () => {
    const snapshot = () => [store.getDocument(), store.history, store.selection, store.view, store.isDirty()];
    const before = snapshot();
    const rows = [...element.querySelectorAll(".diag-item")];
    const limit = element.querySelector("thead").getBoundingClientRect().height
      + rows.slice(0, 10).reduce((height, row) => height + row.getBoundingClientRect().height, 0);
    rows[0].querySelector("button").click();
    const dialog = document.querySelector(".definition-file-window");
    const pre = dialog.querySelector("pre");
    const mark = pre.querySelector(".diagnostic-source-line");
    const caret = mark.querySelector(".diagnostic-source-caret");
    const after = snapshot();
    return {
      columns: element.querySelectorAll("th").length,
      limited: element.clientHeight > 0 && element.clientHeight <= limit + 2 && element.scrollHeight > element.clientHeight,
      open: dialog.open, source: dialog.querySelector(".definition-file-origin").textContent,
      literal: !pre.querySelector("img") && mark.textContent.includes("<img>"),
      caret: caret.previousSibling.textContent, caretWidth: getComputedStyle(caret, "::after").borderInlineStartWidth,
      scrolled: pre.scrollTop > 0, preserved: before.every((value, i) => value === after[i]),
    };
  };
`;

async function verifyInElectron(fixture, app, BrowserWindow) {
  app.setPath("userData", join(fixture, "userdata"));
  app.disableHardwareAcceleration();
  await app.whenReady();
  const window = new BrowserWindow({ show: false, width: 1280, height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    window.webContents.on("console-message", (event) => { if (event.level === "error") console.error(event.message); });
    await window.loadFile(join(fixture, "index.html"));
    const result = await window.webContents.executeJavaScript(
      "(() => { try { return window.inspectStage4(); } catch (error) { return { error: error.stack }; } })()",
    );
    assert.ok(!result.error, result.error);
    assert.equal(result.columns, 4);
    assert.equal(result.caret, "\t日");
    assert.equal(result.caretWidth, "2px");
    assert.match(result.source, /plugin:fixture.cdl.*取得時の本文/);
    for (const key of ["limited", "open", "literal", "scrolled", "preserved"]) assert.equal(result[key], true, key);
    console.log("PASS: Chromium source view, caret, scrolling, 10-row limit, and unchanged diagram state");
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

async function run() {
  const fixture = mkdtempSync(join(tmpdir(), "tecscde-v040-source-view-"));
  try {
    mkdirSync(join(fixture, "userdata"));
    require("esbuild").buildSync({
      stdin: { contents: fixtureSource, resolveDir: root, sourcefile: "stage4-source-view.ts", loader: "ts" },
      bundle: true, outfile: join(fixture, "renderer.js"), platform: "browser", format: "iife",
      external: ["fs/promises", "module"],
      define: { __APP_VERSION__: '"test"', __APP_COMMIT__: '"test"', __TECSCDE_APP_VERSION__: '"test"' },
    });
    const html = readFileSync(join(root, "src/renderer/index.html"), "utf8");
    writeFileSync(join(fixture, "index.html"), html.replace('type="module" src="./renderer.js"', 'src="./renderer.js"'));
    const electron = spawn(require("electron"), [__filename, fixture], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    });
    electron.stdout.on("data", (chunk) => process.stdout.write(chunk));
    electron.stderr.on("data", (chunk) => process.stderr.write(chunk));
    const timeout = setTimeout(() => electron.kill(), 25_000);
    try {
      const [exitCode] = await once(electron, "close");
      assert.equal(exitCode, 0, "Electron smoke test");
    } finally {
      clearTimeout(timeout);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
}

if (process.versions.electron) {
  const { app, BrowserWindow } = require("electron");
  verifyInElectron(process.argv[2], app, BrowserWindow)
    .then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
} else {
  run().catch((error) => { console.error(error); process.exitCode = 1; });
}
