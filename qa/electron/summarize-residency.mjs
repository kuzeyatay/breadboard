// Input files are the isolated tab-residency.json reports. Only aggregate
// measurements leave the disposable QA runs. Do not mix close and soak runs.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { allocatorFeatures, preparedRendererTrial, rendererPolicy, soakRendererTrial } from "./renderer-policy.cjs";
import { comparePointerTimers, summarizeActivity } from "./idle-renderers.cjs";

const mib = value => Math.round(value / 1048576 * 100) / 100;
const quantiles = values => {
  assert(values.length && values.every(value => Number.isFinite(value) && value >= 0));
  const sorted = [...values].sort((a, b) => a - b);
  return { count: values.length, p50: sorted[Math.ceil(sorted.length * .5) - 1],
    p95: sorted[Math.ceil(sorted.length * .95) - 1], max: sorted.at(-1) };
};

function switchBreakdown({ switchTiming, broadcasts, switches, firstClicks }) {
  const { durations, sharedController } = broadcasts.activation;
  const { selections, inputs } = switchTiming;
  assert([durations, selections, inputs].every(v => Array.isArray(v) && v.length === switches.length),
    "Incomplete switch instrumentation");
  assert(Array.isArray(sharedController) && sharedController.length === 2 &&
    sharedController.every(b => typeof b === "boolean") &&
    (broadcasts.sameRenderer ? sharedController[0] === sharedController[1] : !sharedController.every(Boolean)),
    "Inconsistent controller placement");
  // The driver observes IPC responses in the base Garden. Main-process
  // activation can overlap that observation. Do not sum those intervals.
  const round = n => Math.round(n * 10) / 10;
  const stats = values => {
    assert(values.every(n => Number.isFinite(n) && n >= 0), "Invalid switch stage duration");
    return quantiles(values.map(round));
  };
  const result = {
    sharedController, activateMs: stats(durations), selectMs: stats(selections),
    locateMs: stats(inputs.map(t => t.locateMs)), inputMs: stats(inputs.map(t => t.inputMs)),
  };
  // Host time is rounded to tenths of a millisecond and measured on another clock.
  assert(selections.every((ms, i) => switches[i] <= ms + .2 &&
    ms + inputs[i].locateMs + inputs[i].inputMs <= firstClicks[i] + .2 &&
    durations[i] <= firstClicks[i] + .2), "Switch stage exceeds its enclosing interval");
  // Keep the measurements from the same observation at the p95 rank.
  // The slowest activation, selection and input may be different switches.
  const ordered = firstClicks.map((_, i) => i).sort((a, b) => firstClicks[a] - firstClicks[b]);
  const i = ordered[Math.ceil(ordered.length * .95) - 1];
  result.atClickP95 = {
    ordinal: i + 1, clickMs: firstClicks[i], activateMs: round(durations[i]),
    observeMs: switches[i], selectMs: round(selections[i]),
    locateMs: round(inputs[i].locateMs), inputMs: round(inputs[i].inputMs),
  };
  return result;
}

function pixelStats(rows) {
  assert(rows.every(r => [r.outgoing, r.other].every(n => Number.isSafeInteger(n) && n >= 0)),
    "Invalid pixel sequence");
  return {
    firstMatchMs: quantiles(rows.map(r => r.pixelMs)),
    outgoingSamples: rows.reduce((n, r) => n + r.outgoing, 0),
    otherSamples: rows.reduce((n, r) => n + r.other, 0),
  };
}

function hiddenBrowserStats(report, samples) {
  const { browserBlocks: blocks } = report;
  assert(report.switchTiming && report.broadcasts.coalesce === false && report.layout.policy === "control",
    "Unexpected hidden browser setup");
  assert.deepEqual(blocks.map(b => b.filtered), [false, true, true, false], "Unbalanced browser blocks");
  const intervals = samples.slice(-8);
  const restored = samples.at(-9);
  assert.equal(restored.phase, "restored");
  const membership = report.samples.at(-9).membership;
  for (const [i, row] of intervals.entries()) {
    assert.equal(row.phase, "browser-" + (i % 2 ? "end-" : "start-") + Math.floor(i / 2));
    assert.deepEqual(report.samples.at(i - 8).membership, membership, "Renderer assignment changed during browser trial");
    assert(row.renderers === restored.renderers && row.gpuProcesses === restored.gpuProcesses);
  }
  const measure = rows => {
    const clicks = rows.flatMap(b => b.clicks), pixels = rows.flatMap(b => b.pixels);
    const totals = key => rows.reduce((sum, b) => sum + b[key], 0);
    const seconds = rows.reduce((sum, b) => {
      const { cpu } = intervals[blocks.indexOf(b) * 2 + 1];
      assert(cpu?.matched > 0 && Number.isFinite(cpu.durationMs) && cpu.durationMs >= b.clicks.length * 125 &&
        Number.isFinite(cpu.cpuSecondsPerMinute) && cpu.cpuSecondsPerMinute >= 0, "Invalid browser CPU window");
      return sum + cpu.cpuSecondsPerMinute * cpu.durationMs / 60_000;
    }, 0);
    return {
      filtered: rows[0].filtered, sent: totals("sent"), skipped: totals("skipped"),
      cpuSeconds: Number(seconds.toFixed(3)), firstClicksMs: quantiles(clicks),
      siteReturnsMs: quantiles(rows.flatMap(b => b.siteReturns)),
      pixels: { ...pixelStats(pixels), throughClickMs: quantiles(pixels.map(p => p.clickMs)) },
    };
  };
  for (const row of blocks) {
    assert(row.clicks.length === 50 && row.siteReturns.length === 9 && row.pixels.length === 20 &&
      row.pixels.every(p => p.clickMs >= p.pixelMs), "Incomplete browser returns");
    assert([row.sent, row.skipped].every(n => Number.isSafeInteger(n) && n >= 0) &&
      row.sent + row.skipped >= 50 && (row.filtered || !row.skipped), "Invalid browser delivery counts");
  }
  return {
    blocks: blocks.map(row => measure([row])),
    pooled: [false, true].map(filtered => measure(blocks.filter(row => row.filtered === filtered))),
  };
}

function checkpoint(row) {
  const { phase, elapsed, renderers, gpu, rendererAndGpu: union, total, retries, sampleMs } = row;
  for (const group of [renderers, gpu]) {
    assert(group.processes > 0 && group.expectedProcesses === group.processes, "Missing renderer or GPU");
    assert(Number.isFinite(group.privateBytes) && group.privateBytes > 0);
  }
  const bytes = renderers.privateBytes + gpu.privateBytes;
  if (union) {
    assert.equal(union.privateBytes, bytes);
    assert.equal(union.processes, renderers.processes + gpu.processes);
  }
  assert(total.privateBytes >= bytes);
  if (row.categories) {
    const counts = Object.values(row.categories);
    assert(counts.every(n => Number.isSafeInteger(n) && n >= 0) &&
      counts.reduce((sum, n) => sum + n, 0) === row.requests, "Request category total mismatch");
  }
  return { phase, elapsed, renderers: renderers.processes, gpuProcesses: gpu.processes,
    rendererMiB: mib(renderers.privateBytes), gpuMiB: mib(gpu.privateBytes), combinedMiB: mib(bytes), combinedBytes: bytes,
    combinedPrivateRamMiB: [gpu, renderers].every(g => Number.isFinite(g.privateWorkingSetBytes))
      ? mib(renderers.privateWorkingSetBytes + gpu.privateWorkingSetBytes) : null,
    treeCommitMiB: mib(total.privateBytes), treeRamMiB: total.privateWorkingSetBytes == null ? null : mib(total.privateWorkingSetBytes),
    dedicatedGpuMiB: total.gpuDedicatedBytes == null ? null : mib(total.gpuDedicatedBytes),
    sharedGpuMiB: total.gpuSharedBytes == null ? null : mib(total.gpuSharedBytes),
    handles: total.handles, freeCommitMiB: total.freeCommitMiB, sampleMs, retries: retries ?? null,
    categories: row.categories, requests: row.requests, localSiteRequests: row.localSiteRequests, cpu: row.cpu };
}

function summarizeLayout(raw) {
  const { policy, warmed, returns, sites, resizedReturns, lostScroll, emptyReturns } = raw;
  const count = (value, limit = 25) => Number.isSafeInteger(value) && value >= 0 && value <= limit;
  assert(["control", "collapse", "skip"].includes(policy) && returns === 25 && sites === 9 &&
    count(resizedReturns) && count(lostScroll, sites) && count(emptyReturns), "Invalid layout returns");
  assert.equal(warmed, 25, "Missing prepared guest slots");
  assert.deepEqual(raw.checks.map(c => c.phase), ["loaded", "reading", "revisited", "settled", "restored"]);
  const checks = raw.checks.map(({ phase, bound, inert, collapsed, skipped, zeroViewport, resized, scrollChanges }) => {
    assert(bound === 25 && count(inert, bound) && inert > 0 &&
      collapsed === (policy === "collapse" ? inert : 0) && skipped === (policy === "skip" ? inert : 0),
      "Missing layout treatment");
    assert(count(resized) && count(zeroViewport, resized) && count(scrollChanges, sites), "Invalid viewport counts");
    return { phase, bound, inert, collapsed, skipped, zeroViewport, resized, scrollChanges };
  });
  const stable = !emptyReturns && !resizedReturns && !lostScroll &&
    checks.every(c => !c.zeroViewport && !c.resized && !c.scrollChanges);
  return { policy, warmed, returns, sites, resizedReturns, lostScroll, emptyReturns, stable, checks };
}

function checkedMembership(raw, sample, partitions) {
  const { membership } = raw;
  assert(membership?.length === sample.renderers &&
    membership.every(group => Array.isArray(group) && group.length &&
      group.every(name => typeof name === "string")), "Incomplete process membership");
  const isWeb = role => role === "site" || (partitions && role === "browser-blank");
  assert(membership.every(group => !group.some(isWeb) || group.every(isWeb)),
    "A browser site shared a renderer with an app or unclassified page");
  sample.membership = membership;
  return membership.flat();
}

function checkRendererSoak(report, { samples, population, build, pins, count, arm, serviceErrors }) {
  assert(build && count === 26 && pins && serviceErrors && soakRendererTrial(report.pressure.mode, arm),
    "Invalid renderer soak");
  checkStandardPopulation(population);
  assert.equal(report.cadBlankOnly, arm === "defaults", "Unverified CAD timer policy");
  assert(report.revisits.every(r => r.role !== "site" || (Number.isFinite(r.click) && r.click >= r.ready)),
    "Missing site first click");
  if (report.repoDesktop) {
    assert.equal(report.tabEvents, undefined, "The ordinary desktop cannot select a QA subscription");
    assert.equal(arm, "defaults");
  } else {
    assert.deepEqual(report.tabEvents, { shared: arm === "defaults", verifiedGardens: 9 },
      "Unverified tab event policy");
  }
  assert([report.broadcasts, report.activity, report.layout, report.allocator,
    report.smallerInterestArea, report.mixed].every(v => v === undefined) && !report.allocationChecks?.length,
    "Mixed renderer soak experiments");
  assert.deepEqual(samples.filter(s => !["first", "opening"].includes(s.phase)).map(s => s.phase),
    ["reading-start", ...Array(30).fill("reading"), "revisited", "switched", "minimized-start", "minimized", "restored"],
    "Incomplete renderer soak");
  readingWindow(samples, 0, 30);
  const limits = [...new Set(population.map(t => t.role))].map(role => ({
    role, total: population.filter(t => t.role === role).length,
    required: population.filter((t, i) => t.role === role && (i === 0 || t.kept || role === "terminal")).length,
  }));
  for (const [i, sample] of samples.entries()) {
    const roles = checkedMembership(report.samples[i], sample, true);
    if (sample.phase === "first" || sample.phase === "opening") continue;
    // Eligible pages can leave during idle. Require the active Garden,
    // keep-loaded choices and Terminals throughout, then all pages on return.
    for (const { role, total, required } of limits) {
      const actual = roles.filter(r => r === role).length;
      const minimum = sample.phase === "reading" ? required : total;
      assert(actual >= minimum && actual <= total, "Unexpected " + role + " count during " + sample.phase);
    }
  }
}

export function summarize(report) {
  const { revision, build, processors, display, count, pins, scenario, arm, complete, opens, switches, firstClicks, revisits } = report;
  if (scenario === "workspace") return summarizeWorkspace(report);
  assert(complete && opens.length === count, "Incomplete workload");
  assert.equal(display.gpu, "enabled", "Hardware compositing required");
  const samples = report.samples.map(checkpoint);
  const population = opens.map(({ role, kept }) => ({ role, kept }));
  const common = { arm, scenario, revision, build, processors, display, count, pins, population, samples };
  if (report.repoDesktop !== undefined) {
    assert(report.repoDesktop === true && ["smoke", "soak"].includes(scenario) && pins && count === 26 &&
      arm === "defaults" && (scenario === "smoke" || report.pressure) && !report.tabEvents,
      "Unexpected repository desktop scenario");
    for (const file of ["desktop/.dev-electron/current/Breadboard.exe", "desktop/package.json", "desktop/dist/main/main.js",
      "desktop/dist/main/tab-manager.js", "dashboard/.next-desktop/standalone/server.js"]) {
      assert(/^[a-f0-9]{64}$/.test(build?.[file] ?? ""), "Missing repository desktop input " + file);
    }
    common.repoDesktop = true;
  }
  if (report.switchTiming !== undefined || report.broadcasts?.activation !== undefined) {
    assert(report.switchTiming && report.broadcasts?.activation && report.layout?.policy === "control" &&
      !report.allocator && scenario === "graphics-return", "Invalid switch instrumentation");
    common.switchTiming = switchBreakdown(report);
  }
  if (report.browserBlocks !== undefined) common.hiddenBrowser = hiddenBrowserStats(report, samples);
  else assert(!samples.some(s => /^browser-(start|end)-/.test(s.phase)), "Missing browser blocks");
  const placement = preparedRendererTrial(report.pressure?.mode, report.layout?.policy);
  if (report.layout !== undefined) {
    assert(!report.activity && report.tabEvents?.shared && (report.pressure?.mode === "limit-control" || placement) &&
      count === 26 && pins && scenario === "graphics-return", "Invalid layout trial");
    common.layout = summarizeLayout(report.layout);
  }
  if (report.allocator !== undefined) {
    assert(common.layout?.policy === "control" && !placement, "Mixed guest layout and allocator trials");
    const { mode, disabled, enabled } = report.allocator;
    assert.deepEqual(enabled, [], "Unexpected allocator enable override");
    assert.deepEqual(disabled, allocatorFeatures(mode), "Unverified allocator cache policy");
    common.allocator = { mode, disabled, enabled };
  }
  if (report.activity !== undefined) {
    assert(report.tabEvents?.shared && report.pressure?.mode === "limit-control", "Unexpected activity condition");
    // The original idle-work run predates the optional pointer setting.
    assert(report.cadOnDemand === undefined || typeof report.cadOnDemand === "boolean");
    common.cadOnDemand = report.cadOnDemand ?? false;
    common.activity = summarizeActivity(report.activity, population);
  }
  if (report.serviceErrors || build?.["qa/autonomous/scenarios.json"]) {
    assert.deepEqual(report.serviceErrors, { recommendations: 0, agencyAgents: 0 },
      "Missing service checks or failed dashboard requests");
    common.serviceErrors = report.serviceErrors;
    common.startupCompositing = report.startupCompositing;
  }
  if (scenario === "spares") {
    assert(count === 26 && pins && arm === "defaults" && build);
    checkStandardPopulation(population);
    return { ...common, ...summarizeSpares(report, samples) };
  }
  if (scenario === "cycles") {
    assert(count === 26 && pins && arm === "defaults" && build);
    checkStandardPopulation(population);
    return { ...common, ...summarizeCycles(report, samples) };
  }
  if (scenario.startsWith("close-")) {
    const phases = samples.filter(s => s.phase.startsWith("closed-") && !s.phase.endsWith("-start"));
    const base = samples.find(s => s.phase === "unchanged");
    assert(base && base.elapsed >= 30_000 && phases.length === 6 && phases.every(s => s.elapsed >= 30_000));
    const groups = scenario === "close-gardens" ? ["garden", "pdf"] : ["pdf", "garden"];
    assert.deepEqual(phases.map(s => s.phase.slice(7)), [...groups, "terminal", "site", "settings", "plan"]);
    assert.equal(base.renderers - phases[1].renderers, 12);
    return { ...common, comparison: "explicit closure of twelve pages",
      releasedMiB: Math.round((base.combinedMiB - phases[1].combinedMiB) * 100) / 100,
      releasedPercent: Math.round((1 - phases[1].combinedMiB / base.combinedMiB) * 1000) / 10 };
  }
  assert.equal(revisits.length, count);
  assert.equal(switches.length, 50);
  assert.equal(firstClicks.length, switches.length);
  const offset = scenario === "surfaces" ? 2 : 1;
  assert.deepEqual(revisits.map(({ role, kept }) => ({ role, kept })),
    [...population.slice(offset), ...population.slice(0, offset)], "Return order or protection changed");
  assert(revisits.every(v => typeof v.replaced === "boolean" &&
    Number.isFinite(v.ready) && v.ready >= 0 && (v.role !== "garden" || v.click >= v.ready)),
    "Incomplete document or input observation");
  assert(revisits.every(v => !(v.kept || v.role === "terminal") || !v.replaced));
  assert(report.samples.length && report.samples.every(row => row.rendererAndGpu));
  const garden = revisits.filter(v => v.role === "garden");
  const returns = {};
  for (const cold of [false, true]) {
    const trials = garden.filter(v => v.replaced === cold);
    if (trials.length) returns[cold ? "recreated" : "resident"] = quantiles(trials.map(v => v.click));
  }
  if (scenario === "return") {
    assert(samples.some(s => s.phase === "reading" && s.elapsed >= 660_000), "Missing 11-minute reading period");
    assert(returns.recreated && returns.resident, "Need both loaded and reloaded Gardens");
    assert.equal(report.focusCheck?.after?.captured, false, "Missing capture check");
    common.focusEmulation = { changed: report.focusCheck.changed,
      capturedBefore: report.focusCheck.before.captured, capturedAfter: report.focusCheck.after.captured };
  }
  const graphics = scenario === "graphics" || scenario === "graphics-return";
  const mixed = scenario === "mixed-workspaces";
  if (scenario === "soak" || scenario === "quiet" || scenario === "surfaces" || graphics || mixed) {
    const candidates = population.slice(1).filter(t => report.tabEvents !== undefined || report.repoDesktop ||
      (!t.kept && t.role !== "terminal"));
    const checks = report.backgroundChecks;
    assert.deepEqual(checks?.map(t => t.role), candidates.map(t => t.role), "Missing background focus checks");
    assert(checks.every(t => t.captured === false && typeof t.changed === "boolean"), "Captured background fixture");
    common.focusEmulation = { checked: checks.length, released: checks.filter(t => t.changed).length };
  }
  const pressure = report.pressure;
  const rendererSoak = scenario === "soak" && pressure !== undefined;
  const limited = pressure && rendererPolicy(pressure.mode).shared;
  if (rendererSoak) {
    common.tabEvents = report.tabEvents;
    common.cadBlankOnly = report.cadBlankOnly;
  } else if (report.tabEvents !== undefined) {
    const { shared, verifiedGardens } = report.tabEvents;
    assert(typeof shared === "boolean" && (shared || pressure?.mode === "limit-control") &&
      (report.broadcasts?.coalesce === false || (placement && report.broadcasts?.coalesce === true)) &&
      verifiedGardens === 9 &&
      population.filter(tab => tab.role === "garden").length === verifiedGardens, "Unverified tab event policy");
    common.tabEvents = { shared, verifiedGardens };
  }
  if (report.broadcasts !== undefined) {
    const { coalesce, sameRenderer, flushes, background, direct, pair } = report.broadcasts;
    assert(typeof coalesce === "boolean" && typeof sameRenderer === "boolean" &&
      (placement || ["site-low-end", "limit-six-low-end", "limit-four-low-end"].includes(pressure?.mode) ||
        (pressure?.mode === "limit-control" && !coalesce && !sameRenderer)), "Invalid broadcast configuration");
    assert([flushes, background, direct, pair].every(n => Number.isSafeInteger(n) && n >= 0) &&
      flushes > 0 && direct > 0 && pair >= switches.length && pair <= direct + background,
      "Missing tab state send counts");
    const switched = samples.findIndex(s => s.phase === "switched");
    const cpu = samples[switched]?.cpu;
    assert(samples[switched - 1]?.phase === "revisited" && cpu?.matched > 0 &&
      Number.isFinite(cpu.durationMs) && cpu.durationMs >= switches.length * 125 &&
      Number.isFinite(cpu.cpuSecondsPerMinute) && cpu.cpuSecondsPerMinute >= 0, "Missing switch CPU interval");
    const seconds = cpu.cpuSecondsPerMinute * cpu.durationMs / 60_000;
    if (cpu.roleSeconds) {
      const charges = Object.values(cpu.roleSeconds);
      assert(charges.every(n => Number.isFinite(n) && n >= 0) &&
        Math.abs(charges.reduce((a, b) => a + b, 0) - seconds) < 1e-6, "Switch CPU attribution mismatch");
    }
    common.broadcasts = { coalesce, sameRenderer, flushes, background, direct, pair,
      switchCpuSeconds: Number(seconds.toFixed(3)), durationMs: cpu.durationMs };
  }
  if (pressure !== undefined) {
    assert(samples.every(s => s.categories && Number.isSafeInteger(s.requests)), "Missing pressure request totals");
    assert(display.chromium && display.webgl === "enabled" && display.rasterization === "enabled",
      "Pressure measurements require hardware WebGL and rasterization");
    assert((rendererSoak || scenario === "graphics-return") && report.perSite === undefined &&
      report.optimizeSize === undefined && report.unlockEvicted === (rendererSoak ? undefined : false),
      "Mixed pressure experiments");
    const { mode, events, verifiedDocuments, lowEnd, rendererLimit, inspectPartitions, shareSite } = pressure;
    const expected = rendererPolicy(mode);
    assert.equal(inspectPartitions ?? false, expected.inspectPartitions, "Missing partition checks");
    assert.equal(shareSite ?? false, expected.perSite, "Unexpected site policy");
    assert.equal(lowEnd, expected.lowEnd, "Unexpected low-end device switch");
    assert.equal(pressure.smallHeap ?? false, expected.smallHeap, "Unexpected JavaScript heap policy");
    if (inspectPartitions || rendererLimit !== undefined) assert.equal(rendererLimit, expected.limit, "Unexpected renderer limit");
    if (rendererSoak) {
      assert.equal(shareSite, false, "Unverified renderer soak site flag");
      assert.equal(pressure.smallHeap, expected.smallHeap, "Unverified renderer soak heap flag");
      checkRendererSoak(report, common);
    }
    assert.deepEqual(events.map(e => e.phase), rendererSoak ? [] : ["loaded", "switched"], "Missing pressure check");
    assert(events.every(e => e.sent === expected.notify && Number.isSafeInteger(e.elapsedMs) &&
      e.elapsedMs >= 0), "Pressure signal mismatch");
    assert.equal(verifiedDocuments, 26, "A document did not survive the pressure check");
    common.pressure = { mode, verifiedDocuments, lowEnd, rendererLimit, inspectPartitions, shareSite, smallHeap: pressure.smallHeap,
      events: events.map(({ phase, sent, elapsedMs }) => ({ phase, sent, elapsedMs })) };
  }
  const tileTrial = report.smallerInterestArea !== undefined;
  if (tileTrial) {
    assert(graphics && typeof report.smallerInterestArea === "boolean" && !report.unlockEvicted &&
      [pressure, report.perSite, report.optimizeSize].every(s => s === undefined), "Mixed tile experiments");
    assert(display.chromium && display.webgl === "enabled" && display.rasterization === "enabled",
      "Tile measurements require hardware WebGL and rasterization");
    assert.equal(report.tileDocuments, 26, "A document did not survive the tile comparison");
    common.smallerInterestArea = report.smallerInterestArea;
    common.tileDocuments = report.tileDocuments;
    if (scenario === "graphics-return") {
      const path = [1600, 4800, 1600, 4800, 1600, 4800, -1600, -4800, -1600, -4800, -1600, -4800];
      assert.deepEqual(report.scroll?.map(row => row.delta), [...path, ...path, ...path, ...path],
        "Missing or out-of-order scroll probes");
      common.scroll = Object.fromEntries([1600, 4800].map(distance =>
        [distance, pixelStats(report.scroll.filter(row => Math.abs(row.delta) === distance))]));
    } else assert.equal(report.scroll, undefined, "Scroll readbacks in traced session");
  }
  if (mixed || (pressure && !rendererSoak) || tileTrial) {
    assert(count === 26 && pins && arm === "defaults" && build && (scenario === "graphics" || !report.allocationChecks?.length));
    checkStandardPopulation(population);
    assert(revisits.every(v => !v.replaced), "A workload document was replaced");
    const shared = mixed && report.mixed.strategy !== "resident";
    if (mixed) {
      const { strategy, shellTabs, pinnedShellTabs, views } = report.mixed;
      assert(["resident", "activity", "mounted"].includes(strategy));
      assert.equal(shellTabs, shared ? 20 : 26);
      assert.equal(pinnedShellTabs, shared ? 3 : 9);
      // Seven opens, seven revisits, fifty switches, two marker insertions,
      // one warm-up and twenty shell pixel checks.
      assert.deepEqual(views, Array.from({ length: 87 }, (_, i) => shared ? Math.min(i + 1, 7) : 1),
        "Missing protected workspace");
      common.mixed = { strategy, shellTabs, pinnedShellTabs, selections: views.length };
    }
    common.reading = readingWindow(samples, 0, 1);
    assert.deepEqual(samples.map(s => s.phase).filter(phase => graphicsPhases.includes(phase)), graphicsPhases,
      "Missing or reordered workload checkpoint");
    // Both waits start at the end of switching. CPU sampling records the
    // actual time between adjacent process snapshots, including probe cost.
    const switched = samples.findIndex(s => s.phase === "switched");
    const early = samples[switched + 1], late = samples[switched + 2];
    const firstMs = early.cpu?.durationMs, totalMs = firstMs + late.cpu?.durationMs;
    assert(early.phase === "settled-15" && late.phase === "settled-60" &&
      firstMs >= 15000 && firstMs < 25000 && totalMs >= 60000 && totalMs < 70000,
      "Invalid workload settling intervals");
    for (const phase of graphicsPhases) {
      const index = samples.findIndex(s => s.phase === phase);
      assert(index >= 0, "Missing " + phase);
      const { roles } = report.samples[index];
      const counts = Object.fromEntries(Object.entries(roles)
        .filter(([name]) => !["gpu", "other"].includes(name) && !name.startsWith("electron-"))
        .map(([name, value]) => [name, value.processes]));
      if (!limited) {
        assert.equal(counts.garden, shared ? 3 : 9);
        for (const role of ["site", "pdf", "plan", "terminal", "settings"]) {
          assert.equal(counts[role], population.filter(t => t.role === role).length, "Missing renderer for " + role);
        }
      }
      assert.equal(Object.values(counts).reduce((sum, n) => sum + n, 0), samples[index].renderers);
      samples[index].rendererRoles = counts;
      const byRole = Object.fromEntries(Object.keys(counts).map(name => [name, roles[name].privateBytes]));
      assert(Object.values(byRole).every(n => Number.isSafeInteger(n) && n >= 0));
      assert.equal(Object.values(byRole).reduce((sum, n) => sum + n, 0),
        report.samples[index].renderers.privateBytes, "Renderer private bytes do not reconcile");
      // When one process holds different kinds of documents, attributing
      // all its bytes to a single role would give a misleading breakdown.
      if (!limited) samples[index].rendererBytesByRole = byRole;
    }
  }
  if (graphics) {
    assert(count === 26 && pins && arm === "defaults" && typeof report.unlockEvicted === "boolean");
    assert(revisits.every(v => !v.replaced), "Cannot compare graphics after reloading");
    assert(samples.some(s => s.phase === "reading" && s.elapsed >= 60_000));
    // The base Garden's state timer is nested inside the runner's switch-to-click
    // timer. The remainder includes automation and IPC as well as input. Keep
    // each pair together before ranking, and retain the full first-click gate.
    common.outsidePresentationMs = quantiles(firstClicks.map((click, i) => {
      assert(click >= switches[i], "First click shorter than its presentation interval");
      return Math.round((click - switches[i]) * 10) / 10;
    }));
    common.unlockEvicted = report.unlockEvicted;
    if (report.perSite !== undefined) {
      assert(typeof report.perSite === "boolean" && scenario === "graphics-return" &&
        !report.unlockEvicted && report.optimizeSize === undefined, "Mixed process experiments");
      common.perSite = report.perSite;
      common.reading = readingWindow(samples, 0, 1);
    }
    if (report.optimizeSize !== undefined) {
      assert(typeof report.optimizeSize === "boolean" && !report.unlockEvicted, "Mixed experiment switches");
      common.optimizeSize = report.optimizeSize;
      common.reading = readingWindow(samples, 0, 1);
    }
    for (const phase of graphicsPhases) {
      const index = samples.findIndex(s => s.phase === phase);
      assert(index >= 0, "Missing " + phase);
      const { roles } = report.samples[index];
      if (report.perSite !== undefined || limited || pressure?.rendererLimit === "") {
        const members = checkedMembership(report.samples[index], samples[index], pressure?.inspectPartitions);
        if (pressure?.inspectPartitions) assert.equal(members.filter(name => name === "browser-blank").length,
          1, "Expected one verified blank browser guest");
        for (const role of new Set(population.map(v => v.role))) {
          assert.equal(members.filter(name => name === role).length,
            population.filter(v => v.role === role).length, "Missing document at " + phase);
        }

      }
      samples[index].rendererRoles = Object.fromEntries(Object.entries(roles)
        .filter(([name]) => !["gpu", "other"].includes(name) && !name.startsWith("electron-"))
        .map(([name, value]) => [name, value.processes]));
    }
    if (scenario === "graphics") {
      assert.deepEqual(report.allocationChecks.map(s => s.phase), graphicsPhases);
      common.allocationChecks = report.allocationChecks.map(check => {
        const { images, counters, phase } = check;
        assert(images.bytes > 0 && images.bytes === counters["gpu/shared_images"]);
        for (const group of [images.byKind, images.byRole]) {
          assert.equal(Object.values(group).reduce((sum, item) => sum + item.bytes, 0), images.bytes);
        }
        if (tileTrial) {
          const tiles = images.byKind.GpuRasterTile;
          assert(tiles && Number.isSafeInteger(tiles.bytes) && tiles.bytes > 0 && tiles.bytes <= images.bytes &&
            Number.isSafeInteger(tiles.count) && tiles.count > 0, "Missing raster tiles at " + phase);
        }
        if (report.optimizeSize === undefined) return check;
        const index = samples.findIndex(s => s.phase === phase);
        const { roles, renderers } = report.samples[index];
        const groups = Object.entries(check.renderers);
        assert.deepEqual(Object.fromEntries(groups.map(([key, group]) => [key, group.processes])),
          samples[index].rendererRoles, "Renderer allocation coverage at " + phase);
        assert.equal(groups.reduce((sum, [, group]) => sum + group.processes, 0), renderers.processes);
        assert.equal(groups.reduce((sum, [key]) => sum + roles[key].privateBytes, 0), renderers.privateBytes);
        const garden = check.renderers.garden;
        assert(garden?.processes === 9 && garden.v8 > 0 && garden["v8/main/heap"] > 0 &&
          garden.mainHeapOccupied > 0, "Missing Garden heap counters");
        return { ...check, renderers: Object.fromEntries(groups.map(([key, group]) =>
          [key, { ...group, privateBytes: roles[key].privateBytes }])) };
      });
    } else assert.equal(report.allocationChecks.length, 0, "Trace found in timing trial");
  }
  if (scenario === "quiet") {
    assert(Number.isFinite(report.restoredClickMs) && report.restoredClickMs > 0, "Missing first click after restore");
    common.restoredClickMs = report.restoredClickMs;
    assert(samples.some(s => s.phase === "warmup" && s.elapsed >= 300_000), "Missing initial warmup");
    common.reading = readingWindow(samples, 0, 5);
    common.afterIdleThreshold = readingWindow(samples, 5, 10);
    common.minimized = readingWindow(samples, 0, 5, "minimized");
  }
  if (scenario === "surfaces") {
    assert(!pins && arm === "defaults" && typeof report.hideCovered === "boolean");
    // A prepared new-tab renderer can disappear and be replaced by another
    // helper under pressure. Equal PID counts alone don't identify the work.
    for (const [i, sample] of samples.entries()) {
      if (sample.phase === "first" || sample.phase === "opening") continue;
      const { roles } = report.samples[i];
      assert(roles && roles.garden?.processes === Math.min(count, 9), "Missing resident Garden");
      sample.rendererRoles = Object.fromEntries(Object.entries(roles)
        .filter(([name]) => !["gpu", "other"].includes(name) && !name.startsWith("electron-"))
        .map(([name, value]) => [name, value.processes]));
    }
    assert(revisits.every(v => !v.replaced), "Cannot compare surfaces with recreated documents");
    assert(samples.some(s => s.phase === "reading" && s.elapsed >= 60_000));
    assert(samples.some(s => s.phase === "settled" && s.elapsed >= 30_000));
    assert.deepEqual(report.surfaceChecks?.map(c => c.phase), ["opened", "reading", "switched", "settled"]);
    for (const c of report.surfaceChecks) {
      assert(c.bound >= 2 && c.hidden >= 0 && c.shown >= 1 && c.bound === c.hidden + c.shown &&
        c.hidden === c.inert && c.shown === c.targetable, "Unexpected guest visibility or input target");
    }
    common.hideCovered = report.hideCovered;
    common.surfaceChecks = report.surfaceChecks;
  }
  if (scenario === "surfaces" || scenario === "graphics-return" || mixed || rendererSoak) {
    assert(report.pixels?.length === 20, "Missing compositor trial");
    const pixels = report.pixels;
    assert(pixels.every(r => r.clickMs >= r.pixelMs), "Invalid pixel sequence");
    common.pixels = { ...pixelStats(pixels), throughClickMs: quantiles(pixels.map(r => r.clickMs)) };
  }
  if (scenario === "rapid" || scenario === "surfaces") {
    assert.equal(report.rapid.length, 10);
    assert(report.rapid.every(v => typeof v.pending === "boolean"));
    common.rapid = { firstKeyMs: quantiles(report.rapid.map(v => v.inputMs)),
      intermediatePending: report.rapid.filter(v => v.pending).length };
  }
  if (scenario === "rapid") {
    assert.equal(report.reopened.length, 5);
    assert(report.reopened.every(v => Number.isFinite(v.ready) && v.ready >= 0 && v.click >= v.ready));
    common.explicitReopen = { firstClickMs: quantiles(report.reopened.map(v => v.click)), trials: report.reopened };
    assert(report.idleGarden && Object.values(report.idleGarden).every(v => typeof v === "boolean"));
    common.idleGarden = report.idleGarden;
  }
  return { ...common, switchesMs: quantiles(switches), firstClicksMs: quantiles(firstClicks),
    gardenReturnClicksMs: returns, revisits };
}

function summarizeSpares(report, samples) {
  const { spares, sparePolicy } = report;
  assert(sparePolicy === undefined || sparePolicy === "moderate");
  const modes = sparePolicy ? ["full", "moderate"] : ["full", "small", "cold"];
  assert.equal(spares.length, modes.length * 6, "Incomplete spare trials");
  assert.equal(report.display.webgl, "enabled", "Missing hardware WebGL");
  assert.equal(report.display.rasterization, "enabled", "Missing GPU rasterization");
  const permutations = new Set();
  for (let round = 0; round < 6; round++) {
    const trials = spares.slice(round * modes.length, (round + 1) * modes.length);
    assert(trials.every(t => t.round === round));
    const order = trials.map(t => t.mode);
    if (sparePolicy) assert.deepEqual(order, round % 2 ? [...modes].reverse() : modes, "Missing alternating order");
    permutations.add(order.join("-"));
    assert.deepEqual(order.sort(), [...modes].sort(), "Unmatched spare trial");
  }
  assert.equal(permutations.size, sparePolicy ? 2 : 6, "Missing order reversal");
  const indices = samples.flatMap((s, i) => s.phase.startsWith("spare-") ? [i] : []);
  assert.equal(indices.length, spares.length * 2, "Incomplete spare checkpoints");
  let baseline;
  const trials = spares.map((trial, i) => {
    const { round, mode, presentation, firstKey, prepared, native, glassReady, verified } = trial;
    assert(verified === 26 && prepared === (mode !== "cold"), "Unverified prepared tab or lost document");
    assert(typeof native === "boolean" && typeof glassReady === "boolean" &&
      Number.isFinite(presentation) && presentation > 0 && Number.isFinite(firstKey) && firstKey >= presentation,
      "Missing first input observation");
    const phase = "spare-" + round + "-" + mode;
    const at = indices[i * 2 + 1], end = samples[at];
    assert.equal(end.phase, phase);
    assert.equal(indices[i * 2], at - 1);
    assert.equal(samples[at - 1].phase, phase + "-start");
    assert(end.elapsed >= 5000 && end.elapsed < 10000 && end.cpu?.durationMs === end.elapsed,
      "Unmatched spare sampling interval");
    const counts = { "app-blank": mode === "full" ? 2 : 1, "browser-blank": Number(mode === "full" || mode === "moderate"),
      "prepared-home": Number(prepared) };
    for (const index of [at - 1, at]) {
      const { roles, renderers, gpu, rendererAndGpu } = report.samples[index];
      assert(rendererAndGpu && !roles.shared && roles.gpu?.privateBytes === gpu.privateBytes);
      const groups = Object.entries(roles).filter(([role]) =>
        role !== "gpu" && role !== "other" && !role.startsWith("electron-"));
      for (const field of ["processes", "privateBytes"]) {
        assert(groups.every(([, g]) => Number.isSafeInteger(g[field]) && g[field] > 0));
        assert.equal(groups.reduce((sum, [, group]) => sum + group[field], 0), renderers[field],
          "Incomplete renderer coverage");
      }
      for (const [role, count] of Object.entries(counts)) {
        assert.equal(roles[role]?.processes ?? 0, count, "Changed spare population for " + role);
      }
      const nonSpare = Object.fromEntries(groups.filter(([role]) => !Object.hasOwn(counts, role))
        .map(([role, g]) => [role, g.processes]));
      for (const role of new Set(report.opens.map(v => v.role))) {
        assert.equal(nonSpare[role], report.opens.filter(v => v.role === role).length, "Lost document for " + role);
      }
      baseline ??= nonSpare;
      assert.deepEqual(nonSpare, baseline, "Changed helper population");
    }
    const roles = report.samples[at].roles;
    const spare = Object.fromEntries(Object.keys(counts).map(role => [role, mib(roles[role]?.privateBytes ?? 0)]));
    return { round, mode, prepared, native, glassReady, verified, presentation, firstKey,
      rendererMiB: end.rendererMiB, gpuMiB: end.gpuMiB, combinedMiB: end.combinedMiB, spare };
  });
  const median = values => {
    const ordered = values.slice().sort((a, b) => a - b);
    assert.equal(ordered.length, 6);
    return Number(((ordered[2] + ordered[3]) / 2).toFixed(3));
  };
  const byMode = Object.fromEntries(modes.map(mode => {
    const rows = trials.filter(t => t.mode === mode);
    const fields = ["presentation", "firstKey", "rendererMiB", "gpuMiB", "combinedMiB"];
    const medians = Object.fromEntries(fields.map(key => [key, median(rows.map(r => r[key]))]));
    const spareMiB = Object.fromEntries(Object.keys(rows[0].spare).map(role => [role, median(rows.map(r => r.spare[role]))]));
    return [mode, { medians, spareMiB, maxKeyMs: Math.max(...rows.map(t => t.firstKey)),
      native: rows.filter(t => t.native).length, glassReady: rows.filter(t => t.glassReady).length }];
  }));
  return { sparePolicy, trials, byMode };
}

function summarizeCycles(report, samples) {
  const { cycles } = report;
  assert.equal(cycles.length, 5, "Incomplete repeat workload");
  const sequence = ["cycle-loaded", "cycle-open-start", "cycle-open", "cycle-closed-start", "cycle-closed"];
  const indices = samples.flatMap((s, i) => s.phase.startsWith("cycle-") ? [i] : []);
  assert.deepEqual(indices.map(i => samples[i].phase), cycles.flatMap(() => sequence),
    "Incomplete cycle snapshots");
  const result = cycles.map((cycle, i) => {
    const { opened, closed, released, revisits, returnClicks, switches, firstClicks } = cycle;
    assert(opened === 25 && closed === 25 && released === (i + 1) * 25 &&
      cycle.protected === 9 && revisits === 26, "Missing cycle documents");
    assert(returnClicks.length === 9 && switches.length === 50 && firstClicks.length === 50 &&
      firstClicks.every((ms, j) => ms >= switches[j]), "Incomplete cycle input");
    const settled = (offset, full) => {
      const index = indices[i * sequence.length + offset], row = samples[index];
      assert(row.elapsed >= 60000 && row.elapsed < 70000 && row.cpu?.durationMs === row.elapsed,
        "Incomplete cycle settling interval");
      const { roles, renderers, total } = report.samples[index];
      const groups = Object.entries(roles).filter(([role]) =>
        role !== "gpu" && role !== "other" && !role.startsWith("electron-"));
      assert.equal(groups.reduce((sum, [, group]) => sum + group.privateBytes, 0), renderers.privateBytes);
      assert.equal(groups.reduce((sum, [, group]) => sum + group.processes, 0), renderers.processes);
      for (const role of new Set(report.opens.map(v => v.role))) {
        assert.equal(roles[role]?.processes ?? 0, full ? report.opens.filter(v => v.role === role).length :
          Number(role === "garden"), "Changed cycle population for " + role);
      }
      assert(Number.isSafeInteger(row.handles) && row.handles > 0 && row.treeRamMiB > 0);
      assert([total.gpuDedicatedBytes, total.gpuSharedBytes].every(n => Number.isSafeInteger(n) && n >= 0),
        "Missing cycle GPU counters");
      for (const key of ["processes", "privateBytes", "handles"]) {
        const values = Object.values(roles).map(group => group[key]);
        assert(values.every(n => Number.isSafeInteger(n) && n >= 0));
        assert.equal(values.reduce((sum, n) => sum + n, 0), total[key], "Incomplete cycle totals for " + key);
      }
      const requests = row.requests - samples[index - 1].requests;
      assert(row.categories && Number.isSafeInteger(requests) && requests >= 0, "Incomplete request counts");
      row.usageByRole = Object.fromEntries(Object.entries(roles).map(([role, group]) => [role,
        { processes: group.processes, handles: group.handles, commitMiB: mib(group.privateBytes) }]));
      row.rendererRoles = Object.fromEntries(groups.map(([role, group]) => [role, group.processes]));
      return { processes: total.processes, requests, renderers: row.renderers,
        combinedMiB: row.combinedMiB, rendererMiB: row.rendererMiB,
        gpuMiB: row.gpuMiB, treeCommitMiB: row.treeCommitMiB, treeRamMiB: row.treeRamMiB,
        dedicatedGpuMiB: row.dedicatedGpuMiB, sharedGpuMiB: row.sharedGpuMiB,
        handles: row.handles, cpuSecondsPerMinute: row.cpu.cpuSecondsPerMinute };
    };
    return { cycle: i + 1, opened, closed, released, revisits, protected: cycle.protected,
      returns: quantiles(returnClicks), presentation: quantiles(switches), clicks: quantiles(firstClicks),
      open: settled(2, true), remaining: settled(4, false) };
  });
  // Keep the first pass as a warmup. Compare the same state only. A rise
  // is a reason to inspect process lifetimes, never automatic proof of a leak.
  const changes = {};
  for (const state of ["open", "remaining"]) {
    const rows = result.slice(1).map(r => r[state]);
    changes[state] = Object.fromEntries(Object.keys(rows[0]).map(key => {
      const values = rows.map(row => row[key]);
      assert(values.every(Number.isFinite));
      return [key, { change: Number((values.at(-1) - values[0]).toFixed(2)),
        risingEveryCycle: values.slice(1).every((v, i) => v > values[i]) }];
    }));
  }
  return { cycles: result, changes };
}

function summarizeWorkspace(report) {
  const { build, processors, display, count, pins, scenario, arm, complete, workspace, serviceErrors } = report;
  assert(complete && workspace && typeof workspace.route === "boolean" &&
    (workspace.frames === undefined || typeof workspace.frames === "boolean") &&
    (workspace.recent === undefined || typeof workspace.recent === "boolean") &&
    (workspace.history === undefined || typeof workspace.history === "boolean") &&
    (workspace.binding === undefined || ["fresh", "activity", "mounted"].includes(workspace.binding)) &&
    [workspace.route, workspace.frames, workspace.recent, workspace.history, workspace.binding].filter(Boolean).length <= 1 &&
    [3, 9].includes(count) && (!workspace.recent || count === 9) &&
    arm === "defaults" && pins === false && display.gpu === "enabled" && build, "Invalid workspace run");
  assert.deepEqual(serviceErrors, { recommendations: 0, agencyAgents: 0 });
  assert.deepEqual(report.samples.map(row => row.phase), ["first", "opens", "opens-settle-start",
    "opens-settled", "revisits", "revisits-settle-start", "revisits-settled", "switched", "settle-start", "settled"],
    "Missing or reordered workspace checkpoint");
  const samples = report.samples.map(row => {
    const data = checkpoint(row);
    if (row.phase !== "first") {
      const expected = workspace.recent ? 3 :
        workspace.route || workspace.frames || workspace.history || workspace.binding ? 2 : count;
      assert.equal(row.roles.garden?.processes, expected, "Unexpected Garden renderer count");
      data.gardenMiB = mib(row.roles.garden.privateBytes);
      data.helpers = Object.fromEntries(Object.entries(row.roles)
        .filter(([name]) => !["garden", "gpu", "other"].includes(name) && !name.startsWith("electron-"))
        .map(([name, value]) => [name, value.processes]));
      assert.equal(Object.values(data.helpers).reduce((sum, n) => sum + n, expected), data.renderers,
        "Unaccounted workspace renderer");
    }
    return data;
  });
  const phases = {};
  for (const phase of ["opens", "revisits", "alternating"]) {
    const rows = workspace[phase], n = phase === "alternating" ? 50 : count - 1;
    assert.deepEqual(rows?.map(row => row.target), Array.from({ length: n }, (_, i) =>
      phase === "alternating" ? i % 2 : i), "Missing or out-of-order workspace input");
    assert(rows.every(row => row.click >= row.ready), "Click before composer verified");
    phases[phase] = { ready: quantiles(rows.map(row => row.ready)), click: quantiles(rows.map(row => row.click)) };
    if (workspace.binding) {
      const views = rows.map(row => row.views);
      assert.deepEqual(views, rows.map((_, i) => workspace.binding === "fresh" ? 1 :
        phase === "opens" ? i + 1 : count - 1), "Unexpected bound view count");
      phases[phase].retainedViews = views.at(-1);
    }
    if (workspace.recent) {
      const rebound = rows.filter(row => row.rebound);
      assert.deepEqual(rows.map(row => row.rebound), rows.map((_, i) => phase === "opens" ? i >= 2 :
        phase === "revisits" || i < 2), "Unexpected workspace replacement order");
      phases[phase].reboundClick = quantiles(rebound.map(row => row.click));
      if (phase === "alternating") {
        phases[phase].residentClick = quantiles(rows.filter(row => !row.rebound).map(row => row.click));
      }
    }
  }
  const at = phase => samples.find(sample => sample.phase === phase);
  for (const phase of ["opens-settled", "revisits-settled", "settled"]) {
    const minimum = phase === "settled" ? 60000 : 15000;
    assert(at(phase)?.elapsed >= minimum && at(phase).elapsed < minimum + 10000, "Incomplete settling interval");
    const { cpu, elapsed } = at(phase);
    assert(cpu?.matched > 0 && cpu.durationMs === elapsed && Number.isFinite(cpu.cpuSecondsPerMinute) &&
      cpu.cpuSecondsPerMinute >= 0, "Invalid workspace CPU interval");
  }
  const requests = at("switched").requests - at("revisits-settled").requests;
  assert(Number.isInteger(requests) && requests >= 0);
  return { scenario, arm, build, processors, display, count, pins, serviceErrors, samples,
    route: workspace.route, frames: !!workspace.frames, recent: !!workspace.recent, history: !!workspace.history,
    binding: workspace.binding, workspaces: count - 1, phases, alternatingRequests: requests };
}

export function compareWorkspaces(control, trial) {
  for (const key of ["scenario", "processors", "display", "count", "pins", "build", "workspaces"]) {
    assert.deepEqual(control[key], trial[key], "Mismatched " + key);
  }
  assert(control.scenario === "workspace" && control.route === false && !control.frames && !control.recent &&
    !control.history && !control.binding &&
    [trial.route, trial.frames, trial.recent, trial.history, trial.binding].filter(Boolean).length === 1);
  return ["opens-settled", "revisits-settled", "switched", "settled"].map(phase => {
    const at = r => r.samples.find(s => s.phase === phase);
    const a = at(control), b = at(trial);
    assert.deepEqual(a.helpers, b.helpers, "Changed helper population at " + phase);
    assert.equal(a.renderers - b.renderers, control.workspaces - (trial.recent ? 2 : 1));
    const delta = key => Number((a[key] - b[key]).toFixed(2));
    return { phase, combinedSavedMiB: mib(a.combinedBytes - b.combinedBytes),
      combinedSavingsPct: Number((100 * (1 - b.combinedBytes / a.combinedBytes)).toFixed(2)),
      gardenSavedMiB: delta("gardenMiB"), gpuSavedMiB: delta("gpuMiB"), treeSavedMiB: delta("treeCommitMiB") };
  });
}

const graphicsPhases = ["loaded", "reading", "revisited", "switched", "settled-15", "settled-60", "minimized", "restored"];

function checkStandardPopulation(population) {
  const roles = [...Array(9).fill("garden"), ...Array(4).fill("pdf"), "terminal", "terminal",
    "plan", "settings", ...Array(9).fill("site")];
  assert.deepEqual(population, roles.map((role, i) =>
    ({ role, kept: (i >= 1 && i <= 7) || i === 9 || i === 16 })), "Unexpected 26-tab workload");
}

// This experiment changes the number of shell tabs and has a short reading
// interval. Never use it to qualify for the first-click allowance.
export function compareMixedWorkspaces(before, after) {
  for (const key of ["scenario", "processors", "display", "count", "pins", "population", "build", "focusEmulation"]) {
    assert.deepEqual(before[key], after[key], "Mismatched " + key);
  }
  assert(before.scenario === "mixed-workspaces" && before.mixed.strategy === "resident" &&
    ["activity", "mounted"].includes(after.mixed.strategy));
  return graphicsPhases.map(phase => {
    const at = r => r.samples.find(s => s.phase === phase);
    const a = at(before), b = at(after);
    assert.equal(a.renderers - b.renderers, 6);
    assert.deepEqual(a.rendererRoles, { ...b.rendererRoles, garden: 9 }, "Mismatched non-Garden renderers");
    return { phase, combinedSavedMiB: mib(a.combinedBytes - b.combinedBytes),
      remainingTo40MiB: mib(Math.max(0, b.combinedBytes - Math.floor(a.combinedBytes * 3 / 5))),
      gardenSavedMiB: mib(a.rendererBytesByRole.garden - b.rendererBytesByRole.garden),
      combinedSavingsPct: Number((100 * (1 - b.combinedBytes / a.combinedBytes)).toFixed(2)),
      gpuSavedMiB: Number((a.gpuMiB - b.gpuMiB).toFixed(2)),
      treeSavedMiB: Number((a.treeCommitMiB - b.treeCommitMiB).toFixed(2)) };
  });
}

function checkLayoutPair(before, after) {
  if (!before.layout && !after.layout) return false;
  if (before.allocator || after.allocator) {
    assert(before.layout?.policy === "control" && after.layout?.policy === "control" &&
      before.allocator?.mode === "default" && ["spans", "thread"].includes(after.allocator?.mode),
      "Unmatched allocator cache options");
  } else if (preparedRendererTrial(after.pressure?.mode, after.layout?.policy)) {
    assert(before.layout?.policy === "control" && before.pressure?.mode === "limit-control" &&
      before.broadcasts?.coalesce === false && typeof after.broadcasts?.coalesce === "boolean" &&
      after.pressure?.smallHeap === true, "Unmatched prepared renderer trial");
  } else {
    assert(before.layout?.policy === "control" && ["collapse", "skip"].includes(after.layout?.policy),
      "Unmatched guest layout options");
  }
  const shape = r => r.layout.checks.map(c => [c.phase, c.bound, c.inert]);
  assert.deepEqual(shape(before), shape(after), "Different hidden guest populations");
  return true;
}

// Compare rollback with defaults under ordinary placement, or isolate a
// renderer policy while keeping all defaults the same. Never change both.
function checkSoakPair(before, after) {
  assert.equal(before.repoDesktop, after.repoDesktop, "Different desktop applications");
  if (!before.pressure && !after.pressure) return;
  assert(before.pressure?.mode === "limit-control" && after.arm === "defaults" &&
    soakRendererTrial(after.pressure?.mode, after.arm), "Unmatched renderer soak");
  assert.equal(before.arm, after.pressure.mode === "limit-control" ? "rollback" : "defaults",
    "Compare only one policy at a time");
  for (const r of [before, after]) {
    assert(r.pressure.verifiedDocuments === 26 && r.pixels?.throughClickMs.count === 20,
      "Missing final document or pixel checks");
  }
}

// Evaluate the first-click allowance separately from pixel, state, CPU and
// Liquid Glass checks. A short drill can screen a candidate but cannot award
// the allowance. Use private bytes before display rounding at the boundary.
export function firstClickBudget(control, trial) {
  if (control.layout || trial.layout) compareGraphics(control, trial);
  for (const key of ["scenario", "count", "pins", "population", "build", "display", "processors", "focusEmulation"]) {
    assert.deepEqual(control[key], trial[key], "Mismatched " + key);
  }
  const soak = control.scenario === "soak";
  if (soak) checkSoakPair(control, trial);
  assert(soak || control.scenario === "graphics-return");
  assert(control.build && control.count === 26 && control.pins && control.population.length === 26);
  checkStandardPopulation(control.population);
  for (const report of [control, trial]) {
    assert(report.firstClicksMs.count >= 50 && Number.isFinite(report.firstClicksMs.p95) && report.firstClicksMs.p95 > 0);
  }
  assert.equal(control.firstClicksMs.count, trial.firstClicksMs.count);
  const points = (soak ? [15, 30, "revisited"] : ["reading", "revisited", "settled-60"]).map(point => {
    const sample = report => report.samples.find(s => typeof point === "number"
      ? s.phase === "reading" && s.elapsed >= point * 60000 && s.elapsed < point * 60000 + 10000
      : s.phase === point);
    const a = sample(control)?.combinedBytes, b = sample(trial)?.combinedBytes;
    assert([a, b].every(v => Number.isSafeInteger(v) && v > 0), "Missing private bytes at " + point);
    // Keep the remaining target actionable even when a rounded percentage
    // reads 40.000. The largest passing sample is floor(60% of the control).
    const ceilingBytes = Number(3n * BigInt(a) / 5n);
    const shortfallBytes = Math.max(0, b - ceilingBytes);
    // The app target was revised to about 30%. Keep that reference distinct
    // from the original, conditional allowance for doubling first-click p95.
    const gapTo30Bytes = Math.max(0, b - Number(7n * BigInt(a) / 10n));
    return { point, reductionPct: Number(((1 - b / a) * 100).toFixed(3)), meets40Pct: shortfallBytes === 0,
      meets30Pct: gapTo30Bytes === 0, gapTo30Bytes, gapTo30MiB: mib(gapTo30Bytes),
      shortfallBytes, shortfallMiB: mib(shortfallBytes) };
  });
  const allowDouble = soak && points.every(row => row.meets40Pct);
  const controlMs = control.firstClicksMs.p95, trialMs = trial.firstClicksMs.p95;
  const limitMs = controlMs * (allowDouble ? 2 : 1);
  return { points, lowestReductionPct: Math.min(...points.map(p => p.reductionPct)),
    allowDouble, controlMs, trialMs, limitMs, withinBudget: trialMs <= limitMs };
}

export function compareGraphics(before, after) {
  assert(!before.hiddenBrowser && !after.hiddenBrowser, "Use the paired browser blocks within each launch");
  assert(!before.activity && !after.activity, "Activity traces must stay separate from timed comparisons");
  for (const name of ["scenario", "processors", "display", "count", "pins", "population", "build", "focusEmulation"]) {
    assert.deepEqual(before[name], after[name], "Mismatched " + name);
  }
  assert(["graphics", "graphics-return"].includes(before.scenario) && before.build);
  const heapTrial = before.optimizeSize !== undefined || after.optimizeSize !== undefined;
  const siteTrial = before.perSite !== undefined || after.perSite !== undefined;
  const pressureTrial = before.pressure !== undefined || after.pressure !== undefined;
  const tileTrial = before.smallerInterestArea !== undefined || after.smallerInterestArea !== undefined;
  const limitTrial = after.pressure && rendererPolicy(after.pressure.mode).shared;
  assert.equal(!!before.broadcasts, !!after.broadcasts, "Different broadcast instrumentation");
  assert.equal(!!before.switchTiming, !!after.switchTiming, "Different switch instrumentation");
  const eventTrial = before.tabEvents !== undefined || after.tabEvents !== undefined;
  const layoutTrial = checkLayoutPair(before, after);
  if (layoutTrial) assert(eventTrial && (!limitTrial ||
    preparedRendererTrial(after.pressure?.mode, after.layout?.policy)), "Unexpected placement in guest layout trial");
  if (eventTrial) {
    assert(after.tabEvents?.shared === true && before.tabEvents?.shared === (!!limitTrial || layoutTrial) &&
      before.pressure?.mode === "limit-control" && (limitTrial || after.pressure?.mode === "limit-control"),
      "Unmatched tab event policies");
  }
  if (after.pressure?.smallHeap) {
    assert.equal(before.pressure?.smallHeap, false, "Missing control heap policy verification");
  }
  assert(before.unlockEvicted === false && (tileTrial
    ? !pressureTrial && !siteTrial && !heapTrial && after.unlockEvicted === false &&
      before.smallerInterestArea === false && after.smallerInterestArea === true
    : pressureTrial
    ? !siteTrial && !heapTrial && before.scenario === "graphics-return" && after.unlockEvicted === false &&
      (limitTrial || eventTrial
        ? before.pressure?.mode === "limit-control" && before.pressure.rendererLimit === "" &&
            before.pressure.inspectPartitions === true && after.pressure.inspectPartitions === true &&
            after.pressure.rendererLimit === rendererPolicy(after.pressure.mode).limit
        : before.pressure?.mode === "control" && ["critical", "low-end"].includes(after.pressure?.mode))
    : siteTrial
    ? !heapTrial && before.scenario === "graphics-return" && after.unlockEvicted === false &&
      before.perSite === false && after.perSite === true
    : heapTrial
    ? after.unlockEvicted === false && before.optimizeSize === false && after.optimizeSize === true
    : after.unlockEvicted === true), "Unmatched experiment switches");
  return graphicsPhases.map(phase => {
    const at = r => r.samples.find(s => s.phase === phase);
    const a = at(before), b = at(after);
    if (siteTrial || limitTrial) {
      // Process assignment is the intervention. Match every document,
      // spare and helper, including several sharing one process.
      assert(a?.membership && b?.membership && a.renderers === a.membership.length &&
        b.renderers === b.membership.length, "Missing process membership at " + phase);
      assert.deepEqual(a.membership.flat().sort(), b.membership.flat().sort(), "Changed page population at " + phase);
    } else {
      assert(a && b && a.renderers === b.renderers, "Changed renderer count at " + phase);
      assert.deepEqual(a.rendererRoles, b.rendererRoles, "Changed renderer roles at " + phase);
      if (eventTrial) assert.deepEqual(a.membership, b.membership, "Changed renderer groups at " + phase);
    }
    const images = r => r.allocationChecks?.find(s => s.phase === phase)?.images;
    return { phase, combinedSavedMiB: Number((a.combinedMiB - b.combinedMiB).toFixed(2)),
      gpuSavedMiB: Number((a.gpuMiB - b.gpuMiB).toFixed(2)),
      ...(siteTrial || limitTrial ? { processesSaved: a.renderers - b.renderers,
        largestSharedGroup: Math.max(...b.membership.map(g => g.length)) } : {}),
      ...(pressureTrial || tileTrial ? { combinedSavingsPct: Number((100 * (1 - b.combinedBytes / a.combinedBytes)).toFixed(2)) } : {}),
      ...(pressureTrial && !limitTrial ? { rendererSavingsMiBByRole: Object.fromEntries(Object.keys(a.rendererRoles)
          .map(k => [k, mib(a.rendererBytesByRole[k] - b.rendererBytesByRole[k])])) } : {}),
      ...(heapTrial || siteTrial || pressureTrial || tileTrial ? { rendererSavedMiB: Number((a.rendererMiB - b.rendererMiB).toFixed(2)),
        treeSavedMiB: Number((a.treeCommitMiB - b.treeCommitMiB).toFixed(2)) } : {}),
      ...(before.scenario === "graphics" ? { sharedImageSavingsMiB: mib(images(before).bytes - images(after).bytes),
        ...(tileTrial ? { tileSavedMiB: mib(images(before).byKind.GpuRasterTile.bytes -
          images(after).byKind.GpuRasterTile.bytes) } : {}) } : {}) };
  });
}

// Three launches with identical send counters. Keep the memory target
// relative to normal process placement, even when comparing the two shared
// runs to estimate the incremental effect of background updates.
export function compareBroadcasts(control, shared, coalesced) {
  assert(control.pressure?.mode === "limit-control" && shared.pressure?.mode === coalesced.pressure?.mode &&
    control.broadcasts?.coalesce === false && shared.broadcasts?.coalesce === false &&
    coalesced.broadcasts?.coalesce === true, "Unmatched broadcast policies");
  const againstControl = trial => ({
    memory: compareGraphics(control, trial),
    timings: returnTimings(control, trial),
    clickBudget: firstClickBudget(control, trial),
  });
  const ordinary = againstControl(shared);
  const combined = againstControl(coalesced);
  const total = r => r.broadcasts.direct + r.broadcasts.background;
  const samePlacement = graphicsPhases.every(phase => {
    const groups = r => r.samples.find(s => s.phase === phase).membership.map(group => [...group].sort().join("/")).sort();
    return JSON.stringify(groups(shared)) === JSON.stringify(groups(coalesced));
  }) && shared.broadcasts.sameRenderer === coalesced.broadcasts.sameRenderer;
  return { ordinary, combined, incremental: {
    samePlacement, fewerSends: total(shared) - total(coalesced),
    fewerBackgroundSends: shared.broadcasts.background - coalesced.broadcasts.background,
    timings: returnTimings(shared, coalesced),
  } };
}

export function compareSurfaces(before, after) {
  for (const name of ["scenario", "processors", "display", "count", "pins", "population", "build", "focusEmulation"]) {
    assert.deepEqual(before[name], after[name], "Mismatched " + name);
  }
  assert(before.scenario === "surfaces" && before.build && before.hideCovered === false && after.hideCovered === true);
  for (const phase of ["reading", "settled"]) {
    const at = r => r.surfaceChecks.find(s => s.phase === phase);
    assert.equal(at(before).bound, at(after).bound, "Changed number of hosted Gardens");
    assert(at(after).hidden > at(before).hidden, "No extra covered guests were hidden");
  }
  return ["reading", "revisited", "switched", "settled", "restored"].map(phase => {
    const at = r => r.samples.find(s => s.phase === phase);
    const a = at(before), b = at(after);
    assert(a && b && a.renderers === b.renderers, "Missing sample or changed renderer population at " + phase);
    assert.deepEqual(a.rendererRoles, b.rendererRoles, "Changed renderer roles at " + phase);
    return { phase, controlMiB: a.combinedMiB, hiddenMiB: b.combinedMiB,
      savedMiB: Number((a.combinedMiB - b.combinedMiB).toFixed(2)),
      gpuSavedMiB: Number((a.gpuMiB - b.gpuMiB).toFixed(2)) };
  });
}

export function compare(before, after) {
  for (const name of ["scenario", "processors", "display", "count", "pins", "population", "build", "focusEmulation"]) {
    assert.deepEqual(before[name], after[name], "Mismatched " + name);
  }
  checkSoakPair(before, after);
  const rendererTrial = !!after.pressure && after.pressure.mode !== "limit-control";
  if (!rendererTrial) assert.equal(before.arm, "rollback");
  assert.equal(after.arm, "defaults");
  assert.equal(before.scenario, "soak");
  assert(before.build && after.build);
  function points({ samples }) {
    return [15, 30].map(minute => samples.find(row => row.phase === "reading" &&
      row.elapsed >= minute * 60_000 && row.elapsed < minute * 60_000 + 10_000))
      .concat(samples.find(row => row.phase === "revisited"));
  }
  const controls = points(before), candidates = points(after);
  return ["minute15", "minute30", "revisited"].map((phase, i) => {
    const a = controls[i]?.combinedMiB, b = candidates[i]?.combinedMiB;
    assert(a && b, "Missing checkpoint " + phase);
    return { phase, controlMiB: a, [rendererTrial ? "trialMiB" : "defaultsMiB"]: b, targetMiB: Math.round(.6 * a * 100) / 100,
      reductionPercent: Math.round((1 - b / a) * 1000) / 10 };
  });
}

// CPU is a delta over consecutive samples. Do not average the opening,
// return, and minimized bursts into the reading figure or report missing
// counters as zero. Each window begins at a real elapsed-time checkpoint.
export function readingWindow(samples, firstMinute, lastMinute, phase = "reading") {
  assert(phase === "reading" || phase === "minimized");
  assert(Number.isInteger(firstMinute) && firstMinute >= 0 &&
    Number.isInteger(lastMinute) && lastMinute > firstMinute);
  const minutes = samples.filter(row => (row.phase === phase || (firstMinute === 0 && row.phase === phase + "-start")) &&
    row.elapsed >= firstMinute * 60_000 && row.elapsed < (lastMinute + 1) * 60_000);
  assert.equal(minutes.length, lastMinute - firstMinute + 1, "Missing minute in reading window");
  let seconds = 0, durationMs = 0, unstable = 0;
  const roleSeconds = new Map();
  const attributed = minutes.some((row, i) => i && row.cpu?.roleSeconds);
  for (const [i, row] of minutes.entries()) {
    const offset = row.elapsed - (firstMinute + i) * 60_000;
    assert(offset >= 0 && offset < 10_000, "Reading interval drifted");
    if (!i) continue;
    const cpu = row.cpu;
    assert(cpu?.matched > 0 && Number.isFinite(cpu.cpuSecondsPerMinute) && cpu.cpuSecondsPerMinute >= 0 &&
      cpu.durationMs === row.elapsed - minutes[i - 1].elapsed, "Missing or discontinuous CPU sample");
    durationMs += cpu.durationMs;
    const intervalSeconds = cpu.cpuSecondsPerMinute * cpu.durationMs / 60_000;
    seconds += intervalSeconds;
    if (attributed) {
      assert(cpu.roleSeconds, "Missing role counters");
      let sum = 0;
      for (const [role, value] of Object.entries(cpu.roleSeconds)) {
        assert(Number.isFinite(value) && value >= 0);
        sum += value;
        roleSeconds.set(role, (roleSeconds.get(role) ?? 0) + value);
      }
      assert(Math.abs(sum - intervalSeconds) < 1e-6, "Role CPU does not match the process tree");
    }
    if (cpu.entered || cpu.exited) unstable++;
  }
  const first = minutes[0], last = minutes.at(-1);
  const delta = key => Number.isFinite(last[key]) && Number.isFinite(first[key]) ? last[key] - first[key] : null;
  return { firstMinute, lastMinute, durationMs, intervals: minutes.length - 1,
    intervalsWithChurn: unstable, cpuSecondsPerMinute: Number((seconds * 60_000 / durationMs).toFixed(3)),
    ...(attributed ? { cpuSecondsPerMinuteByRole: Object.fromEntries([...roleSeconds].map(([key, time]) =>
      [key, Number((time * 60_000 / durationMs).toFixed(3))])) } : {}),
    requests: delta("requests"), localSiteRequests: delta("localSiteRequests"), handlesChange: delta("handles"),
    minFreeCommitMiB: minutes.every(row => Number.isFinite(row.freeCommitMiB))
      ? Math.min(...minutes.map(row => row.freeCommitMiB)) : null };
}

export function compareQuiet(before, after) {
  for (const field of ["scenario", "processors", "display", "count", "pins", "population", "build", "focusEmulation"]) {
    assert.deepEqual(before[field], after[field], "Mismatched " + field);
  }
  assert(before.scenario === "quiet" && before.arm === "rollback" && after.arm === "defaults" && before.build);
  const result = {};
  for (const [window, phase, first] of [["reading", "reading", 0], ["afterIdleThreshold", "reading", 5],
    ["minimized", "minimized", 0]]) {
    const a = before[window], b = after[window];
    assert([a, b].every(w => w?.intervals === 5 && w.firstMinute === first && w.lastMinute === first + 5),
      "Missing or mismatched " + window + " window");
    const atEnd = report => report.samples.find(s => s.phase === phase &&
      s.elapsed >= a.lastMinute * 60_000 && s.elapsed < a.lastMinute * 60_000 + 10_000);
    const x = atEnd(before), y = atEnd(after);
    assert(x && y, "Missing end of " + phase + " window");
    const reduction = (a, b) => a > 0 && Number.isFinite(b) ? Number((100 * (1 - b / a)).toFixed(2)) : null;
    result[window] = {
      cpuReductionPct: reduction(a.cpuSecondsPerMinute, b.cpuSecondsPerMinute),
      combinedCommitReductionPct: reduction(x.combinedMiB, y.combinedMiB),
      treeCommitReductionPct: reduction(x.treeCommitMiB, y.treeCommitMiB),
      treeRamReductionPct: x.treeRamMiB == null || y.treeRamMiB == null ? null : reduction(x.treeRamMiB, y.treeRamMiB),
      controlRenderers: x.renderers, defaultsRenderers: y.renderers,
    };
  }
  return result;
}

// Compare the same destinations even when a policy changes which documents
// survive. Grouping by reload status alone hides the cost of extra reloads.
// One paired run can flag a slowdown but cannot establish visual parity.
export function returnTimings(before, after) {
  const rows = [];
  const rendererSoak = before.scenario === "soak" && !!before.pressure;
  const trial = ["graphics-return", "mixed-workspaces"].includes(before.scenario) ||
    (rendererSoak && after.pressure.mode !== "limit-control");
  function add(metric, a, b) {
    assert(a.count > 0 && a.count === b.count, "Mismatched timing population");
    const slower = ["p50", "p95"].filter(key => b[key] > a[key]);
    const field = before.scenario === "surfaces" ? "hiddenMs" : trial ? "trialMs" : "defaultsMs";
    rows.push({ metric, controlMs: a, [field]: b, slower });
  }
  add(before.scenario === "mixed-workspaces" ? "alternatingReady" : "alternatingPresentation",
    before.switchesMs, after.switchesMs);
  add("alternatingFirstClick", before.firstClicksMs, after.firstClicksMs);
  if (before.scenario === "surfaces") {
    add("rapidFirstKey", before.rapid.firstKeyMs, after.rapid.firstKeyMs);
  }
  if (rendererSoak || ["surfaces", "graphics-return", "mixed-workspaces"].includes(before.scenario)) {
    add("firstCompositedMarker", before.pixels.firstMatchMs, after.pixels.firstMatchMs);
    add("throughMarkerAndClick", before.pixels.throughClickMs, after.pixels.throughClickMs);
    if (before.scroll || after.scroll) {
      for (const distance of [1600, 4800]) {
        add("scroll" + distance, before.scroll[distance].firstMatchMs, after.scroll[distance].firstMatchMs);
      }
    }
  }
  const byRole = report => report.revisits.map(({ role, kept }) => ({ role, kept }));
  assert.deepEqual(byRole(before), byRole(after), "Mismatched return destinations");
  for (const role of new Set(before.revisits.map(v => v.role))) {
    const visits = report => report.revisits.filter(v => v.role === role);
    const a = visits(before), b = visits(after);
    const clicked = role === "garden" || (rendererSoak && role === "site");
    for (const field of clicked ? ["ready", "click"] : ["ready"]) {
      add(role + "." + field, quantiles(a.map(v => v[field])), quantiles(b.map(v => v[field])));
    }
  }
  return { rows, extraReloads: after.revisits.filter((v, i) => v.replaced && !before.revisits[i].replaced).length };
}

function comparisons(reports) {
  if (reports.some(report => report.activity)) {
    assert(reports.length <= 2 && reports.every(report => report.activity), "Unmatched activity reports");
    const pointerTimers = reports.length === 2 ? comparePointerTimers(...reports) : undefined;
    return { reports, pointerTimers };
  }
  for (const report of reports) {
    if (report.scenario === "soak") report.reading = [
      readingWindow(report.samples, 5, 10), readingWindow(report.samples, 15, 30),
    ];
  }
  const comparison = reports.length === 3 && reports.some(r => r.broadcasts) ? compareBroadcasts(...reports)
    : reports.length === 2 && reports[0].scenario === "soak" ? compare(...reports)
    : reports.length === 2 && reports[0].scenario === "mixed-workspaces" ? compareMixedWorkspaces(...reports)
    : reports.length === 2 && reports[0].scenario === "workspace" ? compareWorkspaces(...reports)
    : reports.length === 2 && reports[0].scenario === "quiet" ? compareQuiet(...reports)
    : reports.length === 2 && reports[0].scenario === "surfaces" ? compareSurfaces(...reports)
    : reports.length === 2 && ["graphics", "graphics-return"].includes(reports[0].scenario) ? compareGraphics(...reports) : undefined;
  const timings = comparison && reports.length === 2 && !["graphics", "workspace"].includes(reports[0].scenario)
    ? returnTimings(...reports) : undefined;
  const clickBudget = comparison && reports.length === 2 && reports[0].count === 26 && reports[0].pins &&
    ["soak", "graphics-return"].includes(reports[0].scenario) ? firstClickBudget(...reports) : undefined;
  return { reports, comparison, timings, clickBudget };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [out, ...files] = process.argv.slice(2);
  assert(out && files.length);
  const reports = files.map(file => summarize(JSON.parse(readFileSync(file, "utf8"))));
  writeFileSync(out, JSON.stringify(comparisons(reports), null, 2) + "\n", { flag: "wx" });
}
