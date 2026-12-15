// Windows Electron pilot. Only the local, generated reading fixture is loaded.
const { app, BrowserWindow, WebContentsView, screen } = require("electron");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { setTimeout: wait } = require("node:timers/promises");
const { treeSampler, totals, stableGroup, cpuDelta } = require("../helpers/tab-resource-sampling.cjs");
const [dir, port, mode, n, splits, reserve] = process.argv.slice(2);
const url = "http://127.0.0.1:" + port;
const count = Number(n), panes = Number(splits);
const retainsViews = mode === "retained" || mode === "layered";
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url) && ["reuse", "retained", "layered", "resident", "recent"].includes(mode));
assert([2,5,8].includes(count) && [1,2].includes(panes) && count > panes && Number(reserve) > 0);
app.setPath("userData", path.join(dir, "profile"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
const timeout = setTimeout(() => { console.error("Pane timeout"); app.exit(1); }, 100000);
const sampler = treeSampler(process.pid);
const round = value => Math.round(value * 10) / 10;
const mib = value => round(value / 1048576);
function membership() {
  const metrics = app.getAppMetrics();
  const pids = types => metrics.filter(row => types.includes(row.type)).map(row => row.pid).sort((a,b) => a - b);
  return { rendererPids:pids(["Tab", "Renderer"]), gpuPids:pids(["GPU"]),
    creation:Object.fromEntries(metrics.map(row => [row.pid, row.creationTime])) };
}

async function sample() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const group = membership(), raw = await sampler.sample();
    const total = totals(raw);
    assert(total.freeCommitMiB >= Number(reserve), "Windows reserve reached");
    if (!stableGroup(group, membership(), raw.processes)) { await wait(300); continue; }
    const selected = pids => totals({ ...raw, processes:raw.processes.filter(p => pids.includes(p.pid)) });
    const combined = selected([...group.rendererPids, ...group.gpuPids]);
    return { raw, stats: { renderers:group.rendererPids.length,
      rendererMiB:mib(selected(group.rendererPids).privateBytes), gpuMiB:mib(selected(group.gpuPids).privateBytes),
      combinedMiB:mib(combined.privateBytes), treeCommitMiB:mib(total.privateBytes),
      treeRamMiB:total.privateWorkingSetBytes === null ? null : mib(total.privateWorkingSetBytes),
      handles:total.handles, freeCommitMiB:total.freeCommitMiB, sampleMs:raw.sampleElapsedMs } };
  }
  throw Error("Renderer membership changed while sampling");
}

async function run() {
  const display = screen.getPrimaryDisplay();
  const window = new BrowserWindow({ width:960, height:640, useContentSize:true, show:false, autoHideMenuBar:true,
    webPreferences:{ sandbox:true, contextIsolation:true, nodeIntegration:false } });
  await window.loadURL("about:blank");
  window.show();
  const views = [], visible = [];
  // The recent arm reuses the least recently selected of four real
  // WebContents. Each fixture document keeps its own bounded model cache.
  // Sequential passes through eight files revisit the same four slots.
  const capacity = mode === "resident" ? count : mode === "recent" ? 4 : panes;
  const recent = new Map();
  function chooseSlot(index, position) {
    if (mode === "resident") return index;
    if (mode === "reuse" || retainsViews) return position;
    let slot = recent.get(index);
    if (slot !== undefined) recent.delete(index);
    else if (recent.size < capacity) slot = recent.size;
    else {
      const [old, oldest] = recent.entries().next().value;
      recent.delete(old);
      slot = oldest;
    }
    recent.set(index, slot);
    return slot;
  }
  const [width, height] = window.getContentSize();
  const paneWidth = Math.floor(width / panes);
  const report = { electron:process.versions.electron, scale:display.scaleFactor, refresh:display.displayFrequency,
    size:[width, height], first:[], revisits:[], switches:[], delayedPixels:0 };
  if (retainsViews) report.reusedViews = 0;
  if (mode === "layered") report.maxLayerHintsPerPane = 0;
  async function visit(index, first) {
    const position = panes === 2 && index === 0 ? 0 : panes - 1;
    const start = performance.now();
    const slot = chooseSlot(index, position);
    let view = views[slot];
    if (!view) {
      view = new WebContentsView({webPreferences:{ sandbox:true, contextIsolation:true, nodeIntegration:false }});
      views[slot] = view;
      window.contentView.addChildView(view);
      view.setBounds({ x:position * paneWidth, y:0, width:paneWidth, height });
      await view.webContents.loadURL(retainsViews ? url + "/#" + mode : url);
    } else view.setVisible(true);
    if (visible[position] && visible[position] !== view) visible[position].setVisible(false);
    visible[position] = view;
    const wc = view.webContents;
    wc.focus();
    const point = await wc.executeJavaScript("window.selectFile(" + index + "," + first + ")");
    const bound = round(performance.now() - start);
    // Inspect the destination's own compositor output. This is not a
    // physical screen reading and does not include the application's strip.
    for (let attempt = 0; ; attempt++) {
      const image = await wc.capturePage({ x:point.left + 5, y:point.top + 16, width:3, height:3 });
      const [b,g,r] = image.toBitmap();
      if (Math.abs(b-189) + Math.abs(g-88) + Math.abs(r-(30 + index*25)) < 12) break;
      if (attempt === 0) report.delayedPixels++;
      if (attempt > 14) throw Error("Content marker missing for " + index + " " + [b,g,r]);
      await wait(5);
    }
    const frame = round(performance.now() - start);
    for (const type of ["mouseDown","mouseUp"]) {
      wc.sendInputEvent({ type, x:point.left + 80, y:point.top + 35, button:"left", clickCount:1 });
    }
    assert(await wc.executeJavaScript("window.clicked(" + index + ")"), "Lost a first click");
    const click = round(performance.now() - start);
    if (retainsViews) {
      assert.equal(point.reused, !first, "Expected the original text node on every revisit");
      assert.equal(point.retained, point.size, "View and reader budgets diverged");
      assert.ok(point.retained <= 8 && point.textBytes <= 1024 * 1024);
      if (point.reused) report.reusedViews++;
    }
    if (mode === "layered") {
      assert.equal(point.layerHints, Math.min(2, point.retained), "Unexpected number of opacity hints");
      report.maxLayerHintsPerPane = Math.max(report.maxLayerHintsPerPane, point.layerHints);
    }
    if (panes === 2 && position > 0) {
      assert(await visible[0].webContents.executeJavaScript("window.stillVisible(0)"), "Split partner changed");
    }
    return { bound, frame, click };
  }
  for (let i = 0; i < count; i++) {
    report.first.push(await visit(i, true));
    await wait(70);
  }
  report.gpu = app.getGPUFeatureStatus().gpu_compositing;
  assert.equal(report.gpu, "enabled", "Expected hardware acceleration");
  await wait(3500);
  report.settled = (await sample()).stats;
  for (let i = 0; i < count; i++) {
    report.revisits.push(await visit(i, false));
    await wait(75);
  }
  await wait(1200);
  const before = await sample();
  report.before = before.stats;
  for (let i = 0; i < 50; i++) {
    report.switches.push(await visit(panes - 1 + i % 2, false));
    await wait(100);
  }
  const after = await sample();
  report.after = after.stats;
  report.cpu = cpuDelta(before.raw, after.raw);
  report.views = views.length;
  assert.equal(views.length, capacity);
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify(report), {flag:"wx"});
  for (const view of views) view.webContents.close();
  window.destroy();
}
app.whenReady().then(run).then(() => finish(0), error => { console.error(error); finish(1); });
function finish(code) { clearTimeout(timeout); sampler.close(); app.exit(code); }
