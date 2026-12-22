import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { stableGroup } from "../../desktop/tests/helpers/tab-resource-sampling.cjs";
import { compare, compareBroadcasts, compareGraphics, compareMixedWorkspaces, compareQuiet, compareSurfaces, compareWorkspaces, firstClickBudget, readingWindow, returnTimings, summarize } from "./summarize-residency.mjs";

test("tab presentation waits for acceptance and the requested group state", async () => {
  const source = readFileSync(new URL("./residency.ts", import.meta.url), "utf8");
  const { present } = await import("data:text/javascript;base64," +
    Buffer.from(stripTypeScriptTypes(source)).toString("base64"));
  const loose = { activeId: 1, presentedId: 1, tabs: [{ id: 1 }, { id: 2 }] };
  const paired = { activeId: 2, presentedId: 2, groups: [{ id: "pair", split: true }],
    tabs: loose.tabs.map(tab => ({ ...tab, groupId: "pair" })) };
  const split = { type: "split-tabs", id: 2, targetId: 1, side: "right" };
  const run = async (command, before, after, accepted) => {
    let send;
    let count = 0;
    let clock = 0;
    const bridge = {
      onTabsState(next) {
        send = next;
        next(before);
        return () => { count++; };
      },
      async tabs() {
        clock = 2;
        send(before);
        clock = 5;
        send(after);
        clock = 10;
        return accepted;
      },
      async getTabsState() { return after; },
    };
    const page = { evaluate: (fn, input) => runInNewContext(`(${fn})(input)`, {
      input, breadboardDesktop: bridge, performance: { now: () => clock },
      window: { setTimeout: fn => setTimeout(fn, 500), clearTimeout },
    }) };
    try {
      return await present(page, command, 2);
    } finally { assert.equal(count, 1); }
  };
  await assert.rejects(run(split, loose, paired, false), /Tab command rejected/);
  const opened = await run(split, loose, paired, true);
  assert.equal(opened.id, 2);
  assert.equal(opened.ms, 5);
  const closed = await run({ type: "group-action", groupId: "pair", action: "ungroup" }, paired, loose, true);
  assert.equal(closed.id, 1);
  assert.equal(closed.ms, 5);
});

test("workspace trials require matched helpers, a fixed controller and every first click in order", () => {
  const group = processes => ({ processes, expectedProcesses: processes, privateBytes: 1048576 * processes });
  const visits = count => Array.from({ length: count }, (_, i) => ({ target: i % 2, ready: 11, click: 15 }));
  const run = route => {
    const gardens = route ? 2 : 3;
    return {
      build: { manifest: "same" }, scenario: "workspace", arm: "defaults", pins: false, count: 3,
      display: { gpu: "enabled" }, complete: true, serviceErrors: { recommendations: 0, agencyAgents: 0 },
      workspace: { route, opens: visits(2), revisits: visits(2), alternating: visits(50) },
      samples: ["first", "opens", "opens-settle-start", "opens-settled", "revisits", "revisits-settle-start",
        "revisits-settled", "switched", "settle-start", "settled"].map((phase, i) => ({
        phase, elapsed: phase === "settled" ? 60100 : 15000, requests: i * 10, gpu: group(1), renderers: group(gardens + 1),
        cpu: { durationMs: phase === "settled" ? 60100 : 15000, matched: 4, cpuSecondsPerMinute: 5 },
        roles: { garden: group(gardens), voice: group(1) }, total: group(7), rendererAndGpu: group(gardens + 2),
      })),
    };
  };
  const a = summarize(run(false)), b = summarize(run(true));
  assert.equal(b.alternatingRequests, 10);
  assert.equal(compareWorkspaces(a, b).at(-1).combinedSavingsPct, 20);
  const mounted = run(true);
  mounted.workspace.route = false;
  mounted.workspace.frames = true;
  assert.equal(compareWorkspaces(a, summarize(mounted)).at(-1).combinedSavingsPct, 20);
  mounted.workspace.route = true;
  assert.throws(() => summarize(mounted), /Invalid workspace/);
  mounted.workspace.route = mounted.workspace.frames = false;
  mounted.workspace.history = true;
  assert.equal(compareWorkspaces(a, summarize(mounted)).at(-1).combinedSavingsPct, 20);
  for (const binding of ["fresh", "activity", "mounted"]) {
    const direct = run(true);
    direct.workspace.route = false;
    direct.workspace.binding = binding;
    for (const phase of ["opens", "revisits", "alternating"]) {
      direct.workspace[phase].forEach((row, i) => {
        row.views = binding === "fresh" ? 1 : phase === "opens" ? i + 1 : 2;
      });
    }
    const trial = summarize(direct);
    assert.equal(trial.phases.revisits.retainedViews, binding === "fresh" ? 1 : 2);
    assert.equal(compareWorkspaces(a, trial).at(-1).combinedSavingsPct, 20);
    direct.workspace.alternating.at(-1).views = 0;
    assert.throws(() => summarize(direct), /bound view count/);
    direct.workspace.binding = "unknown";
    assert.throws(() => summarize(direct), /Invalid workspace/);
  }
  const two = run(false);
  two.count = 9;
  two.workspace.recent = true;
  two.workspace.opens = Array.from({ length: 8 }, (_, target) =>
    ({ target, ready: 10, click: 12, rebound: target >= 2 }));
  two.workspace.revisits = two.workspace.opens.map(row => ({ ...row, rebound: true }));
  two.workspace.alternating = two.workspace.alternating.map((row, i) =>
    ({ ...row, rebound: i < 2, click: i < 2 ? 123 : 15 }));
  const recent = summarize(two).phases;
  assert.equal(recent.revisits.reboundClick.count, 8);
  assert.equal(recent.alternating.click.p95, 15);
  assert.equal(recent.alternating.reboundClick.p95, 123);
  assert.equal(recent.alternating.residentClick.count, 48);
  two.workspace.alternating[1].rebound = false;
  assert.throws(() => summarize(two), /replacement order/);
  const mixed = run(true);
  mixed.samples.at(-1).roles = { garden: group(2), browser: group(1) };
  assert.throws(() => compareWorkspaces(a, summarize(mixed)), /helper/);
  const missingHelper = run(true);
  delete missingHelper.samples.at(-1).roles.voice;
  assert.throws(() => summarize(missingHelper), /Unaccounted/);
  const gap = run(true);
  gap.samples.at(-1).cpu.durationMs--;
  assert.throws(() => summarize(gap), /CPU interval/);
  gap.samples.splice(8, 1);
  assert.throws(() => summarize(gap), /checkpoint/);
  const wrong = run(false);
  wrong.workspace.alternating[7].target = 0;
  assert.throws(() => summarize(wrong), /out-of-order/);
  const missing = run(true);
  missing.samples.at(-1).roles.garden.processes = 3;
  assert.throws(() => summarize(missing), /renderer count/);
  const short = run(true);
  short.samples.at(-1).elapsed = 59999;
  assert.throws(() => summarize(short), /settling interval/);
  assert.throws(() => firstClickBudget(a, b));
});

test("a doubled first-click p95 requires 40 percent lower commit at all three 26-tab checkpoints", () => {
  const report = (combinedBytes, p95) => ({
    build: { manifest: "fixed" }, count: 26, scenario: "soak", pins: true,
    population: [...Array(9).fill("garden"), ...Array(4).fill("pdf"), "terminal", "terminal", "plan",
      "settings", ...Array(9).fill("site")].map((role, i) => ({ role, kept: (i >= 1 && i <= 7) || i === 9 || i === 16 })),
    firstClicksMs: { count: 50, p95 },
    samples: [15, 30].map(m => ({ phase: "reading", elapsed: m * 60000, combinedBytes }))
      .concat([{ phase: "revisited", combinedBytes }, { phase: "settled-60", combinedBytes }]),
  });
  const control = report(4_000_000_000, 24.9), trial = report(2_400_000_000, 49.8);
  const exact = firstClickBudget(control, trial);
  assert(exact.allowDouble && exact.withinBudget && exact.limitMs === 49.8);
  const updated = firstClickBudget(control, report(2_800_000_000, 30));
  assert(updated.points.every(row => row.meets30Pct && !row.meets40Pct));
  assert.equal(updated.lowestReductionPct, 30);
  assert(!updated.allowDouble);
  const close = firstClickBudget(control, report(2_800_000_001, 24.9));
  assert(close.points.every(row => !row.meets30Pct && row.gapTo30Bytes === 1));
  assert(exact.points.every(row => row.shortfallBytes === 0));
  const gap = firstClickBudget(report(4_000_000_001, 24.9), report(2_401_048_576, 24.9));
  assert(gap.points.every(row => row.shortfallBytes === 1048576 && row.shortfallMiB === 1));
  assert(firstClickBudget(control, report(1_000_000_000, 24.9)).points.every(row => row.shortfallBytes === 0));
  assert(!firstClickBudget(control, report(2_000_000_000, 49.9)).withinBudget);
  for (const i of [0, 1, 2]) {
    const miss = structuredClone(trial);
    miss.samples[i].combinedBytes++;
    const result = firstClickBudget(control, miss);
    assert.equal(result.points[i].shortfallBytes, 1);
    assert.equal(result.points[i].reductionPct, 40);
    assert(!result.allowDouble && !result.withinBudget && result.limitMs === 24.9);
    delete miss.samples[i].combinedBytes;
    assert.throws(() => firstClickBudget(control, miss), /private bytes/);
  }
  const short = report => ({ ...report, scenario: "graphics-return" });
  assert(!firstClickBudget(short(control), short(trial)).allowDouble);
  assert.throws(() => firstClickBudget(control, { ...trial, pins: false }), /Mismatched/);
  const wrongRole = structuredClone(control);
  wrongRole.population[9].role = "site";
  assert.throws(() => firstClickBudget(wrongRole, wrongRole), /workload/);
  const changedPins = structuredClone(control);
  [changedPins.population[0].kept, changedPins.population[1].kept] = [true, false];
  assert.throws(() => firstClickBudget(changedPins, changedPins), /workload/);
  assert.throws(() => firstClickBudget(control, { ...trial, firstClicksMs: { count: 49, p95: 20 } }));
});

function mixedFixture(shared) {
  const phases = ["loaded", "reading-start", "reading", "revisited", "switched", "settled-15", "settled-60", "minimized", "restored"];
  const group = processes => ({ processes, expectedProcesses: processes, privateBytes: 1048576 * processes });
  const opens = [...Array(9).fill("garden"), ...Array(4).fill("pdf"), "terminal", "terminal",
    "plan", "settings", ...Array(9).fill("site")].map((role, i) => ({ role, kept: i >= 1 && i <= 7 || i === 9 || i === 16 }));
  const n = shared ? 20 : 26;
  return {
    build: { manifest: "same" }, scenario: "mixed-workspaces", arm: "defaults", pins: true, count: 26,
    display: { gpu: "enabled" }, complete: true, serviceErrors: { recommendations: 0, agencyAgents: 0 },
    mixed: { strategy: shared ? "activity" : "resident", shellTabs: n, pinnedShellTabs: shared ? 3 : 9,
      views: Array.from({ length: 87 }, (_, i) => shared ? Math.min(i + 1, 7) : 1) },
    backgroundChecks: opens.slice(1).filter(t => !t.kept && t.role !== "terminal")
      .map(t => ({ role: t.role, changed: true, captured: false })),
    opens, revisits: [...opens.slice(1), opens[0]].map(t => ({ ...t, replaced: false, ready: 11, click: 17 })),
    switches: Array(50).fill(10), firstClicks: Array(50).fill(19),
    pixels: Array(20).fill({ pixelMs: 21, clickMs: 25, other: 0, outgoing: 0 }),
    samples: phases.map(phase => ({
      phase, elapsed: phase === "reading" ? 60000 : 0, renderers: group(n + 1), gpu: group(1),
      roles: { garden: group(shared ? 3 : 9), site: group(9), terminal: group(2), pdf: group(4), plan: group(1),
        settings: group(1), voice: group(1) },
      total: group(n + 4), rendererAndGpu: group(n + 2),
      cpu: { durationMs: phase === "settled-15" ? 15000 : phase === "settled-60" ? 45000 : 60000,
        matched: n + 4, cpuSecondsPerMinute: 4 },
    })),
  };
}

test("standby trial requires every role, first keystroke, stable document and order reversal", () => {
  const report = mixedFixture(false);
  report.scenario = "spares";
  report.display.webgl = report.display.rasterization = "enabled";
  const modes = ["full", "small", "cold"];
  const orders = ["012", "210", "120", "021", "201", "102"];
  report.spares = orders.flatMap((order, round) => [...order].map(index => ({
    round, mode: modes[index], prepared: index !== "2", presentation: 40, firstKey: 50 + round,
    native: false, glassReady: true, verified: 26,
  })));
  const template = report.samples[2];
  const group = processes => ({ processes, privateBytes: processes * 1048576, expectedProcesses: processes });
  report.samples = report.spares.flatMap(({ round, mode }) => ["-start", ""].map(suffix => {
    const row = structuredClone(template);
    row.phase = "spare-" + round + "-" + mode + suffix;
    row.cpu.durationMs = row.elapsed = suffix ? 0 : 5100;
    row.roles["app-blank"] = group(mode === "full" ? 2 : 1);
    if (mode === "full") row.roles["browser-blank"] = group(1);
    if (mode !== "cold") row.roles["prepared-home"] = group(1);
    const count = Object.values(row.roles).reduce((sum, role) => sum + role.processes, 0);
    row.roles.gpu = row.gpu;
    row.renderers = group(count);
    row.rendererAndGpu = group(count + 1);
    row.total = group(count + 3);
    return row;
  }));
  const result = summarize(report);
  assert.equal(result.byMode.full.medians.firstKey, 52.5);
  assert.equal(result.byMode.small.spareMiB["app-blank"], 1);
  assert.equal(result.byMode.cold.spareMiB["prepared-home"], 0);
  assert.equal(result.byMode.full.medians.rendererMiB - result.byMode.cold.medians.rendererMiB, 3);
  const moderate = structuredClone(report);
  moderate.sparePolicy = "moderate";
  moderate.spares = [];
  moderate.samples = [];
  for (let round = 0; round < 6; round++) {
    for (const mode of round % 2 ? ["moderate", "full"] : ["full", "moderate"]) {
      moderate.spares.push({ ...report.spares[0], round, mode });
      for (const suffix of ["-start", ""]) {
        const row = structuredClone(report.samples[suffix ? 0 : 1]);
        row.phase = "spare-" + round + "-" + mode + suffix;
        if (mode === "moderate") {
          row.roles["app-blank"] = group(1);
          row.renderers = group(row.renderers.processes - 1);
          row.rendererAndGpu = group(row.renderers.processes + 1);
        }
        moderate.samples.push(row);
      }
    }
  }
  assert.equal(summarize(moderate).byMode.moderate.spareMiB["browser-blank"], 1);
  moderate.spares.splice(2, 2, moderate.spares[3], moderate.spares[2]);
  assert.throws(() => summarize(moderate), /alternating/);
  for (const change of [
    r => r.spares.pop(), r => { r.spares[0].verified--; }, r => { r.spares[2].prepared = true; },
    r => { r.spares[5].firstKey = 1; }, r => { r.spares[4].mode = "full"; },
    r => { r.samples[1].elapsed = 4500; }, r => { r.samples[2].roles["browser-blank"] = group(1); },
    r => { r.samples[3].roles["app-blank"].privateBytes++; },
    r => { r.samples[4].roles["prepared-home"] = group(1); },
    r => { r.samples[5].roles.site.processes--; r.samples[5].roles.voice.processes++; },
    r => { r.display.rasterization = "disabled"; },
  ]) {
    const broken = structuredClone(report);
    change(broken);
    assert.throws(() => summarize(broken));
  }
});

test("cycle measurements discard warmup and require every closure, click and matched population", () => {
  const report = mixedFixture(false);
  report.scenario = "cycles";
  report.cycles = Array.from({ length: 5 }, (_, i) => ({
    opened: 25, protected: 9, revisits: 26, closed: 25, released: (i + 1) * 25,
    returnClicks: Array(9).fill(60), switches: Array(50).fill(8), firstClicks: Array(50).fill(20),
  }));
  const full = report.samples[2];
  report.samples = report.cycles.flatMap((_, i) => ["loaded", "open-start", "open", "closed-start", "closed"]
    .map(name => {
      const sample = structuredClone(full);
      sample.phase = "cycle-" + name;
      if (name.startsWith("closed")) {
        sample.roles = { garden: sample.roles.voice, voice: sample.roles.voice };
        sample.renderers = { processes: 2, expectedProcesses: 2, privateBytes: 2 * 1048576 };
        sample.rendererAndGpu = { processes: 3, privateBytes: 3 * 1048576 };
      }
      sample.total.privateWorkingSetBytes = 1048576;
      sample.total.handles = i === 0 ? 500 : 100 + i;
      sample.total.gpuDedicatedBytes = 0;
      sample.total.gpuSharedBytes = 1048576 * (12 + i);
      sample.requests = i + 1;
      sample.categories = { session: i + 1 };
      for (const role of Object.values(sample.roles)) role.handles = 0;
      sample.roles.gpu = { ...sample.gpu, handles: 0 };
      sample.roles.other = {
        processes: sample.total.processes - sample.rendererAndGpu.processes,
        privateBytes: sample.total.privateBytes - sample.rendererAndGpu.privateBytes,
        handles: sample.total.handles,
      };
      return sample;
    }));
  const result = summarize(report);
  assert.deepEqual(result.changes.remaining.handles, { change: 3, risingEveryCycle: true });
  assert.equal(result.changes.open.gpuMiB.risingEveryCycle, false);
  assert.deepEqual(result.changes.remaining.sharedGpuMiB, { change: 3, risingEveryCycle: true });
  assert.equal(result.changes.remaining.dedicatedGpuMiB.change, 0);
  assert.equal(result.cycles.at(-1).released, 125);
  for (const change of [
    r => r.cycles.pop(),
    r => r.cycles[2].firstClicks.pop(),
    r => r.cycles[1].released--,
    r => r.samples[4].roles.garden.processes++,
    r => r.samples[7].elapsed--,
    r => r.samples[12].total.handles = null,
    r => delete r.samples[2].total.gpuDedicatedBytes,
    r => r.samples[19].total.gpuSharedBytes = -1,
    r => r.samples[7].roles.voice.handles++,
    r => r.samples[7].roles.other.privateBytes--,
    r => r.samples[4].categories.session++,
    r => r.samples.splice(14, 1),
  ]) {
    const broken = structuredClone(report);
    change(broken);
    assert.throws(() => summarize(broken));
  }
});

test("tile trials separate traced allocations and post-timing shell scroll observations", () => {
  function run(enabled, trace = false) {
    const r = mixedFixture(false);
    delete r.mixed;
    Object.assign(r.display, { chromium: "fixture", webgl: "enabled", rasterization: "enabled" });
    const bytes = enabled ? 1048576 : 2097152;
    const images = { bytes, byKind: { GpuRasterTile: { bytes, count: 2 } }, byRole: { garden: { bytes } } };
    const scroll = Array.from({ length: 48 }, (_, i) => ({
      delta: (i % 2 ? 4800 : 1600) * (i % 12 < 6 ? 1 : -1), pixelMs: i + 1, other: 0, outgoing: 1,
    }));
    return { ...r, scenario: trace ? "graphics" : "graphics-return", unlockEvicted: false,
      smallerInterestArea: enabled, tileDocuments: 26, scroll: trace ? undefined : scroll,
      allocationChecks: trace ? r.samples.filter(s => s.phase !== "reading-start")
        .map(({ phase }) => ({ phase, images, counters: { "gpu/shared_images": bytes } })) : [] };
  }
  const a = summarize(run(false)), b = summarize(run(true));
  assert.equal(compareGraphics(a, b)[5].combinedSavingsPct, 0);
  assert.equal(b.scroll[1600].outgoingSamples, 24);
  assert.equal(b.scroll[4800].firstMatchMs.p95, 46);
  assert.equal(returnTimings(a, b).rows.find(r => r.metric === "scroll1600").trialMs.count, 24);
  const c = summarize(run(false, true)), d = summarize(run(true, true));
  assert.equal(compareGraphics(c, d)[5].tileSavedMiB, 1);
  assert.throws(() => compareGraphics(a, d), /scenario/);
  assert.throws(() => compareGraphics(b, a), /experiment switches/);
  assert.throws(() => compareGraphics(a, { ...b, perSite: false }), /experiment switches/);
  const invalid = run(true, true);
  invalid.allocationChecks[0].images.byKind.GpuRasterTile.count = 0;
  assert.throws(() => summarize(invalid), /Missing raster tiles/);
  for (const change of [
    r => r.tileDocuments--, r => r.display.webgl = "disabled", r => r.optimizeSize = false,
    r => r.unlockEvicted = true, r => r.scroll.pop(), r => r.scroll[0].delta *= -1,
    r => r.scroll[0].other = -1, r => r.scroll[1].pixelMs = NaN,
  ]) {
    const broken = run(true);
    change(broken);
    assert.throws(() => summarize(broken));
  }
});

test("graphics timings pair the observed presentation interval with its own first click before ranking", () => {
  const report = mixedFixture(false);
  delete report.mixed;
  Object.assign(report, { scenario: "graphics-return", unlockEvicted: false, allocationChecks: [] });
  report.switches.fill(18.9, 0, 25);
  report.firstClicks.fill(30, 25);
  const result = summarize(report);
  assert.deepEqual(result.outsidePresentationMs, { count: 50, p50: 0.1, p95: 20, max: 20 });
  assert.equal(result.firstClicksMs.p95, 30);
  report.firstClicks[3] = 18.8;
  assert.throws(() => summarize(report), /shorter than its presentation/);
});

test("long renderer comparisons measure real idle time, protected pages and all post-idle returns", () => {
  function run(placement, arm = "defaults") {
    const r = mixedFixture(false);
    delete r.mixed;
    r.scenario = "soak";
    r.arm = arm;
    r.cadBlankOnly = arm === "defaults";
    r.tabEvents = { shared: arm === "defaults", verifiedGardens: 9 };
    r.backgroundChecks = r.opens.slice(1).map(t => ({ role: t.role, changed: true, captured: false }));
    r.pressure = { mode: placement ? "limit-six-small-heap-low-end" : "limit-control",
      lowEnd: placement, rendererLimit: placement ? "6" : "", shareSite: false, smallHeap: placement,
      inspectPartitions: true, verifiedDocuments: 26, events: [] };
    Object.assign(r.display, { chromium: "fixture", webgl: "enabled", rasterization: "enabled" });
    const template = r.samples[2];
    r.samples = ["reading-start", ...Array(30).fill("reading"), "revisited", "switched", "minimized-start",
      "minimized", "restored"].map((phase, i) => {
      const membership = [...r.opens.map(t => [t.role]), ["voice"]];
      if (phase === "reading" && i >= 11) membership[8] = ["shell-or-spare"];
      return { ...structuredClone(template), phase, elapsed: phase === "reading" ? i * 60000 : 0,
        membership, categories: { session: 2 }, requests: 2 };
    });
    r.revisits[7].replaced = true;
    return r;
  }
  const control = summarize(run(false)), trial = summarize(run(true)), rollback = summarize(run(false, "rollback"));
  assert.equal(compare(control, trial)[0].trialMiB, 28);
  assert.equal(compare(rollback, control)[0].defaultsMiB, 28);
  assert.equal(firstClickBudget(control, trial).allowDouble, false);
  assert.equal(trial.gardenReturnClicksMs.recreated.count, 1);
  assert.equal(trial.samples[15].membership.flat().filter(name => name === "garden").length, 8);
  assert.equal(returnTimings(control, trial).rows.find(row => row.metric === "firstCompositedMarker").trialMs.count, 20);
  assert.equal(returnTimings(control, trial).rows.find(row => row.metric === "site.click").trialMs.count, 9);
  const repo = candidate => {
    const report = run(candidate);
    delete report.tabEvents;
    report.repoDesktop = true;
    for (const file of ["desktop/.dev-electron/current/Breadboard.exe", "desktop/package.json", "desktop/dist/main/main.js",
      "desktop/dist/main/tab-manager.js", "dashboard/.next-desktop/standalone/server.js"]) report.build[file] = "a".repeat(64);
    return report;
  };
  assert.equal(compare(summarize(repo(false)), summarize(repo(true))).length, 3);
  assert.throws(() => summarize({ ...repo(false), tabEvents: { shared: true, verifiedGardens: 9 } }));
  assert.throws(() => summarize({ ...repo(true), build: control.build }), /repository desktop input/);
  assert.throws(() => compare(summarize(repo(false)), trial), /Mismatched build/);
  assert.throws(() => compare(rollback, trial));
  assert.throws(() => compare(control, control));
  assert.throws(() => firstClickBudget(trial, control));
  assert.throws(() => firstClickBudget({ ...control, pressure: undefined }, trial));
  for (const change of [
    r => r.pressure.verifiedDocuments--,
    r => r.pressure.events.push({ phase: "loaded", sent: true, elapsedMs: 1 }),
    r => r.pressure.mode = "critical",
    r => r.pressure.smallHeap = false,
    r => r.pressure.inspectPartitions = false,
    r => r.cadBlankOnly = false,
    r => delete r.revisits.find(v => v.role === "site").click,
    r => r.revisits.find(v => v.role === "site").click = 1,
    r => r.tabEvents.verifiedGardens--,
    r => r.tabEvents.shared = false,
    r => r.backgroundChecks.pop(),
    r => r.arm = "rollback",
    r => r.samples.splice(14, 1),
    r => r.samples[15].elapsed--,
    r => r.samples[16].cpu.durationMs--,
    r => r.samples[15].membership[0] = ["shell-or-spare"],
    r => r.samples[30].membership[12].push("site"),
    r => r.samples[31].membership[8] = ["shell-or-spare"],
    r => r.samples[32].membership.pop(),
    r => r.revisits[0].replaced = true,
    r => r.pixels.pop(),
    r => r.firstClicks.pop(),
  ]) {
    const raw = run(true);
    change(raw);
    assert.throws(() => summarize(raw), String(change));
  }
});

test("pressure comparisons verify both notifications, live documents, role totals and timing", () => {
  function run(mode) {
    const r = mixedFixture(false);
    delete r.mixed;
    Object.assign(r.display, { chromium: "fixture", webgl: "enabled", rasterization: "enabled" });
    for (const row of r.samples) Object.assign(row, { categories: { session: 2 }, requests: 2 });
    return { ...r, scenario: "graphics-return", unlockEvicted: false, allocationChecks: [],
      pressure: { mode, lowEnd: mode === "low-end", verifiedDocuments: 26, events: ["loaded", "switched"].map(phase =>
        ({ phase, elapsedMs: 1, sent: mode === "critical" })) } };
  }
  const a = summarize(run("control"));
  const b = summarize(run("critical"));
  const c = summarize(run("low-end"));
  assert.equal(compareGraphics(a, c)[5].combinedSavingsPct, 0);
  const withLimit = mode => {
    const r = run(mode);
    r.pressure.rendererLimit = { "limit-control": "", "site-low-end": "", "limit-six-low-end": "6",
      "limit-four-low-end": "4", "limit-six-small-heap-low-end": "6", "limit-four-small-heap-low-end": "4" }[mode] ?? "12";
    r.pressure.smallHeap = mode === "limit-six-small-heap-low-end" || mode === "limit-four-small-heap-low-end";
    r.pressure.inspectPartitions = true;
    r.pressure.lowEnd = mode.endsWith("low-end");
    r.pressure.shareSite = mode === "site-low-end";
    for (const row of r.samples) {
      row.membership = [...r.opens.map(t => [t.role]), ["voice"]];
      row.membership.at(-2).push("browser-blank");
      if (mode === "limit-control") continue;
      row.membership.shift();
      row.membership[0].push("garden");
      for (const group of [row.roles.garden, row.renderers, row.rendererAndGpu]) {
        group.processes--;
        group.expectedProcesses--;
        group.privateBytes -= 1048576;
      }
    }
    return r;
  };
  const base = summarize(withLimit("limit-control"));
  const counted = (mode, coalesce) => ({ ...withLimit(mode), broadcasts: {
    coalesce, sameRenderer: mode === "site-low-end", background: coalesce ? 50 : 950, direct: 250,
    pair: 100, flushes: 50,
  } });
  const control = summarize(counted("limit-control", false));
  const shared = summarize(counted("site-low-end", false));
  const events = (enabled, mode = "limit-control") => {
    const r = counted(mode, false);
    r.backgroundChecks = r.opens.slice(1).map(({ role }) => ({ role, changed: true, captured: false }));
    return { ...r, tabEvents: { shared: enabled, verifiedGardens: 9 } };
  };
  const individual = summarize(events(false)), grouped = summarize(events(true));
  const layout = policy => ({ ...events(true), layout: {
    policy, warmed: 25, returns: 25, sites: 9, resizedReturns: 0, lostScroll: 0, emptyReturns: 0,
    checks: ["loaded", "reading", "revisited", "settled", "restored"].map(phase => ({
      phase, bound: 25, inert: 21, skipped: policy === "skip" ? 21 : 0, collapsed: policy === "collapse" ? 21 : 0,
      zeroViewport: 0, resized: 0, scrollChanges: 0,
    })),
  } });
  const standard = summarize(layout("control")), collapsed = summarize(layout("collapse"));
  const timed = layout("control");
  timed.broadcasts.activation = { durations: Array(50).fill(1.43), sharedController: [false, false] };
  timed.switchTiming = { selections: Array(50).fill(11),
    inputs: Array.from({ length: 50 }, () => ({ locateMs: 3, inputMs: 4.65 })) };
  timed.firstClicks.splice(4, 3, 26, 21, 22);
  timed.switchTiming.selections[6] = 13;
  const timing = summarize(timed);
  const browser = structuredClone(timed);
  browser.browserBlocks = [false, true, true, false].map((filtered, i) => {
    for (const phase of ["browser-start-", "browser-end-"]) {
      const row = structuredClone(browser.samples.at(-1));
      row.phase = phase + i;
      row.cpu.durationMs = 8000;
      browser.samples.push(row);
    }
    return { filtered, sent: filtered ? 5 : 50, skipped: filtered ? 45 : 0,
      clicks: Array(50).fill(10 + i), siteReturns: Array(9).fill(25), pixels: structuredClone(timed.pixels) };
  });
  const diagnostic = summarize(browser);
  assert.equal(diagnostic.hiddenBrowser.pooled[1].skipped, 90);
  assert.deepEqual(diagnostic.hiddenBrowser.pooled[0].firstClicksMs, { count: 100, p50: 10, p95: 13, max: 13 });
  assert.equal(diagnostic.hiddenBrowser.pooled[1].pixels.throughClickMs.count, 40);
  assert.equal(diagnostic.hiddenBrowser.pooled[0].siteReturnsMs.count, 18);
  assert.throws(() => compareGraphics(timing, diagnostic), /paired browser/);
  for (const change of [
    r => delete r.browserBlocks, r => r.browserBlocks.pop(), r => r.browserBlocks[0].filtered = true,
    r => r.browserBlocks[0].skipped = 1, r => r.browserBlocks[1].clicks.pop(), r => r.browserBlocks[2].siteReturns.pop(),
    r => r.browserBlocks[3].pixels.pop(), r => r.samples.at(-3).membership.pop(), r => r.samples.at(-1).cpu.durationMs = 5,
  ]) {
    const r = structuredClone(browser);
    change(r);
    assert.throws(() => summarize(r));
  }
  assert.equal(timing.switchTiming.activateMs.p95, 1.4);
  assert.equal(timing.switchTiming.inputMs.p50, 4.7);
  assert.deepEqual(timing.switchTiming.atClickP95, {
    ordinal: 6, clickMs: 21, activateMs: 1.4, observeMs: 10, selectMs: 11, locateMs: 3, inputMs: 4.7,
  });
  assert.throws(() => compareGraphics(timing, collapsed), /Different switch instrumentation/);
  for (const change of [
    r => delete r.broadcasts.activation, r => delete r.switchTiming,
    r => r.broadcasts.activation.durations.pop(), r => r.broadcasts.activation.sharedController.fill(true),
    r => r.switchTiming.inputs.pop(), r => r.switchTiming.selections.pop(),
    r => r.switchTiming.inputs[0].locateMs = -1, r => r.switchTiming.inputs[0].inputMs = NaN,
    r => r.switchTiming.inputs[0].inputMs = 7, r => r.switchTiming.selections[1] = 8,
  ]) {
    const r = structuredClone(timed);
    change(r);
    assert.throws(() => summarize(r), /switch|placement|Switch/);
  }
  assert.equal(compareGraphics(standard, collapsed)[5].combinedSavingsPct, 0);
  assert.equal(compareGraphics(standard, summarize(layout("skip")))[5].combinedSavingsPct, 0);
  assert(standard.layout.stable);
  assert.throws(() => compareGraphics(grouped, collapsed), /layout options/);
  assert.throws(() => compareGraphics(collapsed, standard), /layout options/);
  for (const change of [
    r => r.layout.returns--, r => r.layout.sites--, r => r.layout.checks.pop(),
    r => r.layout.checks[0].collapsed--,
    r => r.layout.checks[2].bound--, r => r.layout.warmed--, r => r.layout.lostScroll = 10,
  ]) {
    const r = layout("collapse");
    change(r);
    assert.throws(() => summarize(r));
  }
  const resized = layout("collapse");
  resized.layout.checks[3].resized++;
  assert.equal(summarize(resized).layout.stable, false);
  const scrolled = layout("skip");
  scrolled.layout.lostScroll++;
  assert.equal(summarize(scrolled).layout.stable, false);
  const drift = layout("skip");
  drift.layout.checks[3].inert--;
  drift.layout.checks[3].skipped--;
  assert.throws(() => compareGraphics(standard, summarize(drift)), /hidden guest populations/);
  assert.throws(() => firstClickBudget(standard, summarize(drift)), /hidden guest populations/);
  const lateHelper = structuredClone(collapsed);
  lateHelper.samples.find(s => s.phase === "loaded").rendererRoles.voice = 0;
  assert.throws(() => firstClickBudget(standard, lateHelper), /renderer roles/);
  const cache = (mode, ...disabled) => ({ ...layout("control"), allocator: { mode, enabled: [], disabled } });
  const ordinary = summarize(cache("default"));
  const spans = summarize(cache("spans", "PartitionAllocLargeEmptySlotSpanRing"));
  const thread = summarize(cache("thread", "PartitionAllocLargeThreadCacheSize"));
  assert.equal(compareGraphics(ordinary, spans)[5].combinedSavingsPct, 0);
  assert.equal(compareGraphics(ordinary, thread)[5].combinedSavingsPct, 0);
  assert.throws(() => summarize(cache("arbitrary")), /Invalid allocator/);
  assert.throws(() => summarize(cache("thread")), /Unverified allocator/);
  assert.throws(() => summarize(cache("spans", "PartitionAllocLargeThreadCacheSize")), /Unverified allocator/);
  assert.throws(() => compareGraphics(standard, spans), /allocator cache options/);
  assert.throws(() => compareGraphics(spans, thread), /allocator cache options/);
  assert.throws(() => compareGraphics(ordinary, collapsed), /allocator cache options/);
  for (const mode of ["limit-six-small-heap-low-end", "limit-four-small-heap-low-end"]) {
    const prepared = coalesce => {
      const r = events(true, mode);
      return { ...r, layout: layout("control").layout, broadcasts: counted(mode, coalesce).broadcasts };
    };
    const full = summarize(prepared(false)), reduced = summarize(prepared(true));
    const triple = compareBroadcasts(standard, full, reduced);
    assert.equal(triple.incremental.fewerSends, 900);
    assert.equal(triple.combined.memory[0].processesSaved, 1);
    assert.equal(triple.combined.clickBudget.allowDouble, false);
    assert.throws(() => compareGraphics(grouped, full), /prepared renderer/);
    assert.throws(() => compareGraphics(ordinary, full), /allocator cache/);
    assert.throws(() => summarize({ ...prepared(true), layout: layout("skip").layout }), /layout trial/);
    assert.throws(() => summarize({ ...prepared(true), allocator: cache("default").allocator }), /allocator trials/);
    assert.throws(() => summarize({ ...prepared(true), layout: undefined }), /tab event/);
    const drift = prepared(false);
    drift.layout.checks[1].inert--;
    assert.throws(() => compareGraphics(standard, summarize(drift)), /hidden guest populations/);
    const unverified = prepared(true);
    unverified.pressure.smallHeap = false;
    assert.throws(() => summarize(unverified), /heap policy/);
  }
  const sharedProcesses = summarize(events(true, "site-low-end"));
  assert.equal(compareGraphics(individual, grouped)[0].combinedSavingsPct, 0);
  assert.equal(compareGraphics(grouped, sharedProcesses)[0].processesSaved, 1);
  assert.throws(() => compareGraphics(grouped, individual), /tab event policies/);
  assert.throws(() => compareGraphics(individual, sharedProcesses), /tab event policies/);
  assert.throws(() => compareGraphics(control, grouped), /focusEmulation/);
  const captured = events(true);
  captured.backgroundChecks.find(c => c.role === "terminal").captured = true;
  assert.throws(() => summarize(captured), /Captured background fixture/);
  const missing = events(true);
  missing.tabEvents.verifiedGardens--;
  assert.throws(() => summarize(missing), /Unverified tab event/);
  const changedGroup = structuredClone(grouped);
  changedGroup.samples.find(sample => sample.membership).membership[0].push("helper");
  assert.throws(() => compareGraphics(individual, changedGroup), /renderer groups/);
  const coalesced = summarize(counted("site-low-end", true));
  const result = compareBroadcasts(control, shared, coalesced);
  assert.equal(result.ordinary.clickBudget.allowDouble, false);
  assert.equal(result.combined.clickBudget.controlMs, control.firstClicksMs.p95);
  assert.equal(result.incremental.samePlacement, true);
  assert.equal(result.incremental.fewerSends, 900);
  assert.equal(result.incremental.fewerBackgroundSends, 900);
  assert.equal(coalesced.broadcasts.switchCpuSeconds, 4);
  const invalidCpu = counted("site-low-end", true);
  const switchCost = invalidCpu.samples.find(row => row.phase === "switched").cpu;
  switchCost.roleSeconds = { voice: 2 };
  assert.throws(() => summarize(invalidCpu), /attribution/);
  switchCost.durationMs = 0;
  assert.throws(() => summarize(invalidCpu), /interval/);
  assert.throws(() => compareGraphics(base, coalesced), /instrumentation/);
  assert.throws(() => compareBroadcasts(control, coalesced, shared), /broadcast policies/);
  assert.throws(() => compareBroadcasts(control, shared, summarize(counted("limit-six-low-end", true))),
    /broadcast policies/);
  const moved = structuredClone(coalesced);
  const groups = moved.samples[0].membership;
  groups.find(group => group.includes("voice")).push(groups[0].pop());
  assert.equal(compareBroadcasts(control, shared, moved).incremental.samePlacement, false);
  assert.throws(() => summarize(counted("limit-control", true)), /configuration/);
  for (const change of [{ flushes: 0 }, { background: -1 }, { pair: 49 }, { pair: 500 }, { sameRenderer: 1 }]) {
    const r = counted("site-low-end", true);
    Object.assign(r.broadcasts, change);
    assert.throws(() => summarize(r));
  }
  for (const mode of ["limit", "limit-low-end", "limit-six-low-end", "limit-four-low-end",
    "limit-six-small-heap-low-end", "limit-four-small-heap-low-end", "site-low-end"]) {
    const candidate = summarize(withLimit(mode));
    const row = compareGraphics(base, candidate)[4];
    assert.equal(row.largestSharedGroup, 2);
    assert.equal(row.processesSaved, 1);
    assert.equal(row.rendererSavingsMiBByRole, undefined);
    assert.throws(() => compareGraphics(a, candidate));
    const changed = withLimit(mode);
    changed.samples[2].membership[0].push("site");
    assert.throws(() => summarize(changed), /browser site/);
    const unknown = withLimit(mode);
    unknown.samples[2].membership.at(-2)[1] = "shell-or-spare";
    assert.throws(() => summarize(unknown), /unclassified/);
    const mixed = withLimit(mode);
    mixed.samples[2].membership[0].push("browser-blank");
    assert.throws(() => summarize(mixed), /browser site/);
    const unchecked = withLimit(mode);
    delete unchecked.pressure.inspectPartitions;
    assert.throws(() => summarize(unchecked), /partition checks/);
    const wrongLimit = withLimit(mode);
    wrongLimit.pressure.rendererLimit = "10";
    assert.throws(() => summarize(wrongLimit), /renderer limit/);
    const wrongSite = withLimit(mode);
    wrongSite.pressure.shareSite = !wrongSite.pressure.shareSite;
    assert.throws(() => summarize(wrongSite), /site policy/);
    const wrongHeap = withLimit(mode);
    wrongHeap.pressure.smallHeap = !wrongHeap.pressure.smallHeap;
    assert.throws(() => summarize(wrongHeap), /heap policy/);
    if (candidate.pressure.smallHeap) {
      const uncheckedControl = withLimit("limit-control");
      delete uncheckedControl.pressure.smallHeap;
      assert.throws(() => compareGraphics(summarize(uncheckedControl), candidate), /control heap/);
    }
  }
  assert.throws(() => compareGraphics(b, c), /experiment switches/);
  assert.equal(compareGraphics(a, b)[5].rendererSavingsMiBByRole.pdf, 0);
  assert.equal(firstClickBudget(a, b).allowDouble, false);
  assert.throws(() => compareGraphics(b, a), /experiment switches/);
  assert.throws(() => compareGraphics(a, { ...b, perSite: true }), /experiment switches/);
  for (const change of [
    r => r.pressure.events.pop(),
    r => r.pressure.events[0].sent = false,
    r => r.pressure.verifiedDocuments--,
    r => r.pressure.mode = "unknown",
    r => r.pressure.lowEnd = true,
    r => delete r.pressure.lowEnd,
    r => delete r.display.webgl,
    r => r.display.webgl = "disabled_software",
    r => r.display.rasterization = "unavailable_software",
    r => r.samples[3].categories.session--,
    r => r.perSite = false,
    r => r.revisits[8].replaced = true,
    r => r.samples[4].roles.pdf.privateBytes--,
    r => r.samples[5].cpu.durationMs--,
  ]) {
    const broken = run("critical");
    change(broken);
    assert.throws(() => summarize(broken));
  }
});

test("mixed workspace runs preserve every protected view and cannot earn the 26-tab allowance", () => {
  const run = mixedFixture;
  const a = summarize(run(false)), b = summarize(run(true));
  assert.equal(compareMixedWorkspaces(a, b).at(-1).combinedSavedMiB, 6);
  assert.equal(compareMixedWorkspaces(a, b).at(-1).gardenSavedMiB, 6);
  assert.equal(compareMixedWorkspaces(a, b).at(-1).remainingTo40MiB, 5.2);
  const missingBytes = run(true);
  missingBytes.samples[4].roles.pdf.privateBytes--;
  assert.throws(() => summarize(missingBytes), /private bytes do not reconcile/);
  assert.equal(returnTimings(a, b).rows[0].metric, "alternatingReady");
  assert.throws(() => firstClickBudget(a, b));
  const missed = run(true);
  missed.mixed.views[23]--;
  assert.throws(() => summarize(missed), /protected workspace/);
    const tooEarly = run(true);
    tooEarly.samples.find(s => s.phase === "settled-60").cpu.durationMs--;
    assert.throws(() => summarize(tooEarly), /settling intervals/);
    const outOfOrder = run(true);
    outOfOrder.samples.reverse();
    assert.throws(() => summarize(outOfOrder));
  const fewer = run(true);
  fewer.samples[4].roles.pdf.processes--;
  assert.throws(() => summarize(fewer), /pdf/);
  const unpinned = run(true);
  unpinned.mixed.pinnedShellTabs--;
  assert.throws(() => summarize(unpinned));
  const partial = run(true);
  partial.pixels.pop();
  assert.throws(() => summarize(partial), /compositor/);
  const different = run(true);
  different.samples[4].roles.helper = different.samples[4].roles.voice;
  delete different.samples[4].roles.voice;
  assert.throws(() => compareMixedWorkspaces(a, summarize(different)), /non-Garden/);
});

test("process sharing matches all documents and helpers while counting each process only once", () => {
  const phases = ["loaded", "reading", "revisited", "switched", "settled-15", "settled-60", "minimized", "restored"];
  const report = (perSite, groups) => ({
    build: { manifest: "same" }, scenario: "graphics-return", unlockEvicted: false, perSite,
    samples: phases.map(phase => ({ phase, combinedMiB: 200, gpuMiB: 100, rendererMiB: 100,
      treeCommitMiB: 300, renderers: groups.length, membership: groups })),
  });
  const a = report(false, [["garden"], ["garden"], ["voice"], ["site"]]);
  const b = report(true, [["garden", "garden", "voice"], ["site"]]);
  const row = compareGraphics(a, b)[0];
  assert.equal(row.processesSaved, 2);
  assert.equal(row.largestSharedGroup, 3);
  assert.throws(() => compareGraphics(a, report(true, [["garden", "voice"], ["site"]])), /page population/);
  assert.throws(() => compareGraphics(a, { ...b, optimizeSize: true }), /experiment switches/);
  assert.throws(() => compareGraphics(b, a), /experiment switches/);
});

test("graphics comparisons keep the traced and timing sessions separate and match renderer roles", () => {
  const phases = ["loaded", "reading", "revisited", "switched", "settled-15", "settled-60", "minimized", "restored"];
  const report = (unlockEvicted, bytes) => ({ scenario: "graphics", build: { manifest: "same" }, unlockEvicted,
    samples: phases.map(phase => ({ phase, gpuMiB: 50, combinedMiB: 200, renderers: 36, rendererRoles: { garden: 9 } })),
    allocationChecks: phases.map(phase => ({ phase, images: { bytes } })) });
  const a = report(false, 2097152), b = report(true, 1048576);
  assert.equal(compareGraphics(a, b)[5].sharedImageSavingsMiB, 1);
  assert.throws(() => compareGraphics(a, { ...b, scenario: "graphics-return" }), /scenario/);
  assert.throws(() => compareGraphics(a, a));
  const normal = { ...a, optimizeSize: false };
  const small = { ...b, optimizeSize: true, unlockEvicted: false };
  for (const s of a.samples) Object.assign(s, { rendererMiB: 150, treeCommitMiB: 500 });
  for (const s of b.samples) Object.assign(s, { rendererMiB: 141, treeCommitMiB: 493, combinedMiB: 191 });
  assert.deepEqual(compareGraphics(normal, small)[1], {
    phase: "reading", combinedSavedMiB: 9, gpuSavedMiB: 0, sharedImageSavingsMiB: 1,
    rendererSavedMiB: 9, treeSavedMiB: 7,
  });
  for (const pair of [[small, normal], [normal, normal], [normal, b], [a, small],
    [normal, { ...small, unlockEvicted: true }]]) {
    assert.throws(() => compareGraphics(...pair), /experiment switches/);
  }
  b.samples[4].rendererRoles.garden = 8;
  assert.throws(() => compareGraphics(a, b), /renderer roles/);
});

test("heap observations reconcile renderer roles, private bytes and a separate CPU interval", () => {
  const phases = ["loaded", "reading", "revisited", "switched", "settled-15", "settled-60", "minimized", "restored"];
  const opens = Array.from({ length: 26 }, (_, i) => ({ role: i < 9 ? "garden" : "site", kept: i < 9 }));
  const group = processes => ({ processes, expectedProcesses: processes, privateBytes: 1048576 * processes });
  const imageGroup = { garden: { bytes: 42 } };
  const run = () => ({
    scenario: "graphics", arm: "defaults", pins: true, unlockEvicted: false, optimizeSize: false,
    count: 26, complete: true, display: { gpu: "enabled" }, opens,
    backgroundChecks: opens.filter(v => !v.kept).map(v => ({ ...v, changed: true, captured: false })),
    switches: Array(50).fill(5), firstClicks: Array(50).fill(15),
    revisits: [...opens.slice(1), opens[0]].map(v => ({ ...v, ready: 10, click: 15, replaced: false })),
    samples: ["loaded", "reading-start", ...phases.slice(1)].map(phase => ({
      phase, elapsed: phase === "reading" ? 60000 : 0, renderers: group(26), gpu: group(1),
      roles: { garden: group(9), site: group(17), gpu: group(1) }, rendererAndGpu: group(27), total: group(28),
      cpu: { durationMs: 60000, matched: 28, cpuSecondsPerMinute: phase === "reading" ? 3 : 72 },
    })),
    allocationChecks: phases.map(phase => ({
      phase, counters: { "gpu/shared_images": 42 }, images: { bytes: 42, byKind: imageGroup, byRole: imageGroup },
      renderers: { garden: { processes: 9, v8: 8, "v8/main/heap": 7, mainHeapOccupied: 6 }, site: { processes: 17 } },
    })),
  });
  const report = summarize(run());
  assert.equal(report.reading.cpuSecondsPerMinute, 3);
  assert.equal(report.allocationChecks[0].renderers.garden.privateBytes, group(9).privateBytes);
  const partial = run();
  partial.allocationChecks[2].renderers.garden.processes--;
  assert.throws(() => summarize(partial), /Renderer allocation coverage/);
  const wrong = run();
  wrong.samples[0].roles.site.privateBytes++;
  assert.throws(() => summarize(wrong));
  assert.throws(() => summarize({ ...run(), unlockEvicted: true }), /Mixed experiment/);
  assert.throws(() => summarize({ ...run(), scenario: "graphics-return" }), /Trace found/);
});

test("quiet comparison isolates the minimized window and checks coverage, build and elapsed time", () => {
  const series = (phase, value) => Array.from({length: phase === "reading" ? 11 : 6}, (_, i) => ({
    phase: i ? phase : phase + "-start",
    elapsed: i * 60000,
    cpu: { durationMs: 60000, matched: 2, cpuSecondsPerMinute: i ? value : 5000 },
    renderers: 20, combinedMiB: value * 10, treeCommitMiB: 2000, treeRamMiB: null,
  }));
  const report = (arm, value) => {
    const samples = [...series("reading", 20), ...series("minimized", value)];
    samples[10].combinedMiB = 100 * value;
    return { scenario: "quiet", arm, samples, build: { manifest: "fixed" },
      reading: readingWindow(samples, 0, 5), afterIdleThreshold: readingWindow(samples, 5, 10),
      minimized: readingWindow(samples, 0, 5, "minimized") };
  };
  const a = report("rollback", 10), b = report("defaults", 5);
  const result = compareQuiet(a, b);
  assert.equal(result.minimized.cpuReductionPct, 50);
  assert.equal(result.minimized.combinedCommitReductionPct, 50);
  assert.equal(result.minimized.treeRamReductionPct, null);
  assert.equal(result.reading.cpuReductionPct, 0);
  assert.equal(result.reading.combinedCommitReductionPct, 0);
  assert.equal(result.afterIdleThreshold.combinedCommitReductionPct, 50);
  assert.throws(() => compareQuiet(a, { ...b, afterIdleThreshold: b.reading }), /afterIdleThreshold/);
  assert.equal(compareQuiet(report("rollback", 0), b).minimized.cpuReductionPct, null);
  assert.throws(() => compareQuiet(a, { ...b, build: {} }), /build/);
  assert.throws(() => readingWindow(a.samples.filter(s => s.phase !== "minimized-start"), 0, 5, "minimized"), /Missing minute/);
});

test("CPU attribution covers each measured interval and reconciles with total CPU", () => {
  const samples = [0, 60500, 120000].map((elapsed, i) => ({
    phase: "reading", elapsed,
    cpu: !i ? null : { durationMs: i === 1 ? 60500 : 59500, matched: 3, cpuSecondsPerMinute: 60,
      roleSeconds: { garden: i === 1 ? 20.5 : 19.5, gpu: 10, other: 30 } },
  }));
  const window = () => readingWindow(samples, 0, 2);
  assert.deepEqual(window().cpuSecondsPerMinuteByRole, { garden: 20, gpu: 10, other: 30 });
  samples[2].cpu.roleSeconds.gpu++;
  assert.throws(window, /Role CPU/);
  delete samples[2].cpu.roleSeconds;
  assert.throws(window, /Missing role/);
});

test("covered graphics require bound guests, unchanged documents, first input and a real visibility change", () => {
  const garden = { role: "garden", kept: false };
  const group = { processes: 1, expectedProcesses: 1, privateBytes: 1048576 };
  const sample = { elapsed: 60_100, renderers: { ...group, processes: 6, expectedProcesses: 6 }, gpu: group,
    roles: { garden: { processes: 5 }, "prepared-home": group },
    rendererAndGpu: { processes: 7, privateBytes: 2097152 }, total: { privateBytes: 3145728 } };
  const run = hidden => ({
    scenario: "surfaces", build: { shell: "same" }, arm: "defaults", pins: false, hideCovered: !!hidden,
    count: 5, complete: true, display: { gpu: "enabled" },
    opens: Array(5).fill(garden), switches: Array(50).fill(5), firstClicks: Array(50).fill(15),
    backgroundChecks: Array(4).fill({ role: "garden", changed: true, captured: false }),
    surfaceChecks: ["opened","reading","switched","settled"].map(phase => ({ phase,
      bound: 4, hidden, inert: hidden, shown: 4 - hidden, targetable: 4 - hidden })),
    samples: ["reading","revisited","switched","settled","restored"].map(phase => ({ ...sample, phase })),
    revisits: Array(5).fill({ ...garden, ready: 10, click: 20, replaced: false }),
    rapid: Array(10).fill({ pending: false, inputMs: 42 }),
    pixels: Array(20).fill({ pixelMs: 17, clickMs: 30, other: 0, outgoing: 1 }),
  });
  const control = summarize(run(0)), hidden = summarize(run(3));
  assert.throws(() => summarize({ ...run(0), serviceErrors: { recommendations: 1, agencyAgents: 0 } }),
    /failed dashboard requests/);
  assert.throws(() => summarize({ ...run(0), build: { "qa/autonomous/scenarios.json": "fixture" } }),
    /Missing service checks/);
  const warmup = run(0);
  warmup.samples.unshift({ ...sample, phase: "first", roles: { garden: group } });
  assert.equal(summarize(warmup).samples[0].phase, "first");
  assert.throws(() => summarize({ ...run(0),
    samples: run(0).samples.map(s => ({ ...s, roles: { garden: group } })) }), /resident Garden/);
  assert.equal(compareSurfaces(control, hidden).length, 5);
  assert.throws(() => compareSurfaces(control, { ...hidden,
    samples: hidden.samples.map(s => ({ ...s, rendererRoles: { garden: 5, helper: 1 } })) }), /renderer roles/);
  assert.equal(hidden.pixels.outgoingSamples, 20);
  assert.equal(returnTimings(control, hidden).rows.find(r => r.metric === "firstCompositedMarker").hiddenMs.p95, 17);
  assert.throws(() => summarize({ ...run(3), pixels: [] }), /compositor/);
  assert.throws(() => summarize({ ...run(3), pixels: Array(20).fill({pixelMs: 100, clickMs: 1, other: 0, outgoing: 0}) }), /sequence/);
  assert.throws(() => compareSurfaces(control, { ...hidden, surfaceChecks: control.surfaceChecks }), /No extra/);
  assert.throws(() => compareSurfaces(control, { ...hidden, build: { shell: "other" } }), /Mismatched build/);
  assert.throws(() => summarize({ ...run(3), rapid: [] }));
  assert.throws(() => summarize({ ...run(3), revisits: run(3).revisits.map(t => ({...t, replaced:true})) }), /recreated/);
  assert.throws(() => summarize({ ...run(3), surfaceChecks: run(3).surfaceChecks.map(s => ({ ...s, inert:0 })) }), /visibility/);
});

test("weight CPU by elapsed time and expose churn without counting the warmup", () => {
  const samples = [300000, 366000, 420000].map((elapsed, i) => ({
    elapsed, phase: "reading", requests: 40 + i, handles: 140 - i,
    cpu: { durationMs: [60000, 66000, 54000][i], cpuSecondsPerMinute: [300, 10, 20][i],
      matched: 4, exited: i === 1 ? 1 : 0, entered: 0 },
  }));
  const result = readingWindow(samples, 5, 7);
  assert.equal(result.cpuSecondsPerMinute, 14.5);
  assert.equal(result.requests, 2);
  assert.equal(result.handlesChange, -2);
  assert.equal(result.intervalsWithChurn, 1);
  assert.equal(result.minFreeCommitMiB, null);
  assert.throws(() => readingWindow(samples.slice(1), 5, 7), /Missing minute/);
  for (const change of [{ matched: 0 }, { durationMs: 1 }, { cpuSecondsPerMinute: null }]) {
    assert.throws(() => readingWindow(samples.map((s, i) => i === 1 ?
      { ...s, cpu: { ...s.cpu, ...change } } : s), 5, 7), /discontinuous/);
  }
});

test("flag slower first clicks even if shell timing improves or pages change residency", () => {
  const timing = { count: 50, p50: 20, p95: 35, max: 40 };
  const before = { switchesMs: timing, firstClicksMs: timing, revisits: [
    { role: "garden", kept: false, replaced: false, ready: 20, click: 28 },
    { role: "pdf", kept: true, replaced: false, ready: 21 },
  ] };
  const after = { ...before, switchesMs: { ...timing, p95: 30 }, firstClicksMs: { ...timing, p95: 35.1 },
    revisits: [{ ...before.revisits[0], replaced: true, click: 80 }, before.revisits[1]] };
  const result = returnTimings(before, after);
  assert.equal(result.extraReloads, 1);
  assert.deepEqual(result.rows.map(row => row.slower), [[], ["p95"], [], ["p50", "p95"], []]);
  assert.throws(() => returnTimings(before, { ...after, revisits: after.revisits.slice(1) }));
  assert.throws(() => returnTimings(before, { ...after, firstClicksMs: { ...timing, count: 49 } }));
});

test("reject missing counters, recycled processes and unclassified graphics", () => {
  const processes = { rendererPids: [2,3], gpuPids: [7], creation: { 2: 10, 3: 11, 7: 12 } };
  const rows = [2,3,7].map(pid => ({ pid, privateBytes: 120, started: "1" }));
  assert(stableGroup(processes, processes, rows));
  for (const change of [{ gpuPids: [] }, { rendererPids: [2] }, { creation: { 2: 11, 3: 11, 7: 12 } }]) {
    assert(!stableGroup(processes, { ...processes, ...change }, rows));
  }
  assert(!stableGroup(processes, processes, rows.slice(0, 2)));
  assert(!stableGroup(processes, processes, rows.map(row => ({ ...row, privateBytes: null }))));
  const overlap = { ...processes, gpuPids: [2] };
  assert(!stableGroup(overlap, overlap, rows));
});

test("require actual reloads, correct first clicks and complete rapid typing drills", () => {
  const garden = { role: "garden", kept: false };
  const group = { processes: 1, expectedProcesses: 1, privateBytes: 1048576 };
  const sample = { phase: "reading", elapsed: 660_500, renderers: group, gpu: group,
    rendererAndGpu: { processes: 2, privateBytes: 2097152 }, total: { privateBytes: 3145728 } };
  const report = { scenario: "return", count: 5, complete: true, display: { gpu: "enabled" },
    focusCheck: { changed: true, before: { captured: true }, after: { captured: false } },
    opens: Array(5).fill(garden), switches: Array(50).fill(5), firstClicks: Array(50).fill(15),
    samples: [sample], revisits: Array.from({ length: 5 }, (_, i) =>
      ({ ...garden, ready: 10, click: i ? 20 : 350, replaced: i === 0 })) };
  assert.equal(summarize(report).gardenReturnClicksMs.recreated.p50, 350);
  assert.throws(() => summarize({ ...report, focusCheck: null }), /capture check/);
  assert.throws(() => summarize({ ...report, samples: [{ ...sample, elapsed: 5000 }] }), /reading period/);
  const warm = report.revisits.map(v => ({ ...v, replaced: false }));
  assert.throws(() => summarize({ ...report, revisits: warm }), /reloaded/);
  assert.throws(() => summarize({ ...report, revisits: warm.map(v => ({ ...v, click: 9 })) }), /input/);
  const rapid = { ...report, scenario: "rapid", revisits: warm,
    idleGarden: { hidden: true }, reopened: Array(5).fill({ ready: 375, click: 400 }),
    rapid: Array.from({length: 10}, (_, i) => ({ pending: i < 4, inputMs: 20 + i })) };
  assert.equal(summarize(rapid).rapid.intermediatePending, 4);
  assert.equal(summarize(rapid).explicitReopen.firstClickMs.count, 5);
  assert.throws(() => summarize({ ...rapid, reopened: [] }));
  assert.throws(() => summarize({ ...rapid, rapid: rapid.rapid.slice(1) }));
  const soak = { ...report, scenario: "soak", backgroundChecks: Array(4).fill(
    { role: "garden", changed: true, captured: false }) };
  assert.equal(summarize(soak).focusEmulation.released, 4);
  assert.throws(() => summarize({ ...soak, backgroundChecks: soak.backgroundChecks.slice(1) }));
  assert.throws(() => summarize({ ...soak, backgroundChecks: soak.backgroundChecks.map(v => ({ ...v, captured: true })) }));
});

test("compare like-for-like builds, populations, protection and timed returns", () => {
  const fixture = (arm, value) => ({ arm, scenario: "soak", display: { refresh: 60 },
    processors: 16, pins: true, count: 26, population: [{ role: "pdf", kept: true }],
    build: { manifest: "same" }, samples: [
      { phase: "reading", elapsed: 900_000, combinedMiB: value },
      { phase: "reading", elapsed: 1800_000, combinedMiB: value },
      { phase: "revisited", combinedMiB: 2900 },
    ] });
  const a = fixture("rollback", 4000), b = fixture("defaults", 2400);
  assert.deepEqual(compare(a,b).map(row => row.reductionPercent), [40,40,0]);
  for (const mismatch of [{ pins: false }, { build: { manifest: "changed" } }, { samples: b.samples.slice(1) },
    { scenario: "close-gardens" }, { population: [] }, { focusEmulation: { checked: 1, released: 1 } }]) {
    assert.throws(() => compare(a, { ...b, ...mismatch }));
  }
  assert.throws(() => summarize({ ...a, complete: false }), /Incomplete/);
});
