// Run with Node.js after building. An optional tecsgen executable path enables the real process case.
// The test owns its fixture until Electron exits.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { pathToFileURL } = require("node:url");
const root = resolve(__dirname, "../..");

const fixtureSource = `
  import { AppStore } from "./src/renderer/app/store";
  import { CdlGrammar } from "./src/renderer/cdl/grammar";
  import { CdlDocumentLoader } from "./src/renderer/cdl/document-builder";
  import { TecsgenResultParser } from "./src/renderer/diagnostics/tecsgen-result-parser";
  import runtimeWasm from "./public/wasm/tree-sitter.wasm";
  import cdlWasm from "./public/wasm/tree-sitter-cdl.wasm";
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
  let diskReads = 0;
  const view = new DefinitionFileView({ readFile(path) {
    diskReads++;
    return window.tecscde.file.readDefinitionFile(path);
  } });
  const toggle = document.querySelector("#status-diag");
  const element = document.querySelector("#diagnostics-panel");
  const panel = new DiagnosticsPanelView(toggle, element, store, new DiagnosticNavigator(store, view));
  panel.open();
  window.inspectIntegration = async ({ result, deleted }) => {
    await CdlGrammar.init({ runtimeWasm, cdlWasm });
    const load = CdlDocumentLoader.loadSingle([
      "signature s { unknown_type get(void); };",
      "celltype t { call missing c[N_MAX]; };",
      "cell t c1 {};",
      '__tool_info__("tecscde") {"cell_list":{"c1":{"location":[0,0,20,20],"region":"::missing"}}}',
    ].join("\\r\\n"), "");
    const broken = CdlDocumentLoader.loadSingle("// 日本語😀\\r\\n/*\\t日😀*/ }", "");
    const syntax = broken.diagnostics.find((item) => item.location);
    const warnings = ["W-C-TYPE-UNRESOLVED", "W-PORT-SIGNATURE-UNRESOLVED", "W-ARRAY-SIZE-UNRESOLVED", "W-REGION-MISMATCH"];
    const cases = warnings.map((code) => load.diagnostics.find((item) => item.code === code));
    if (!syntax || cases.some((item) => !item)) {
      throw new Error("Missing producer diagnostics, got " + load.diagnostics.map((item) => item.code).join(","));
    }
    const afterDelete = TecsgenResultParser.parse(result).find((item) => item.code === "G1016");
    if (!afterDelete?.sourceRef) throw new Error("Missing tecsgen source snapshot");
    const unavailable = { ...syntax, location: { ...syntax.location, line: 9999 } };
    const invalidColumn = { ...syntax, location: { ...syntax.location, column: 9999 } };
    const absentFile = { ...syntax, sourceRef: { sourceId: deleted, displayName: deleted, absolutePath: deleted, origin: "file" } };
    const plugin = { ...syntax, sourceRef };
    const inputs = [syntax, ...cases, afterDelete, plugin, unavailable, invalidColumn, absentFile];
    const nav = new DiagnosticNavigator(store, view);
    const resultRows = [];
    for (const item of inputs) {
      store.setTecsgenDiagnostics([item]);
      await nav.openSource(item);
      const body = document.querySelector(".definition-file-window pre");
      resultRows.push({
        marked: !!body.querySelector(".diagnostic-source-line"),
        caret: !!body.querySelector(".diagnostic-source-caret"),
        beforeCaret: body.querySelector(".diagnostic-source-caret")?.previousSibling?.textContent,
        content: body.textContent,
        error: document.querySelector(".definition-file-error").textContent,
        position: document.querySelector(".diagnostic-source-position").textContent,
      });
    }
    store.loadDocument(load.document, null);
    const relatedCellId = load.document.cellValues()[0]?.id;
    if (!relatedCellId) throw new Error("Missing diagram target");
    const combinations = [
      { relatedCellId },
      { location: syntax.location, sourceRef: syntax.sourceRef },
      { relatedCellId, location: syntax.location, sourceRef: syntax.sourceRef },
      {},
    ];
    store.setTecsgenDiagnostics(combinations.map((item, index) => ({
      ...item, severity: "error", code: "CASE-" + index, message: "navigation",
    })));
    panel.render();
    const actions = combinations.map((_, index) => [...element.querySelectorAll(".diag-item")]
      .find((row) => row.textContent.includes("CASE-" + index)));
    actions[2].click();
    return {
      resultRows, diskReads, diagramDefault: store.selection.cellIds.has(relatedCellId),
      buttons: actions.map((row) => [...row.querySelectorAll("button")].map((button) => [button.textContent, button.disabled])),
    };
  };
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

async function verifyInElectron(fixture, app, BrowserWindow, ipcMain) {
  app.setPath("userData", join(fixture, "userdata"));
  app.disableHardwareAcceleration();
  await app.whenReady();
  console.log("Electron ready");
  const window = new BrowserWindow({ show: false, width: 1280, height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, sandbox: false,
      preload: join(root, "dist", "preload", "index.mjs") } });
  try {
    window.webContents.on("console-message", (event) => { if (event.level === "error") console.error(event.message); });
    await window.loadFile(join(fixture, "index.html"));
    console.log("Diagnostic fixture loaded");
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
    const { FileService } = await import(pathToFileURL(join(root, "dist/main/file-service.js")).href);
    const service = new FileService(window);
    ipcMain.handle("file:readDefinitionFile", (_event, path) => service.readTextForView(path));
    const file = "original.cdl";
    const deleted = join(fixture, file);
    const original = "// snapshot before removal\r\n/*\t日😀*/ }\r\n";
    writeFileSync(deleted, original);
    const tecsgenPath = process.env.TECSCDE_STAGE5_TECSGEN;
    const tecsgenResult = tecsgenPath
      ? await (async () => {
        const { TecsgenRunner } = await import(pathToFileURL(join(root, "dist/main/tecsgen-runner.js")).href);
        const runner = new TecsgenRunner(async () => ({ executable: tecsgenPath, args: [], source: "settings" }));
        return runner.generate(["-k", "utf8", file], fixture);
      })()
      : {
        stdout: "", stderr: `${file}:2:14: error: G1016 invalid`, exitCode: 1, executableFound: true,
        diagnosticCwd: fixture, diagnosticSources: [{ file, absolutePath: deleted, content: original, utf8: true, origin: "file", displayName: deleted }],
      };
    assert.equal(tecsgenResult.exitCode, 1, tecsgenResult.stderr);
    unlinkSync(deleted);
    const args = JSON.stringify({ result: tecsgenResult, deleted });
    const integration = await window.webContents.executeJavaScript(
      `window.inspectIntegration(${args}).catch(error => ({ error: error.stack }))`,
    );
    assert.ok(!integration.error, integration.error);
    const { resultRows, diskReads, diagramDefault, buttons } = integration;
    for (const row of resultRows.slice(0, 7)) assert.equal(row.marked, true, row.position);
    assert.equal(resultRows[0].beforeCaret, "/*\t日😀*/ ");
    assert.equal(resultRows[5].beforeCaret, "/*\t日😀*/ ");
    assert.match(resultRows[0].content, /日本語😀/);
    assert.match(resultRows[5].content, /snapshot before removal/);
    assert.equal(resultRows[7].marked, false);
    assert.match(resultRows[7].position, /範囲外/);
    assert.equal(resultRows[8].marked, true);
    assert.equal(resultRows[8].caret, false);
    assert.match(resultRows[8].position, /範囲外/);
    assert.match(resultRows[9].error, /表示できませんでした/);
    assert.equal(diskReads, 1);
    assert.equal(diagramDefault, true);
    assert.deepEqual(buttons, [
      [["ジャンプ", false]], [["ソースへ", false]],
      [["ジャンプ", false], ["ソースへ", false]], [["移動先なし", true]],
    ]);
    console.log(`PASS: CDL syntax and four warnings, ${tecsgenPath ? "real" : "fixture"} tecsgen diagnostics, generated and memory sources, deleted file, range errors`);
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
      bundle: true, outfile: join(fixture, "renderer.js"), platform: "browser", format: "esm",
      external: ["fs/promises", "module"], loader: { ".wasm": "binary" },
      define: { __APP_VERSION__: '"test"', __APP_COMMIT__: '"test"', __TECSCDE_APP_VERSION__: '"test"' },
    });
    writeFileSync(join(fixture, "index.html"), readFileSync(join(root, "src/renderer/index.html")));
    const electron = spawn(require("electron"), [__filename, fixture], {
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      env: { ...process.env, TECSCDE_STAGE5_TECSGEN: process.argv[2] ?? process.env.TECSCDE_STAGE5_TECSGEN },
    });
    electron.stdout.on("data", (chunk) => process.stdout.write(chunk));
    electron.stderr.on("data", (chunk) => process.stderr.write(chunk));
    const timeout = setTimeout(() => { console.error("Electron test timed out"); electron.kill(); }, 60_000);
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
  const { app, BrowserWindow, ipcMain } = require("electron");
  verifyInElectron(process.argv[2], app, BrowserWindow, ipcMain)
    .then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
} else {
  run().catch((error) => { console.error(error); process.exitCode = 1; });
}
