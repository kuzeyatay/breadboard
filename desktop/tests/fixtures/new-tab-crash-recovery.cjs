const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { pathToFileURL } = require("node:url");
const { app, ipcMain } = require("electron");
const { closeTabFixture } = require("../helpers/close-tab-fixture.cjs");
// Keep preparation independent of the developer machine's memory state.
require("../../dist-tests/src/main/tab-memory-pressure.js").observeTabMemoryPressure = () => () => {};
const { WindowManager } = require("../../dist-tests/src/main/window-manager.js");
const { IPC_CHANNELS } = require("../../dist-tests/src/shared/ipc-contract.js");
const dir = process.argv[2];
app.setPath("userData", path.join(dir, "user-data"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.on("window-all-closed", () => {});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label, timeoutMs = 15_000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const result = await probe();
    if (result) return result;
    await sleep(20);
  }
  throw new Error("Timed out: " + label);
};
app.whenReady().then(async () => {
  let newTabRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/new-tab")) newTabRequests++;
    // The first spare's widgets never finish, so its preparation is still in
    // the readiness wait when its renderer dies. The replacement is ready.
    const ready = !req.url.startsWith("/new-tab") || newTabRequests > 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html data-breadboard-startup="${ready ? "ready" : "loading"}"><title>Terminal</title><body><div class="desktop-title-bar"><div role="tablist"></div></div><input id="search"></body></html>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const loading = path.join(dir, "loading.html");
  fs.writeFileSync(loading, "<!doctype html><body>Loading</body>");
  const manager = new WindowManager({
    allowed: { origins: new Set([origin]), localFiles: new Set([pathToFileURL(loading).toString()]) },
    startupHtmlPath: loading, recoveryHtmlPath: loading, loadingHtmlPath: loading,
    preloadPath: path.resolve(__dirname, "../../dist-tests/src/preload/preload.js"), minimumStartupVisibleMs: 0,
    log: line => console.log(line),
  });
  ipcMain.handle(IPC_CHANNELS.getTabsState, event => manager.tabs.stateFor(event.sender));
  const window = manager.createMainWindow();
  window.setOpacity(0);
  window.setIgnoreMouseEvents(true);
  window.setSkipTaskbar(true);
  window.showInactive();
  await manager.page(window).loadURL(origin + "/dashboard");
  manager.tabs.setNewTabUrl(origin + "/new-tab");
  const host = manager.tabs.hosts.get(window.id);

  const spare = await until(() => host.preparedNewTab?.loaded && host.preparedNewTab, "spare loaded");
  // Let preparation settle into its widget-readiness wait.
  await sleep(500);
  assert.equal(host.preparedNewTab, spare);
  assert.ok(!spare.painted, "the first spare is still waiting for its widgets");

  // A spare that shared an out-of-memory renderer froze the whole app on
  // 2026-12-18: every probe of the dead page failed at once, so preparation
  // retried without ever yielding to timers or the crash handler.
  let worstLagMs = 0;
  let last = Date.now();
  const lag = setInterval(() => {
    const now = Date.now();
    worstLagMs = Math.max(worstLagMs, now - last - 50);
    last = now;
  }, 50);
  console.log("crashing the prepared spare's renderer");
  spare.contents.forcefullyCrashRenderer();
  await until(() => host.preparedNewTab !== spare, "crashed spare is discarded");
  await sleep(300);
  clearInterval(lag);
  assert.ok(worstLagMs < 1000, `main process stalled ${worstLagMs} ms after the spare's renderer crashed`);
  assert.equal(host.newTabPreparationFailed, true, "the crash backs off like any failed preparation");

  const replacement = await until(
    () => host.preparedNewTab && host.preparedNewTab !== spare && host.preparedNewTab.painted && host.preparedNewTab,
    "replacement spare prepared",
  );
  assert.equal(replacement.contents.isCrashed(), false);
  assert.equal(replacement.terminalReady, true);
  assert.equal(host.newTabPreparationFailed, false);

  await closeTabFixture(manager.tabs, window);
  server.closeAllConnections();
  server.close();
  fs.writeFileSync(path.join(dir, "passed.json"), JSON.stringify({ passed: true, worstLagMs }));
}).catch(error => { console.error(error.stack || error); app.exit(1); });
