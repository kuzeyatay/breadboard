// After compiling desktop/, run electron tests/fixtures/tab-switch-activity.cjs <scratch-dir>.
// The hidden window uses the production tab model, shell, preload and guest
// renderer. Input is delivered through the shell bridge, not the OS pointer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, ipcMain } = require("electron");
const dist = path.resolve(process.argv[3] || path.join(__dirname, "../../dist"));
const { WindowManager } = require(path.join(dist, "main/window-manager.js"));
const switches = Number(process.argv[4] ?? 20);
const prediction = process.argv[5] === "--prediction";
const measureReturns = prediction || process.argv[5] === "--returns";
if (measureReturns) {
  process.env.BREADBOARD_TAB_RESTORE = "1";
  process.env.BREADBOARD_TAB_SLEEP = "1";
  process.env.BREADBOARD_TAB_PRESSURE = "rank";
}
assert.ok(Number.isInteger(switches) && switches >= 20 && switches <= 500 && switches % 2 === 0);
const dir = fs.mkdtempSync(path.join(process.argv[2], "tab-activity-"));
app.setPath("userData", path.join(dir, "profile"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label) => {
  for (let end = Date.now() + 90000; Date.now() < end; await sleep(20)) if (await probe()) return;
  throw new Error("Timed out preparing " + label);
};
const metrics = () => app.getAppMetrics().map(({ pid, type, cpu }) => ({ pid, type, seconds: cpu.cumulativeCPUUsage }));
const cpuMs = before => {
  const result = {};
  for (const { pid, type, seconds } of metrics()) {
    const previous = before.find(row => row.pid === pid);
    if (!previous) continue;
    assert.ok(Number.isFinite(seconds) && Number.isFinite(previous.seconds));
    result[type] = (result[type] ?? 0) + (seconds - previous.seconds) * 1000;
  }
  return result;
};
app.whenReady().then(async () => {
  let requests = 0, connections = 0;
  const server = http.createServer((request, response) => {
    requests++;
    const color = request.url === "/5" || request.url === "/settings?n=5" ? "#b0258d" : "#23af7b";
    response.setHeader("content-type", "text/html");
    if (measureReturns) {
      response.setHeader("cache-control", "no-store");
      response.end(`<!doctype html><title>Fixture</title>
        <style>html{background:${color};height:3000px}button{position:fixed;left:40px;top:80px;width:220px;height:80px}</style>
        <button onclick="if (!sleeping) clicks++">Test input</button>
        <script>
        window.clicks=0;window.sleeping=false;
        window.__breadboardTabLifecycle={
          setSleeping(value){sleeping=value;return true},
          snapshot(){return {version:1,revision:"fixture",offset:scrollY}},
          restore(data){if(data.revision!=="fixture")return false;scrollTo(0,data.offset);return true}
        };
        </script>`);
      return;
    }
    response.end(`<!doctype html><title>Tab ${request.url}</title><style>html{background:${color}}</style>
      <input value="draft"><script>window.breadboardDesktop.onTabsState(s => window.tabState = s)</script>`);
  });
  server.on("connection", () => { connections++; });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const loading = path.join(dir, "loading.html");
  fs.writeFileSync(loading, "<!doctype html><body>Fixture</body>");
  const manager = new WindowManager({
    allowed: { origins: new Set([origin]), localFiles: new Set([pathToFileURL(loading).href]) },
    startupHtmlPath: loading, recoveryHtmlPath: loading, loadingHtmlPath: loading,
    preloadPath: path.join(dist, "preload/preload.js"), minimumStartupVisibleMs: 0,
  });
  const window = manager.createMainWindow();
  window.setOpacity(0);
  window.setIgnoreMouseEvents(true);
  window.setSkipTaskbar(true);
  window.setContentSize(1000, 720);
  window.showInactive();
  const host = manager.tabs.hosts.get(window.id);
  const base = manager.page(window);
  for (const name of ["bookmarks", "recent-searches"]) ipcMain.handle("breadboard:get-browser-" + name, () => []);
  ipcMain.handle("breadboard:get-browser-downloads", () => ({items:[],error:null}));
  ipcMain.handle("breadboard:get-browser-history", () => ({items:[],error:null}));
  await base.loadURL(origin + "/0");
  await until(() => host.shellEnabled, "window shell");
  assert.ok(host.unified);
  manager.tabs.setMemoryPressure("normal");
  for (let i = 1; i <= 5; i++) {
    assert.ok(await host.unified.whenReady(["app"], 45000));
    assert.ok(manager.tabs.handleCommand(base, { type: "open", url: origin + (measureReturns ? "/settings?n=" : "/") + i }));
    await until(() => !host.pending && host.presentedId === host.activeId, "tab " + i);
  }
  const shell = host.shell.contents;
  const pair = host.tabs.slice(-2);
  assert.ok(pair.every(tab => tab.attached && tab.view.virtual));
  if (measureReturns) {
    const tabs = manager.tabs;
    tabs.authenticatedUser = "1";
    tabs.sessionDashboardUrl = origin;
    const positions = new Map();
    for (const tab of pair) {
      positions.set(tab.id, await tab.contents.mainFrame.executeJavaScript("scrollTo(0,800);scrollY"));
      assert.equal(positions.get(tab.id),800);
    }
    const series = await require("../helpers/tab-return-measurement.cjs")({ tabs, host, shell, switches,
      ids: pair.map(t=>t.id), positions, sleep, until, prediction, metrics, cpuMs,
      network:()=>({ requests,connections }), documents:()=>require("electron").webContents.getAllWebContents().length });
    const result = { electron:process.versions.electron, switches, series, lifecycle:tabs.lifecycleCounts(),
      ...(prediction ? { preparation:process.env.BREADBOARD_TAB_PREPARE==="1" } : {}) };
    fs.writeFileSync(path.join(dir,"returns.json"),JSON.stringify(result,null,2));
    console.log("returns",path.basename(dir), JSON.stringify(result.lifecycle));
    window.destroy();
    server.closeAllConnections();
    server.close();
    app.exit(0);
    return;
  }
  const press = async index => {
    const { id, view } = pair[index];
    const ms = await shell.executeJavaScript(`(async () => {
      const desktop = window.breadboardDesktop, start = performance.now();
      void desktop.tabs({type:"tab-drag",active:true,preview:false});
      const activation = desktop.tabs({type:"activate",id:${id}});
      void desktop.tabs({type:"tab-drag",active:false});
      if (!await activation) throw Error("Rejected press");
      for(let i=0; i<60; i++) {
        await new Promise(requestAnimationFrame);
        const top = [...document.querySelectorAll("webview")].filter(el => el.style.visibility === "visible")
          .sort((a,b) => Number(b.style.zIndex) - Number(a.style.zIndex))[0];
        if (top?.dataset.slot === "${view.slot}" && document.querySelector('[data-tab-id="${id}"][data-active=true]')) return performance.now() - start;
      }
      throw Error("Strip and guest did not agree");
    })()`);
    assert.equal(host.presentedId, id);
    return ms;
  };
  await sleep(500);
  for (let i = 0; i < 4; i++) { await press(i % 2); await sleep(300); }
  const idleStart = metrics();
  await sleep(2500);
  const idle = cpuMs(idleStart);
  // Count tab-state IPC separately from the compositor readbacks below.
  const sends = { shell: 0, pair: 0, others: 0 };
  const send = manager.tabs.send.bind(manager.tabs);
  manager.tabs.send = (contents, ...args) => {
    sends[contents === shell ? "shell" : pair.some(tab => tab.contents === contents) ? "pair" : "others"]++;
    return send(contents, ...args);
  };
  const before = metrics(), times = [];
  for (let i = 0; i < switches; i++) {
    times.push(await press(i % 2));
    await sleep(325);
  }
  const switching = cpuMs(before);
  manager.tabs.send = send;
  times.sort((a,b) => a - b);
  const pixels = { samples: 0, unexpected: 0, reverted: 0 };
  const colors = ["7baf23", "8d25b0"];
  for (let n = 0; n < 20; n++) {
    const activation = press(n % 2);
    let seen = false;
    for (let j = 0; j < 5; j++) {
      const image = await shell.capturePage({x:280,y:280,width:2,height:2});
      const color = image.toBitmap().subarray(0, 3).toString("hex");
      pixels.samples++;
      if (!colors.includes(color)) pixels.unexpected++;
      if (seen && color !== colors[n%2]) pixels.reverted++;
      if (color === colors[n%2]) seen = true;
    }
    await activation;
    assert.ok(seen);
  }
  const report = {electron:process.versions.electron, tabs:host.tabs.length, switches:times.length,
    idle2500ms:idle, switchingCpuMs:switching, sends,
    firstMatchingFrameMs:{p50:times[switches/2-1],p95:times[Math.ceil(switches*.95)-1]}, pixels};
  console.log(JSON.stringify(report));
  fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(report,null,2));
  assert.equal(pixels.unexpected + pixels.reverted, 0);
  window.destroy();
  server.closeAllConnections();
  server.close();
  app.exit(0);
}).catch(error => { console.error(error.stack || error); app.exit(1); });
