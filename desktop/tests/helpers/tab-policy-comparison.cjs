// Within-window comparisons for one unchanged population of local pages.
// Only the disposable Electron process receives these environment overrides.
const assert = require("node:assert/strict");
const { cpuDelta, totals } = require("./tab-resource-sampling.cjs");
const measureReturns = require("./tab-return-measurement.cjs");

module.exports = async function compare({ tabs, host, window, report, measure, persist, sleep, until, sends }) {
  const shell = host.shell.contents;
  const ids = [host.tabs[2].id, host.tabs[1].id];
  const positions = new Map(ids.map(id => [id, 0]));
  const resident = switches => measureReturns({
    tabs, host, shell, switches, ids, positions, sleep, until,
    residentOnly: true, colors: ["8d25b0", "3d781a"],
  });
  const result = report.comparison = { switching: [], minimized: [] };
  const fullPool = () => until(() => !host.hiddenThrottle && !host.reducedPool &&
    host.unified.spareCount("app") === 2 && host.unified.spareCount("web") === 1, "full spare pool");
  const policy = name => {
    process.env.BREADBOARD_COALESCE_BACKGROUND_TABS = name === "coalesce" ? "1" : "0";
    process.env.BREADBOARD_TRIM_SPARES = name === "trim" ? "1" : "0";
    process.env.BREADBOARD_THROTTLE_MINIMIZED = name === "throttle" ? "1" : "0";
  };
  const summarize = (before, after) => ({
    ...cpuDelta(before, after), ...totals(after),
    samplerCpuMs: Math.round(1000 * (after.sampler.cpuSeconds - before.sampler.cpuSeconds)),
  });
  const save = (list, entry) => {
    list.push(entry);
    persist();
    console.log("pair", entry.pair, entry.arm, entry.usage.cpuSecondsPerMinute);
    assert.ok(entry.series.every(row => row.incorrect === 0), "unexpected pixels during handoff");
  };
  policy("control");
  await fullPool();
  for (let pair = 0; pair <= report.cycles; pair++) {
    const order = !pair ? ["control", "control"] : pair % 2 ? ["control", "coalesce"] : ["coalesce", "control"];
    for (const arm of order) {
      policy(arm);
      await resident(2); // prime the membership digest and the capture path
      const start = await measure("before-switches"), sent = sends();
      const series = await resident(50);
      const messages = sends() - sent;
      const usage = summarize(start, await measure("after-switches"));
      save(result.switching, { pair, arm, messages, usage, series });
    }
  }
  if (process.env.BREADBOARD_QA_SWITCHES_ONLY === "1") {
    report.switchesOnly = true;
    policy("control");
    return;
  }
  for (let pair = 0; pair <= report.cycles; pair++) {
    const arms = ["control", "throttle", "trim"];
    const shift = (pair - 1) % arms.length;
    const order = pair ? arms.slice(shift).concat(arms.slice(0, shift)) : ["control", "control"];
    if (pair > 3) order.reverse();
    for (const arm of order) {
      await fullPool();
      policy(arm);
      window.minimize();
      await until(() => window.isMinimized() && host.reducedPool, "minimize idle delay");
      await sleep(500);
      assert.equal(!!host.hiddenThrottle, arm === "throttle");
      assert.equal(host.unified.spareCount("app"), arm === "trim" ? 1 : 2);
      assert.equal(host.unified.spareCount("web"), arm === "trim" ? 0 : 1);
      const before = await measure("before-minimize-idle");
      await sleep(report.duration);
      const parked = await measure("after-minimize-idle");
      const usage = summarize(before, parked);
      const begin = performance.now();
      window.restore();
      await until(() => !window.isMinimized() && !host.hiddenThrottle, "restore");
      await until(async () => {
        const bitmap = await shell.capturePage({x:280,y:280,width:2,height:2});
        return bitmap.toBitmap().subarray(0,3).toString("hex") === "3d781a";
      }, "restored pixels");
      const restoreMs = Math.round((performance.now() - begin) * 10) / 10;
      const series = await resident(4);
      // Replenishment can run during these switches. Include the CPU cost
      // of relaunching guests and the post-restore process count separately.
      await fullPool();
      await sleep(250);
      const restored = await measure("after-restore");
      const previous = new Map(parked.processes.map(p => [p.pid, p]));
      // Include new guests from birth. Short-lived processes that exited
      // before the snapshot are missing, so this is a lower bound.
      const restoreCpuMs = restored.processes.reduce((sum, p) => {
        const old = previous.get(p.pid);
        return sum + 1000 * (p.cpuSeconds - (old?.started === p.started ? old.cpuSeconds : 0));
      }, 0);
      save(result.minimized, { pair, arm, usage, restoreMs, series,
        restoreCpuMs, restoreDurationMs: restored.sampledAt - parked.sampledAt,
        restoredPrivateBytes: totals(restored).privateBytes, restoredProcesses:restored.processes.length });
    }
  }
  policy("control");
};
