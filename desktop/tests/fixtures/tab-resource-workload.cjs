// Usage: electron tests/fixtures/tab-resource-workload.cjs <scratch-dir> [tab-count] [phase-ms] [cycles] [dist-dir]
// Local synthetic pages isolate the real desktop shell, IPC and renderer costs.
// Keep cold/physical/full product results in separate reports.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, ipcMain, screen } = require("electron");
const { treeSampler, pageRoles, totals, cpuDelta, byRole } = require("../helpers/tab-resource-sampling.cjs");
const [root, countArg = "26", durationArg = "5000", cyclesArg = "1", distArg] = process.argv.slice(2);
const count = Number(countArg), duration = Number(durationArg), cycles = Number(cyclesArg);
assert.ok([5, 15, 26, 30].includes(count));
assert.ok(Number.isInteger(duration) && duration >= 1000 && duration <= 1800000);
assert.ok(Number.isInteger(cycles) && cycles >= 1 && cycles <= 100);
const dist = path.resolve(distArg || path.join(__dirname, "../../dist"));
const lifecycle = process.env.BREADBOARD_QA_LIFECYCLE === "1";
const soak = process.env.BREADBOARD_QA_SOAK === "1";
const matched = process.env.BREADBOARD_QA_MATCHED === "1";
const preloadTrial = process.env.BREADBOARD_QA_COMPARE_PRELOAD === "1";
const scratch = fs.mkdtempSync(path.join(root, "bb-resource-"));
app.setPath("userData", path.join(scratch, "profile"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
const { WindowManager } = require(path.join(dist, "main/window-manager.js"));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label) => {
  for (let end = Date.now() + 30000; Date.now() < end; await sleep(12)) if (await probe()) return;
  throw Error("Timeout " + label);
};
const sampler = treeSampler(process.pid);
const reportPath = path.join(scratch, "report.json");
const report = { kind: "shell fixture", soak, electron: process.versions.electron, processors: os.cpus().length,
  count, duration, cycles, phases: [], samples: [], actions: [], switches: [] };
process.on("warning", warning => {
  if (warning.name === "MaxListenersExceededWarning") {
    report.listenerWarnings = (report.listenerWarnings ?? 0) + 1;
    const page = warning.emitter;
    if (page && !page.isDestroyed?.()) {
      const event = warning.type;
      const details = { event, type:page.getType?.(), peak:warning.count,
        listeners:page.listeners(event).map(fn=>fn.name || "anonymous") };
      console.warn("listener sample",JSON.stringify(details));
      setTimeout(()=>{
        if (!page.isDestroyed?.()) console.warn("settled listeners",page.listenerCount(event));
      },1000).unref();
    }
    console.warn(warning.stack);
  }
});
const persist = () => fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log("report", path.basename(scratch));
const flags = ["TAB_SLEEP","TAB_RESTORE","TAB_PRESSURE","TAB_PREPARE","THROTTLE_MINIMIZED","TRIM_SPARES","COALESCE_BACKGROUND_TABS"];
report.flags = Object.fromEntries(flags.map(k => [k, process.env["BREADBOARD_" + k] ?? "default"]));
let loads = 0, sends = 0;
let delayRestore = false;
const server = http.createServer((request, response) => {
  loads++;
  response.setHeader("content-type", "text/html");
  response.setHeader("cache-control", "no-store");
  const color = matched && request.url === "/garden/2" ? "#b0258d" : "#1a783d";
  const button = matched
    ? '<button style="position:fixed;left:40px;top:80px;width:220px;height:80px" onclick="window.clicked=true;window.clicks++">Ready</button>'
    : '<button onclick="window.clicked=true">Ready</button>';
  response.end(`<!doctype html><title>Fixture</title><body style="height:5000px;background:${color}">
    ${button}<script>
    ${matched ? "window.clicks=0;window.sleeping=false;" : ""}
    window.counts={raf:0,hidden:0,ticks:0,ipc:0,longTasks:0};
    window.breadboardDesktop?.onTabsState?.(()=>counts.ipc++);
    new PerformanceObserver(list=>counts.longTasks+=list.getEntries().length).observe({type:'longtask'});
    let stopped=false;
    setInterval(()=>{if(!stopped)counts.ticks++},200);
    const loop=()=>{counts.raf++;if(document.hidden)counts.hidden++;requestAnimationFrame(loop)};
    requestAnimationFrame(loop);
    window.__breadboardTabLifecycle={
      setSleeping(v){
        if(!v && window.refuseWake){window.refuseWake=false;return false}
        stopped=v;return true
      },
      snapshot(){return {version:1,revision:'fixture',offset:scrollY}},
      restore(r){window.restoreAttempts=(window.restoreAttempts||0)+1;
        if((${delayRestore} && !window.allowRestore)||r.revision!=='fixture')return false;
        scrollTo(0,r.offset);return true}
    };
    </script>`);
});
app.whenReady().then(async () => {
  const display = screen.getPrimaryDisplay();
  report.display = { scale: display.scaleFactor, size: display.size, refresh: display.displayFrequency };
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const loading = path.join(scratch, "fixture.html");
  fs.writeFileSync(loading, "<!doctype html><body>Fixture</body>");
  const manager = new WindowManager({
    allowed: { origins: new Set([origin]), localFiles: new Set([pathToFileURL(loading).href]) },
    startupHtmlPath: loading, recoveryHtmlPath: loading, loadingHtmlPath: loading,
    preloadPath: preloadTrial ? path.resolve(process.argv[7]) : path.join(dist, "preload/preload.js"),
    minimumStartupVisibleMs: 0,
  });
  const window = manager.createMainWindow();
  window.setOpacity(0);
  window.setIgnoreMouseEvents(true);
  window.setSkipTaskbar(true);
  window.setContentSize(1000, 720);
  window.showInactive();
  const tabs = manager.tabs;
  const host = tabs.hosts.get(window.id);
  const base = manager.page(window);
  for (const name of ["bookmarks", "recent-searches", "shortcuts"]) ipcMain.handle("breadboard:get-browser-" + name, () => []);
  for (const name of ["downloads", "history"]) ipcMain.handle("breadboard:get-browser-" + name, () => ({items:[],error:null}));
  const send = tabs.send.bind(tabs);
  tabs.send = (...args) => { sends++; return send(...args); };
  const measure = async phase => {
    const sample = await sampler.sample();
    const row = { phase, loads, sends, at: sample.sampledAt, sampleElapsedMs: sample.sampleElapsedMs,
      cacheBytes: host.surfaces.bytes, roles: pageRoles(host), totals: totals(sample), processes: sample.processes,
      sampler: sample.sampler, lifecycle: tabs.lifecycleCounts?.(), dormant: host.tabs.filter(t => t.dormantHost).length,
      deferred: host.tabs.filter(t=>t.deferredUrl || t.deferredBrowserUrl).length };
    row.byRole = byRole(sample, row.roles);
    report.samples.push(row);
    persist();
    const reserve = Number(process.env.BREADBOARD_QA_RESERVE_MB ?? Math.min(12288, Math.max(1536, sample.commitLimitMb * .2)));
    if (!Number.isFinite(reserve) || sample.commitLimitMb - sample.commitTotalMb < reserve) throw Error("Memory reserve crossed");
    return sample;
  };
  await base.loadURL(origin + "/garden/0");
  await until(() => host.shellEnabled && !host.pending, "shell");
  assert.ok(host.unified);
  tabs.setBrowserUrl(origin + "/browser");
  if (soak) {
    tabs.authenticatedUser = "1";
    tabs.sessionDashboardUrl = origin;
    tabs.setNewTabUrl(origin + "/new-tab");
  }
  await measure("empty");
  const ready = () => until(() => !host.pending && host.presentedId === host.activeId, "tab ready");
  // Idle eviction can destroy the original sender. Use the same live sender
  // as the shell, without touching any dormant tab's lazy contents getter.
  const command = c => {
    const active = host.tabs.find(t => t.id === host.activeId);
    assert.ok(active && !active.dormantHost);
    assert.equal(tabs.handleCommand(active.contents, c), true);
  };
  report.actions.push({ n: 0, id: host.base.id, keep: !!host.base.keepLoaded });
  for (let n = 1; n < count; n++) {
    assert.ok(await host.unified.whenReady(["app","web"], 15000));
    const page = lifecycle && n === 2 ? "/settings" : n < 9 ? "/garden/" + n : n < 13 ? "/gardens/a/pdf/" + n :
      n < 15 ? "/new-tab?i=" + n : n === 15 ? "/plan" : n === 16 ? "/settings" : "/site/" + n;
    command({ type: n < 17 ? "open" : "browser", url: origin + page });
    await ready();
    const tab = host.tabs.find(t => t.id === host.activeId);
    if ((n <= 7 || n === 9 || n === 16) && process.env.BREADBOARD_QA_DEFAULT_KEEP !== "1") tab.keepLoaded = true;
    report.actions.push({ n, id: tab.id, keep: !!tab.keepLoaded });
  }
  assert.equal(host.tabs.length, count);
  const select = async id => {
    const start = performance.now();
    command({type:"activate",id});
    await ready();
    return Math.round((performance.now() - start) * 10) / 10;
  };
  const counterSummary = async () => {
    const pages = host.tabs.flatMap(tab => tab.dormantHost ? [] : [tab.browser?.contents ?? tab.contents]);
    return Promise.all(pages.map(async page => ({id:page.id, ...await page.mainFrame.executeJavaScript(
      "({visible:!document.hidden,...window.counts})").catch(()=>({failed:true}))})));
  };
  const quiet = async (name, ms) => {
    const start = await measure(name + "-start");
    let last = start;
    const began = Date.now(), end = began + ms;
    let next = began;
    while (Date.now() < end) {
      next = Math.min(end, next + 60000);
      await sleep(Math.max(0, next - Date.now()));
      last = await measure(name);
    }
    const result = { name, ...cpuDelta(start,last), ...totals(last),
      samplerCpuMs: Math.round(1000 * (last.sampler.cpuSeconds - start.sampler.cpuSeconds)) };
    report.phases.push(result);
    console.log(JSON.stringify(result));
  };
  await select(host.tabs[1].id);
  if (matched) {
    if (preloadTrial) {
      // A preload belongs to a document for its whole lifetime. Give each
      // arm a fresh instance with all unrelated scheduling policies off.
      const ids = [host.tabs[2].id, host.tabs[1].id];
      const resident = switches => require("../helpers/tab-return-measurement.cjs")({
        tabs, host, shell: host.shell.contents, ids, switches, sleep, until,
        positions: new Map(ids.map(id => [id, 0])), residentOnly: true, colors: ["8d25b0", "3d781a"],
      });
      // The shell can mark the last cold navigation presented before its
      // first compositor frame. Record that delay separately. Every warm
      // switch still requires the source pixel on the very first sample.
      const start = performance.now();
      await until(async () => {
        const bitmap = await host.shell.contents.capturePage({x:280,y:280,width:2,height:2});
        return bitmap.toBitmap().subarray(0,3).toString("hex") === "3d781a";
      }, "initial source pixels");
      report.firstSourceMs = Math.round((performance.now() - start) * 10) / 10;
      await resident(2);
      await sleep(1000);
      await quiet("reading", duration);
      report.switches = await resident(50);
      assert.ok(report.switches.every(row => row.incorrect === 0), "unexpected pixels");
      await measure("switches");
    } else {
      await require("../helpers/tab-policy-comparison.cjs")({
        tabs, host, window, report, measure, persist, sleep, until, sends: () => sends,
      });
    }
    report.complete = true;
    persist();
    window.destroy();
    server.closeAllConnections();
    server.close();
    sampler.close();
    app.exit(0);
    return;
  }
  if (lifecycle) {
    tabs.authenticatedUser = "1";
    tabs.sessionDashboardUrl = origin;
    const target = host.tabs[2];
    const id = target.id;
    const evaluate = expression => target.contents.mainFrame.executeJavaScript(expression);
    await select(id);
    const position = await evaluate("scrollTo(0,821);scrollY");
    assert.ok(position > 820);
    await select(host.tabs[1].id);
    await sleep(500);
    // Simulate a switch while another document is being checked. Force a
    // short pressure delay without allocating any actual system memory.
    const headroom = tabs.commitHeadroom;
    const eligible = tabs.canUnloadIdleTab;
    const rank = process.env.BREADBOARD_TAB_PRESSURE;
    process.env.BREADBOARD_TAB_PRESSURE = "off";
    const first = host.tabs[3], second = host.tabs[4];
    for (const tab of [first, second]) {
      tab.keepLoaded = false;
      tab.backgroundSince = Date.now() - 70000;
    }
    tabs.commitHeadroom = () => 4000;
    let visited = false;
    tabs.canUnloadIdleTab = async tab => {
      if (tab === first) {
        await select(second.id);
        await select(host.tabs[1].id);
        visited = true;
      }
      return tab === second;
    };
    try { await tabs.unloadIdleTabs(); }
    finally {
      tabs.canUnloadIdleTab = eligible;
      tabs.commitHeadroom = headroom;
      process.env.BREADBOARD_TAB_PRESSURE = rank;
    }
    assert.ok(visited && host.tabs.includes(second), "later candidate protected after switch");
    await tabs.unloadIdleTabs();
    await until(()=>host.unified.spareCount("app")===2,"recovered pressure");
    for (const other of host.tabs) other.keepLoaded = true;
    const age = () => { target.backgroundSince = Date.now() - 700000; };
    age();
    await tabs.unloadIdleTabs();
    assert.ok(host.tabs.includes(target), "Never offload");
    target.keepLoaded = false;
    await evaluate("document.body.insertAdjacentHTML('beforeend','<input data-tab-keepalive=true value=draft>')");
    await tabs.unloadIdleTabs();
    assert.ok(host.tabs.includes(target), "controlled draft with matching default");
    await evaluate("document.querySelector('input').remove()");
    await evaluate("document.body.insertAdjacentHTML('beforeend','<input type=checkbox>');document.querySelector('input').checked=true");
    await tabs.unloadIdleTabs();
    assert.ok(host.tabs.includes(target), "unsaved input");
    await evaluate("document.querySelector('input').remove()");
    await evaluate("document.body.insertAdjacentHTML('beforeend','<input type=color><input type=range min=10 max=50>')");
    assert.ok(await tabs.canUnloadIdleTab(target), "untouched normalized defaults");
    await evaluate("document.querySelector('input[type=range]').value='20'");
    assert.ok(!await tabs.canUnloadIdleTab(target), "changed slider is protected");
    await evaluate("document.querySelectorAll('input').forEach(field=>field.remove())");
    await tabs.sleepIdleTabs();
    assert.equal(target.sleeping, true, "eligible page slept");
    await select(id);
    await until(()=>tabs.lifecycleCounts().wakes===1,"wake IPC");
    assert.equal(await evaluate("scrollY"),position);
    await select(host.tabs[1].id);
    await sleep(500);
    age();
    const policy = process.env.BREADBOARD_TAB_PRESSURE;
    process.env.BREADBOARD_TAB_PRESSURE = "observe";
    await tabs.unloadIdleTabs();
    assert.equal(tabs.lifecycleCounts().predicted,1);
    assert.ok(host.tabs.includes(target));
    process.env.BREADBOARD_TAB_PRESSURE = policy;
    await tabs.unloadIdleTabs();
    const restored = host.tabs.find(t=>t.id===id);
    assert.ok(restored.dormantHost && restored.savedView, "offload releases document and keeps record");
    if (process.env.BREADBOARD_TAB_PREPARE === "1") {
      const before = loads;
      const spares = host.unified.spareCount("app");
      tabs.prepareReturn(host, id);
      await sleep(150);
      assert.equal(tabs.lifecycleCounts().prepared, 1);
      assert.equal(loads, before, "speculation did not load a URL");
      assert.equal(host.unified.spareCount("app"), spares);
      assert.ok(restored.dormantHost, "preparation never created a document");
    }
    delayRestore = true;
    await select(id);
    if (process.env.BREADBOARD_TAB_PREPARE === "1") assert.equal(tabs.lifecycleCounts().preparationHits, 1);
    await until(()=>restored.contents.mainFrame.executeJavaScript("window.restoreAttempts > 0"),"restore tried");
    await select(host.tabs[1].id);
    await sleep(220);
    assert.ok(restored.savedView && !restored.restoreAttempt, "interrupted restore kept the record");
    await restored.contents.mainFrame.executeJavaScript("window.allowRestore=true");
    delayRestore = false;
    await select(id);
    await until(()=>tabs.lifecycleCounts().restored===1,"state restore");
    assert.equal(await restored.contents.mainFrame.executeJavaScript("scrollY"),position);
    assert.equal(await restored.contents.mainFrame.executeJavaScript("document.querySelector('button').click();window.clicked"),true);
    assert.equal(restored.savedView,undefined);
    await select(host.tabs[1].id);
    await sleep(450);
    restored.backgroundSince = Date.now() - 700000;
    await tabs.unloadIdleTabs();
    assert.ok(host.tabs.includes(restored), "recently reopened pages kept warm");
    const beforePrediction = tabs.lifecycleCounts().predicted;
    process.env.BREADBOARD_TAB_PRESSURE = "observe";
    await tabs.unloadIdleTabs();
    assert.equal(tabs.lifecycleCounts().predicted,beforePrediction,"shadow policy respects the same reopen grace period");
    process.env.BREADBOARD_TAB_PRESSURE = policy;
    await restored.contents.mainFrame.executeJavaScript("window.refuseWake=true");
    await tabs.sleepIdleTabs();
    await select(id);
    await until(()=>tabs.lifecycleCounts().wakeFailures===1,"wake failure stops sleeping");
    assert.ok(tabs.sleepDisabled && !restored.sleeping);
    await until(()=>tabs.lifecycleCounts().wakes===2,"retry acknowledged");
    const beforeTicks = await restored.contents.mainFrame.executeJavaScript("window.counts.ticks");
    await until(()=>restored.contents.mainFrame.executeJavaScript("window.counts.ticks > " + beforeTicks),"timer resumed after retry");
    const activeId = host.tabs[1].id;
    const secondPane = host.tabs[4];
    command({type:"split-tabs", id:secondPane.id, targetId:host.tabs[3].id, side:"right"});
    await ready();
    await until(()=>tabs.state(host).visibleIds.includes(secondPane.id), "split partner visible");
    await sleep(220);
    let left = false;
    const dispatch = tabs.send;
    tabs.send = (contents,state,...rest) => {
      if (contents === secondPane.contents && !state.visibleIds.includes(secondPane.id)) left = true;
      return dispatch.call(tabs,contents,state,...rest);
    };
    await select(activeId);
    await until(()=>left, "split partner notified on departure");
    tabs.send = dispatch;
    report.lifecycle = tabs.lifecycleCounts();
    console.log("lifecycle",JSON.stringify(report.lifecycle));
    await select(host.tabs[1].id);
  }
  await sleep(!soak && duration >= 300000 ? 300000 : 1000);
  report.startCounters = await counterSummary();
  if (soak && process.env.BREADBOARD_QA_ADVANCE_IDLE === "1") {
    // Test the production checks and all revisit paths without pretending
    // that advancing tab ages is equivalent to a timed residency run.
    report.simulatedAging = true;
    for (const tab of host.tabs) if (tab.backgroundSince) tab.backgroundSince -= 660000;
    const deferred = () => host.tabs.filter(t=>t.deferredUrl || t.deferredBrowserUrl).length;
    for (let i=0; i<count; i++) {
      const before = deferred();
      await tabs.unloadIdleTabs();
      if (before === deferred()) break;
    }
  }
  await quiet(soak ? "residency" : "reading",duration);
  if (soak) {
    report.revisits = [];
    for (const { id, keep } of report.actions) {
      const tab = host.tabs.find(t=>t.id===id);
      const cold = !!(tab.dormantHost || tab.deferredUrl || tab.deferredBrowserUrl);
      if (keep && cold) throw Error("Protected page was unloaded");
      const started = performance.now();
      const presented = await select(id);
      await until(async () => {
        const page = tab.browser?.contents ?? tab.contents;
        if (tab.restoreAttempt || !page || page.isDestroyed()) return false;
        return page.mainFrame.executeJavaScript("document.querySelector('button')?.click();window.clicked===true").catch(()=>false);
      }, "return to usable content");
      report.revisits.push({ id, cold, presented, usable: Math.round(performance.now()-started) });
      persist();
      await sleep(120);
    }
    await measure("revisited");
  }
  for (let cycle=0; cycle<cycles; cycle++) {
    for(let i=0;cycle===0 && i<50;i++){
      const target = host.tabs[1 + (i % 2)];
      report.switches.push(await select(target.id));
      await sleep(125);
    }
    await sleep(400);
    if (!cycle) await measure("switches");
    window.minimize();
    await until(()=>window.isMinimized(),"minimize");
    await sleep(2500);
    if (lifecycle) {
      assert.ok(host.hiddenThrottle);
      assert.equal(host.unified.spareCount("app"),1);
      assert.equal(host.unified.spareCount("web"),0);
    }
    if (!cycle) await quiet("minimized", soak ? 5000 : duration);
    window.restore();
    await until(()=>!window.isMinimized(),"restore");
    if (lifecycle) {
      assert.ok(!host.hiddenThrottle);
      await until(()=>host.unified.spareCount("app")===2 && host.unified.spareCount("web")===1,"pool replenishment");
    }
    await sleep(350);
    await until(()=>host.shell.contents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>resolve(true)))'), "restored frame");
    if (cycle % 10 === 0) await measure("restored");
  }
  report.endCounters = await counterSummary();
  await measure("end");
  report.complete = true;
  persist();
  console.log("complete", report.switches.length,"switches",sends,"sends",loads,"requests");
  window.destroy();
  server.closeAllConnections();
  server.close();
  sampler.close();
  app.exit(0);
}).catch(error=>{console.error(error.stack || error); sampler.close(); app.exit(1);});
