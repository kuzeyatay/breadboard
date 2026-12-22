import rendererPolicies from "../../../qa/electron/renderer-policy.cjs";

// Electron 43.x Chromium traces. Keep only the main-frame commit that
// contains the lens write. A submitted frame can be dropped, and the same
// surface can be presented repeatedly without producing a new glass image.
function quantile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}

const rounded = n => Number(n.toFixed(3));

// Ring intersections determine which of the 20 cards must repaint on each
// wallpaper frame. Give both arms the same starting phase, varying it across
// pairs for the 20s palette and the 33.84s and 25.38s rings. Alternate which
// arm starts each theme, including the first (coldest) run.
export function glassPairPlan(index, themeIndex) {
  return {
    sceneEpochMs: Date.UTC(2026, 0, 1) + index * 11_300,
    order: (index + themeIndex) % 2 ? ["candidate", "baseline"] : ["baseline", "candidate"],
  };
}

export function glassTrialSettings({ depthTrial = false, controlOnly = false, lowEndTrial = false, painterTrial = false }, candidate) {
  if (painterTrial) return { controlPainter: !candidate, pauseHidden: true, noDepth: true, depthTrial: false };
  // Measure both real WebGL contexts with the product defaults in both
  // launches. Only Chromium's device policy changes between processes.
  if (lowEndTrial) return { depthTrial: true, pauseHidden: true, noDepth: true };
  const enabled = candidate && !controlOnly;
  return { depthTrial, pauseHidden: depthTrial || enabled, noDepth: depthTrial && enabled };
}

// Inject only in the disposable fixture document. Advance by real elapsed time.
// Chromium presentation timestamps, rAF, timers and performance.now are untouched.
export function alignGlassScene(epochMs, clock = Date) {
  const now = clock.now;
  const offset = epochMs - now();
  clock.now = () => now() + offset;
}

export function readGlassTrace(events, hz) {
  if (!Number.isFinite(hz) || hz <= 0) throw Error("Display refresh rate unavailable");
  const marker = events.find(e => e.name === "breadboard:start");
  if (!marker) throw Error("Missing renderer timing markers");
  const timeline = events.filter(e => e.pid === marker.pid &&
    (e.name.startsWith("breadboard:") || e.name === "PipelineReporter" || e.name === "SendBeginMainFrameToCommit"))
    .sort((a, b) => a.ts - b.ts);
  const end = timeline.find(e => e.name === "breadboard:end")?.ts;
  if (!(end > marker.ts)) throw Error("Incomplete renderer trace");
  const open = new Map(), frames = [], writes = [], inputs = [];
  let wallpaper = 0;
  for (const e of timeline) {
    if (e.name.startsWith("breadboard:")) {
      if (e.ts < marker.ts || e.ts > end) continue;
      if (e.name === "breadboard:lens") writes.push(e.ts);
      if (e.name === "breadboard:input") inputs.push(e.ts);
      if (e.name === "breadboard:wallpaper") wallpaper++;
      continue;
    }
    const key = e.id2?.local;
    if (key == null) continue;
    if (e.name === "PipelineReporter" && e.ph === "b") {
      open.set(key, { state: e.args?.frame_reporter?.state });
      continue;
    }
    const frame = open.get(key);
    if (!frame) continue;
    if (e.name === "SendBeginMainFrameToCommit") {
      if (e.ph === "b") frame.start = e.ts;
      if (e.ph === "e") frame.commit = e.ts;
    } else if (e.ph === "e") {
      open.delete(key);
      if (frame.state === "STATE_PRESENTED_ALL" && frame.commit >= frame.start &&
          frame.commit >= marker.ts && frame.start <= end) frames.push({ ...frame, present: e.ts });
    }
  }

  const presents = [], latency = [];
  let inputIndex = 0;
  for (const frame of frames) {
    const draw = writes.find(t => t >= frame.start && t <= frame.commit);
    if (draw == null || presents.at(-1) === frame.present) continue;
    presents.push(frame.present);
    // An event may have been coalesced with the following one. Include the
    // oldest pending event so stalls cannot disappear from the latency tail.
    if (inputs[inputIndex] <= draw) {
      latency.push((frame.present - inputs[inputIndex]) / 1000);
      while (inputs[inputIndex] <= draw) inputIndex++;
    }
  }
  if (presents.length < 2 || !latency.length || !wallpaper) throw Error("No usable glass presentation trace");
  const intervals = presents.slice(1).map((t, i) => (t - presents[i]) / 1000);
  const missed = intervals.reduce((n, dt) => n + Math.max(0, Math.round(dt * hz / 1000) - 1), 0);
  return {
    durationMs: rounded((end - marker.ts) / 1000),
    glassWrites: writes.length, wallpaperUploads: wallpaper, inputs: inputs.length,
    distinctFrames: presents.length, matchedInputs: latency.length,
    fps: rounded(intervals.length * 1e6 / (presents.at(-1) - presents[0])),
    p95Ms: rounded(quantile(intervals, 0.95)), p99Ms: rounded(quantile(intervals, 0.99)),
    peakMs: rounded(Math.max(...intervals)), missedPct: rounded(100 * missed / (intervals.length + missed)),
    inputP95Ms: rounded(quantile(latency, 0.95)),
    intervalsMs: intervals.map(rounded), inputToPresentationMs: latency.map(rounded),
  };
}

// Use the same fixed policy choices as the long tab comparison. Keep the
// ordinary control free of managed switches in each fresh Electron process.
export function glassRendererFlags(mode, candidate) {
  const { rendererPolicy, soakRendererTrial } = rendererPolicies;
  if (mode !== "low-end" && !soakRendererTrial(mode, "defaults")) throw Error("Invalid glass trial");
  const { lowEnd, limit, smallHeap } = rendererPolicy(mode);
  if (!lowEnd) throw Error("Expected a low-memory renderer policy");
  if (!candidate) return [];
  const flags = ["--enable-low-end-device-mode", "--disable-rgba-4444-textures"];
  if (limit) flags.push("--renderer-process-limit=" + limit);
  if (smallHeap) flags.push("--js-flags=--optimize-for-size");
  return flags;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.floor(values.length / 2);
  return (sorted[i] + sorted[sorted.length - 1 - i]) / 2;
}

function validCounts(counts) {
  return ["uploads", "draws", "scans"].every(key => Number.isSafeInteger(counts?.[key]) && counts[key] >= 0);
}

export function compareTrials(pairs, hz, { controlOnly = false, unified = false, depthTrial = false, lowEndTrial = false, rendererTrial, painterTrial = false } = {}) {
  if (!pairs.length) throw Error("Missing matched runs");
  if (!Number.isFinite(hz) || hz <= 0) throw Error("Display refresh rate unavailable");
  const review = [];
  if (pairs.length < 5) review.push("Fewer than five pairs");
  const samples = pairs.flatMap(pair => [pair.baseline, pair.candidate]);
  let visiblePrivateMiB;
  if (rendererTrial && !lowEndTrial) throw Error("Renderer comparison needs separate launches");
  if (lowEndTrial) {
    if (!unified || depthTrial || controlOnly) throw Error("Incompatible device policy trial");
    if (pairs.some(p => p.baseline.lowEnd !== false || p.candidate.lowEnd !== true)) {
      review.push("Missing device policy comparison");
    }
    if (rendererTrial) {
      glassRendererFlags(rendererTrial, true);
      const { limit, smallHeap } = rendererPolicies.rendererPolicy(rendererTrial);
      if (pairs.some(({ baseline, candidate }) => baseline.rendererLimit !== "" || baseline.jsFlags !== "" ||
          candidate.rendererLimit !== limit || candidate.jsFlags !== (smallHeap ? "--optimize-for-size" : "") ||
          baseline.perSite !== false || candidate.perSite !== false)) {
        review.push("Unexpected renderer switches");
      }
    }
    if (samples.some(s => s.compositing !== "enabled" || s.webgl !== "enabled")) {
      review.push("Hardware graphics unavailable");
    }
    if (samples.some(s => s.ramp?.maxError !== 0 || s.ramp?.distinct?.length !== 3 ||
        s.ramp.distinct.some(n => n !== 256))) review.push("Color ramp did not preserve all 256 channel values");
    if (samples.some(s => s.ramp?.cssMaxError !== 0)) review.push("CSS tiles did not preserve all 256 channel values");
  }
  if (depthTrial || lowEndTrial) {
    const confirmed = (contexts, depth) => contexts?.length === 2 &&
      ["wallpaper", "lens"].every(role => contexts.some(c =>
        c.role === role && c.depth === depth && c.width > 0 && c.height > 0));
    const valid = (sample, depth) => confirmed(sample.adapter?.contexts, depth) &&
      confirmed(sample.visibleMemory?.contexts, depth);
    if (pairs.some(p => !valid(p.baseline, !lowEndTrial) || !valid(p.candidate, controlOnly))) {
      review.push("WebGL depth settings unconfirmed");
    } else if (pairs.some(({ baseline, candidate }) => baseline.visibleMemory.contexts.some(a =>
      !candidate.visibleMemory.contexts.some(b => a.role === b.role && a.width === b.width && a.height === b.height)))) {
      review.push("Graphics buffer dimensions differ at the memory sample");
    }
    // Windows Electron reports privateBytes in KiB. Process totals include
    // allocator caching and unrelated allocations, not just depth attachments.
    visiblePrivateMiB = {};
    for (const role of ["gpu", "renderer"]) {
      const read = sample => sample.visibleMemory?.[role]?.privateBytes / 1024;
      if (samples.some(s => !Number.isFinite(read(s)) || read(s) <= 0)) {
        review.push("Missing visible private memory for " + role);
        continue;
      }
      const deltas = pairs.map(p => read(p.candidate) - read(p.baseline));
      visiblePrivateMiB[role] = {
        baseline: rounded(median(pairs.map(p => read(p.baseline)))),
        candidate: rounded(median(pairs.map(p => read(p.candidate)))),
        pairedDelta: rounded(median(deltas)), deltas: deltas.map(rounded),
      };
    }
  }
  // A slow first shader compile or recorder startup can bias either arm.
  // More than one second is >5% of the shortest scene cycle. Retain the
  // entire pair and its measured metrics, but block an apparent pass.
  if (samples.some(sample => sample.sceneEpochMs !== undefined) &&
      pairs.some(({ baseline, candidate }) => !Number.isFinite(baseline.sceneEpochMs) ||
        baseline.sceneEpochMs !== candidate.sceneEpochMs ||
        !Number.isFinite(baseline.withTrace?.sceneStartMs) || !Number.isFinite(candidate.withTrace?.sceneStartMs) ||
        Math.abs(baseline.withTrace.sceneStartMs - candidate.withTrace.sceneStartMs) > 1000)) {
    review.push("Scene timing unmatched or skewed by more than 1 s");
  }
  const adapters = new Set(samples.map(({ adapter }) =>
    JSON.stringify([adapter?.renderer, adapter?.dpr, adapter?.width, adapter?.height])));
  if (adapters.size > 1) review.push("Renderer or pixel ratio changed");
  if (samples.some(({ adapter }) => typeof adapter?.renderer !== "string" || !adapter.renderer.trim() ||
      /unavailable|swiftshader|llvmpipe|basic render driver/i.test(adapter.renderer))) {
    review.push("Hardware rendering unconfirmed");
  }
  if (samples.some(({ adapter }) => [adapter?.dpr, adapter?.width, adapter?.height]
    .some(n => !Number.isFinite(n) || n <= 0))) review.push("Display scale or viewport missing");
  // Both modes exercise a real hidden window. Only standalone pages can
  // override document.hidden to exercise the separate visibility race.
  if (samples.some(({ windowHidden, hidden }) => typeof windowHidden?.hidden !== "boolean" ||
      !validCounts(windowHidden) || (!unified && !validCounts(hidden)))) {
    review.push("Missing or invalid background measurements");
  }
  if (samples.some(sample => sample.windowHidden?.hidden === false)) review.push("Window remained visible");
  const busy = counts => validCounts(counts) && (counts.uploads > 0 || counts.draws > 0 || counts.scans > 0);
  if (!controlOnly && pairs.some(({ candidate }) => busy(candidate.hidden) || busy(candidate.windowHidden))) {
    review.push("Candidate kept working in the background");
  }
  const byMetric = {};
  for (const key of ["fps", "p95Ms", "p99Ms", "peakMs", "missedPct", "inputP95Ms"]) {
    if (samples.some(sample => !Number.isFinite(sample.motion[key]))) throw Error("Missing metric " + key);
    const baseline = median(pairs.map(p => p.baseline.motion[key]));
    const candidate = median(pairs.map(p => p.candidate.motion[key]));
    const slower = pairs.filter(p => key === "fps"
      ? p.candidate.motion[key] < p.baseline.motion[key]
      : p.candidate.motion[key] > p.baseline.motion[key]).length;
    byMetric[key] = { baseline, candidate, slowerPairs: slower };
    // The five percent motion allowance applies only to Liquid Glass.
    // Lost refreshes and input delay still have separate review thresholds.
    if (key === "fps" ? candidate < baseline * 0.95 :
        key === "missedPct" ? candidate > baseline + 0.5 :
        key === "inputP95Ms" ? candidate >= baseline + 1000 / hz :
        candidate > baseline * 1.05) review.push(`${key} crossed investigation threshold`);
    if (slower === pairs.length && (key === "inputP95Ms" || key === "missedPct")) {
      review.push(`${key} regressed in every pair`);
    }
  }
  // Compare the amount of visible work even when the two runs uploaded
  // different numbers of wallpaper frames. Keep all pairs in the FPS result.
  let sceneWork;
  if (samples.some(sample => sample.sceneEpochMs !== undefined)) {
    if (samples.some(({ motion, withTrace }) => !Number.isSafeInteger(motion.wallpaperUploads) ||
        motion.wallpaperUploads <= 0 || !Number.isSafeInteger(withTrace?.cardCopies) || withTrace.cardCopies <= 0)) {
      review.push("Missing visible card or wallpaper work");
    } else {
      const rate = sample => sample.withTrace.cardCopies / sample.motion.wallpaperUploads;
      const deltas = pairs.map(({ baseline, candidate }) => 100 * (rate(candidate) / rate(baseline) - 1));
      sceneWork = {
        copiesPerUploadDeltaPct: deltas.map(rounded),
        medianAbsoluteDeltaPct: rounded(median(deltas.map(Math.abs))),
      };
    }
  }
  if (painterTrial) {
    const active = s => Number.isSafeInteger(s?.wallpaperFrames) && s.wallpaperFrames > 0 &&
      Number.isSafeInteger(s.sampledRevisions) && s.sampledRevisions > 0 &&
      s.sampledRevisions <= s.wallpaperFrames + 1;
    if (samples.some(s => !active(s.noTrace) || !active(s.withTrace) ||
      s.windowHidden?.wallpaperFrames !== 0 || s.windowHidden?.sampledRevisions !== 0)) {
      review.push("Missing live wallpaper work or drawing while hidden");
    } else {
      const rate = sample => (sample.noTrace.rendererCpuMs + sample.noTrace.gpuCpuMs) / sample.noTrace.wallpaperFrames;
      if (samples.some(s => !Number.isFinite(rate(s)) || rate(s) <= 0)) throw Error("No CPU measurement for visible work");
      const ratios = pairs.map(p => rate(p.candidate) / rate(p.baseline));
      byMetric.cpuMsPerWallpaperFrame = { baseline: median(pairs.map(p => rate(p.baseline))),
        candidate: median(pairs.map(p => rate(p.candidate))), medianRatio: median(ratios), ratios };
      if (pairs.some(p => Math.abs(p.candidate.noTrace.wallpaperFrames / p.baseline.noTrace.wallpaperFrames - 1) > .05 ||
          Math.abs(p.candidate.noTrace.sampledRevisions / p.baseline.noTrace.sampledRevisions - 1) > .05)) {
        review.push("Wallpaper or sampled revision counts differ by over five percent");
      }
    }
  }
  return { pairs: pairs.length, byMetric, review, sceneWork, visiblePrivateMiB };
}
