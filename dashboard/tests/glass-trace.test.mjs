import test from "node:test";
import assert from "node:assert/strict";
import { alignGlassScene, glassPairPlan, glassRendererFlags, glassTrialSettings, readGlassTrace, compareTrials } from "../scripts/glass/timing.mjs";

test("paired glass trials start at matching ring and palette phases and advance in real time", () => {
  const phases = [];
  for (let i = 0; i < 5; i++) {
    const dark = glassPairPlan(i, 0), light = glassPairPlan(i, 1);
    assert.deepEqual(dark.order, light.order.slice().reverse());
    assert.equal(dark.order[0], i % 2 ? "candidate" : "baseline");
    const starts = [0, 11500].map(start => {
      let elapsed = 0;
      const clock = { now: () => start + elapsed };
      alignGlassScene(dark.sceneEpochMs, clock);
      assert.equal(clock.now(), dark.sceneEpochMs);
      elapsed += 1250;
      return [33840, 25380, 20000].map(period => clock.now() % period);
    });
    assert.deepEqual(starts[0], starts[1]);
    assert.equal(starts[0][2], (dark.sceneEpochMs + 1250) % 20000);
    phases.push(starts[0]);
  }
  for (let k = 0; k < 3; k++) assert.equal(new Set(phases.map(p => p[k])).size, 5);
});

const mark = (name, ts, pid = 123) => ({ name: "breadboard:" + name, pid, ts, ph: "I" });
function frame(at, state = "STATE_PRESENTED_ALL", id = "0x1") {
  const edge = (name, ph, ts, args) => ({ name, ph, ts, pid: 123, id2: { local: id }, args });
  return [
    edge("PipelineReporter", "b", at, { frame_reporter: { state } }),
    edge("SendBeginMainFrameToCommit", "b", at + 1000),
    edge("SendBeginMainFrameToCommit", "e", at + 6000),
    edge("PipelineReporter", "e", at + 15500),
  ];
}

test("glass metrics require a committed lens update and use presentation time for latency", () => {
  const events = [
    mark("start", 0), mark("wallpaper", 1200),
    ...frame(0), mark("input", 1800), mark("lens", 2500), mark("lens", 2800),
    ...frame(16667, "STATE_DROPPED", "0x9"), mark("input", 18000), mark("lens", 19000),
    ...frame(33333), mark("lens", 34500, 555), mark("lens", 41500),
    ...frame(50000), mark("input", 51200), mark("lens", 54000), mark("end", 60000),
  ];
  const result = readGlassTrace(events.reverse(), 60);
  assert.equal(result.distinctFrames, 2, "dropped, repeated and out-of-commit draws are excluded");
  assert.equal(result.glassWrites, 5);
  assert.equal(result.inputP95Ms, 47.5);
  assert.equal(result.missedPct, 66.667);
  assert.equal(result.fps, 20);
  assert.throws(() => readGlassTrace([], 60), /Missing/);
  assert.throws(() => readGlassTrace(events, 0), /refresh/);
  assert.throws(() => readGlassTrace(events.filter(e => e.name !== "breadboard:lens"), 60), /No usable/);
});

function sampleTrial() {
  return {
    adapter: { dpr: 1.25, renderer: "GPU", width: 1002, height: 762 },
    hidden: { scans: 0, uploads: 0, draws: 0 },
    windowHidden: { hidden: true, scans: 0, uploads: 0, draws: 0 },
    motion: { fps: 60, p95Ms: 16.7, p99Ms: 18, peakMs: 20, inputP95Ms: 32, missedPct: 0.1, wallpaperUploads: 100 },
    sceneEpochMs: 10000, withTrace: { sceneStartMs: 11600, cardCopies: 1000 },
  };
}

test("a depth trial fixes hidden pausing in both arms without changing the existing pause comparison", () => {
  assert.deepEqual(glassTrialSettings({}, false), { depthTrial: false, pauseHidden: false, noDepth: false });
  assert.deepEqual(glassTrialSettings({}, true), { depthTrial: false, pauseHidden: true, noDepth: false });
  const config = { depthTrial: true };
  const baseline = { depthTrial: true, pauseHidden: true, noDepth: false };
  assert.deepEqual(glassTrialSettings(config, false), baseline);
  assert.deepEqual(glassTrialSettings(config, true), { ...baseline, noDepth: true });
  assert.deepEqual(glassTrialSettings({ ...config, controlOnly: true }, true), baseline);
});

test("painter comparisons require advancing wallpaper and sampled revisions independently of uploads", () => {
  const config = { painterTrial: true, unified: true };
  assert.equal(glassTrialSettings(config, false).controlPainter, true);
  assert.equal(glassTrialSettings(config, true).controlPainter, false);
  const trial = () => {
    const sample = sampleTrial();
    sample.noTrace = { rendererCpuMs: 120, gpuCpuMs: 80, wallpaperFrames: 100, sampledRevisions: 99 };
    Object.assign(sample.withTrace, sample.noTrace);
    Object.assign(sample.windowHidden, { wallpaperFrames: 0, sampledRevisions: 0 });
    return sample;
  };
  const pairs = Array.from({ length: 5 }, () => ({ baseline: trial(), candidate: trial() }));
  assert.equal(compareTrials(pairs, 60, config).byMetric.cpuMsPerWallpaperFrame.medianRatio, 1);
  pairs[0].candidate.noTrace.sampledRevisions = 0;
  assert.match(compareTrials(pairs, 60, config).review.join(), /Missing live wallpaper/);
});

test("depth comparisons verify both live contexts and summarize paired private memory outside motion", () => {
  function trial(depth, mib) {
    const sample = sampleTrial();
    sample.adapter.contexts = ["wallpaper", "lens"].map(role => ({ role, depth, width: 900, height: 500 }));
    sample.visibleMemory = { contexts: structuredClone(sample.adapter.contexts),
      gpu: { privateBytes: mib * 1024 }, renderer: { privateBytes: 100 * 1024 } };
    return sample;
  }
  const pairs = [1, 2, 3, 4, 5].map(i => ({ baseline: trial(true, 200 + i), candidate: trial(false, 195) }));
  const compare = () => compareTrials(pairs, 60, { depthTrial: true });
  assert.deepEqual(compare().review, []);
  assert.deepEqual(compare().visiblePrivateMiB.gpu, {
    baseline: 203, candidate: 195, pairedDelta: -8, deltas: [-6, -7, -8, -9, -10],
  });
    pairs[0].candidate.visibleMemory.contexts[1].width++;
    assert.deepEqual(compare().review, ["Graphics buffer dimensions differ at the memory sample"]);
    pairs[0].candidate.visibleMemory.contexts[1].width--;
    pairs[0].candidate.adapter.contexts[1].depth = true;
  assert.deepEqual(compare().review, ["WebGL depth settings unconfirmed"]);
  for (const pair of pairs) pair.candidate = trial(true, 200);
  assert.deepEqual(compareTrials(pairs, 60, { depthTrial: true, controlOnly: true }).review, []);
  delete pairs[0].candidate.visibleMemory.gpu;
  assert.ok(compare().review.includes("Missing visible private memory for gpu"));
});

test("glass launches only accept the device and process settings from the idle comparison", () => {
  const mode = "limit-six-small-heap-low-end";
  assert.deepEqual(glassRendererFlags(mode, false), []);
  assert.deepEqual(glassRendererFlags(mode, true), [
    "--enable-low-end-device-mode", "--disable-rgba-4444-textures", "--renderer-process-limit=6", "--js-flags=--optimize-for-size",
  ]);
  assert.deepEqual(glassRendererFlags("limit-low-end", true), ["--enable-low-end-device-mode", "--disable-rgba-4444-textures", "--renderer-process-limit=12"]);
  assert.deepEqual(glassRendererFlags("low-end", true), ["--enable-low-end-device-mode", "--disable-rgba-4444-textures"]);
  for (const invalid of ["critical", "site-low-end", "limit-control", "--renderer-process-limit=1"]) {
    assert.throws(() => glassRendererFlags(invalid, true));
  }
});

test("low-memory launches keep production depth and require hardware, matched sizes and both policies", () => {
  const config = { lowEndTrial: true, unified: true };
  const trial = lowEnd => {
    assert.deepEqual(glassTrialSettings(config, lowEnd), { depthTrial: true, pauseHidden: true, noDepth: true });
    const sample = { ...sampleTrial(), lowEnd, webgl: "enabled", compositing: "enabled" };
    sample.ramp = { maxError: 0, cssMaxError: 0, distinct: [256, 256, 256] };
    sample.adapter.contexts = ["wallpaper", "lens"].map(role => ({ role, depth: false, width: 900, height: 500 }));
    sample.visibleMemory = { contexts: structuredClone(sample.adapter.contexts),
      gpu: { privateBytes: 120000 }, renderer: { privateBytes: 90000 } };
    return sample;
  };
  const pairs = Array.from({ length: 5 }, () => ({ baseline: trial(false), candidate: trial(true) }));
  assert.deepEqual(compareTrials(pairs, 60, config).review, []);
  for (const change of [
    pair => pair.baseline.lowEnd = true,
    pair => pair.candidate.webgl = "unavailable",
    pair => pair.candidate.ramp.distinct[1] = 16,
    pair => pair.candidate.ramp.cssMaxError = 17,
    pair => pair.baseline.compositing = "disabled_software",
    pair => pair.candidate.visibleMemory.contexts[0].width--,
    pair => pair.baseline.adapter.contexts[0].depth = true,
    pair => pair.candidate.motion.fps = 56,
  ]) {
    const broken = structuredClone(pairs);
    for (const pair of broken) change(pair);
    assert(compareTrials(broken, 60, config).review.length > 0);
  }
  assert.throws(() => compareTrials(pairs, 60, { ...config, depthTrial: true }));
  const renderer = { ...config, rendererTrial: "limit-six-small-heap-low-end" };
  assert.ok(compareTrials(pairs, 60, renderer).review.includes("Unexpected renderer switches"));
  for (const pair of pairs) {
    Object.assign(pair.baseline, { rendererLimit: "", jsFlags: "", perSite: false });
    Object.assign(pair.candidate, { rendererLimit: "6", jsFlags: "--optimize-for-size", perSite: false });
  }
  assert.deepEqual(compareTrials(pairs, 60, renderer).review, []);
  for (const change of [
    pair => pair.baseline.rendererLimit = "6",
    pair => pair.candidate.jsFlags = "",
    pair => pair.candidate.perSite = true,
    pair => pair.candidate.rendererLimit = "12",
  ]) {
    const broken = structuredClone(pairs);
    change(broken[0]);
    assert.ok(compareTrials(broken, 60, renderer).review.includes("Unexpected renderer switches"));
  }
});

test("glass comparisons flag per-metric regressions and short or consistently worse trials", () => {
  const baseline = sampleTrial();
  const pair = { baseline, candidate: structuredClone(baseline) };
  assert.deepEqual(compareTrials(Array(5).fill(pair), 60).review, []);
  assert.ok(compareTrials([pair], 60).review.includes("Fewer than five pairs"));
  Object.assign(pair.candidate.motion, { fps: 59.9, p95Ms: 17.8, p99Ms: 21, inputP95Ms: 49, missedPct: 0.61 });
  const result = compareTrials(Array(5).fill(pair), 60);
  assert.ok(result.review.includes("inputP95Ms regressed in every pair"));
  for (const metric of ["p95Ms", "p99Ms", "inputP95Ms", "missedPct"]) {
    assert.ok(result.review.includes(metric + " crossed investigation threshold"));
  }
});

test("the glass motion allowance includes five percent but excludes larger losses", () => {
  const baseline = sampleTrial(), candidate = sampleTrial();
  const pairs = Array(5).fill({ baseline, candidate });
  Object.assign(candidate.motion, { fps: 57, peakMs: 21 });
  assert.deepEqual(compareTrials(pairs, 60).review, []);
  Object.assign(candidate.motion, { fps: 56.99, peakMs: 21.01 });
  assert.deepEqual(compareTrials(pairs, 60).review,
    ["fps crossed investigation threshold","peakMs crossed investigation threshold"]);
});

test("a cold start cannot pass by shifting the paired scene more than one second", () => {
  const baseline = sampleTrial();
  const pairs = Array.from({ length: 5 }, () => ({ baseline, candidate: structuredClone(baseline) }));
  pairs[0].candidate.withTrace.sceneStartMs -= 1000;
  assert.deepEqual(compareTrials(pairs, 60).review, []);
  pairs[0].candidate.withTrace.sceneStartMs--;
  const result = compareTrials(pairs, 60);
  assert.deepEqual(result.review, ["Scene timing unmatched or skewed by more than 1 s"]);
  assert.equal(result.pairs, 5);
  assert.equal(result.byMetric.fps.baseline, 60);
  delete pairs[0].candidate.withTrace.sceneStartMs;
  assert.deepEqual(compareTrials(pairs, 60).review, result.review);
});

test("mismatched renderers and hidden work cannot be treated as a clean trial", () => {
  const sample = {
    ...sampleTrial(),
    motion: { fps: 120, p95Ms: 8.4, p99Ms: 8.5, peakMs: 8.6, inputP95Ms: 16, missedPct: 0, wallpaperUploads: 100 },
    windowHidden: { hidden: true, scans: 1, uploads: 0, draws: 0 },
  };
  const pair = { baseline: sample, candidate: structuredClone(sample) };
  const pairs = Array(5).fill(pair);
  assert.deepEqual(compareTrials(pairs, 120, { controlOnly: true }).review, []);
  assert.deepEqual(compareTrials(pairs, 120).review, ["Candidate kept working in the background"]);
  pair.candidate.windowHidden.scans = 0;
  pair.candidate.adapter.renderer = "SwiftShader";
  assert.deepEqual(compareTrials(pairs, 120).review, ["Renderer or pixel ratio changed", "Hardware rendering unconfirmed"]);
  delete pair.candidate.motion.inputP95Ms;
  assert.throws(() => compareTrials(pairs, 120), /Missing metric/);
});

test("strict comparisons distinguish a guest from a missing background reading", () => {
  const pairs = Array.from({ length: 5 }, () => ({ baseline: sampleTrial(), candidate: sampleTrial() }));
  const trial = pairs[0].candidate;
  delete trial.hidden;
  const missing = "Missing or invalid background measurements";
  assert.deepEqual(compareTrials(pairs, 60).review, [missing]);
  const guest = () => compareTrials(pairs, 60, { unified: true }).review;
  assert.deepEqual(guest(), []);
  trial.windowHidden.uploads = -1;
  assert.deepEqual(guest(), [missing]);
  delete trial.windowHidden;
  assert.deepEqual(guest(), [missing]);
  trial.windowHidden = sampleTrial().windowHidden;
  for (const { baseline, candidate } of pairs) {
    delete baseline.adapter.renderer;
    delete candidate.adapter.renderer;
  }
  assert.deepEqual(guest(), ["Hardware rendering unconfirmed"]);
  delete trial.adapter.dpr;
  assert.ok(guest().includes("Display scale or viewport missing"));
  assert.throws(() => compareTrials(pairs, 0), /refresh/);
});

test("scene comparisons normalize copies by upload count and surface incomplete motion", () => {
  const pairs = Array.from({ length: 5 }, () => ({ baseline: sampleTrial(), candidate: sampleTrial() }));
  for (const [i, { candidate }] of pairs.entries()) {
    candidate.motion.wallpaperUploads = 50;
    candidate.withTrace.cardCopies = 490 + 5 * i;
  }
  assert.deepEqual(compareTrials(pairs, 60).sceneWork, {
    copiesPerUploadDeltaPct: [-2, -1, 0, 1, 2], medianAbsoluteDeltaPct: 1,
  });
  pairs[0].baseline.motion.wallpaperUploads = 0;
  assert.deepEqual(compareTrials(pairs, 60).review, ["Missing visible card or wallpaper work"]);
  pairs[0].baseline.motion.wallpaperUploads = 100;
  delete pairs[0].candidate.withTrace.cardCopies;
  assert.deepEqual(compareTrials(pairs, 60).review, ["Missing visible card or wallpaper work"]);
});
