// Distill isolated resource fixtures. Leave process IDs, window handles,
// profile paths, document identifiers and test data in the scratch directory.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cpuDelta } from "../tests/helpers/tab-resource-sampling.cjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = new Map(process.argv.slice(2).map(arg => {
  const pos = arg.indexOf("=");
  if (pos < 1) throw Error("Expected name=file.json");
  return [arg.slice(0, pos), path.resolve(arg.slice(pos + 1))];
}));
const read = key => JSON.parse(fs.readFileSync(args.get(key), "utf8"));
const sha = filename => createHash("sha256").update(fs.readFileSync(filename)).digest("hex");
const percentile = (values, p) => values.length ? [...values].sort((a,b)=>a-b)[Math.ceil(values.length*p/100)-1] : null;
const medians = values => ({ p50:percentile(values,50), p95:percentile(values,95), p99:percentile(values,99) });
const sum = list => list.reduce((a,b)=>a+b,0);

function counterChanges(start, end) {
  if (!start || !end) return null;
  const before = new Map(start.map(row=>[row.id,row]));
  const matches = end.filter(row => before.has(row.id) && !before.get(row.id).failed && !row.failed);
  return { matched: matches.length,
    ...Object.fromEntries(["hidden","ticks","longTasks","ipc"].map(key=>[key,
      sum(matches.map(row=>Math.max(0, (row[key] ?? 0)-(before.get(row.id)[key] ?? 0))))])) };
}

function workload(report, residencyOnly = false) {
  if (!report.complete && !residencyOnly) throw Error("Incomplete workload. Retain the interruption separately.");
  const { count, electron, processors, display, duration, cycles, flags, phases, samples, switches, actions, revisits } = report;
  const start = samples.find(s=>s.phase==="reading-start" || s.phase==="residency-start");
  const switching = samples.findIndex(s=>s.phase==="switches");
  if (!start || (!residencyOnly && switching < 1) || samples.some(s=>!s.sampler)) throw Error("A separate observer and full measurements are required");
  if (residencyOnly && (!report.soak || report.simulatedAging || report.complete ||
      samples.at(-1).phase!=="residency" || samples.at(-1).at-start.at < 1800000)) {
    throw Error("Only a complete 30-minute residency series with interrupted revisits can be saved here");
  }
  const summary = samples.map((s, i) => ({ phase: s.phase, tMs: s.at-start.at, ...s.totals,
    ...(i ? { interval:cpuDelta({ ...samples[i-1], sampledAt:samples[i-1].at }, { ...s, sampledAt:s.at }) } : {}),
    loads: s.loads, sends: s.sends, cacheBytes:s.cacheBytes, dormant:s.dormant, deferred:s.deferred, samplerMs:s.sampleElapsedMs,
    ...(s.lifecycle ? { sleepingTransitions:s.lifecycle.sleeps, unloads:s.lifecycle.unloaded } : {}) }));
  return {
    count, electron, processors, display, phaseTargetMs:duration, cycles, flags,
    simulatedAging:!!report.simulatedAging,
    listenerWarnings:report.listenerWarnings,
    keepLoadedChoices:actions.filter(a=>a.keep).length,
    phases, samples:summary, switches:switches.length, complete:!!report.complete,
    switchesIpc:switching>0 ? samples[switching].sends-samples[switching-1].sends : null,
    dispatchToManagerPresentedMs:medians(switches),
    peakPrivateBytes:Math.max(...samples.map(s=>s.totals.privateBytes)),
    counters:counterChanges(report.startCounters,report.endCounters),
    samplerMs:medians(samples.map(s=>s.sampleElapsedMs)),
    roleSnapshots:samples.filter(s=>["reading","minimized","residency","end"].includes(s.phase))
      .filter(s=>s.phase!=="residency" || (Math.round((s.at-start.at)/60000)%15===0))
      .map(s=>({phase:s.phase,tMs:s.at-start.at,roles:s.byRole})),
    lifecycle:samples.at(-1).lifecycle, failureDrill:report.lifecycle,
    ...(report.soak ? { residency: { measuredMs:samples.findLast(s=>s.phase==="residency").at-start.at,
      plannedReturns:actions.length, verifiedReturns:revisits?.length ?? 0 } } : {}),
    ...(revisits ? { revisits:[false,true].map(cold=>{
      const rows = revisits.filter(r=>r.cold===cold);
      return { cold, count:rows.length, scriptedClickMs:medians(rows.map(r=>r.usable)) };
    }) } : {}),
  };
}
function summarizePolicies(data) {
  const { count, electron, display, cycles, duration, comparison } = data;
  if (!data.complete || !comparison || !Number.isInteger(cycles) || cycles < 1) throw Error("Incomplete policy test");
  const summarize = (rows, arms, expected) => {
    if (rows.length !== 2 + cycles * arms.length) throw Error("Incomplete matched series");
    for (let pair = 0; pair <= cycles; pair++) {
      const observed = rows.filter(r=>r.pair===pair).map(r=>r.arm).sort();
      const wanted = pair ? [...arms].sort() : ["control","control"];
      if (observed.join() !== wanted.join()) throw Error("Unmatched policy arms");
    }
    return rows.map(({pair,arm,series,usage,messages,restoreMs,restoredPrivateBytes,restoreCpuMs,restoreDurationMs,restoredProcesses}) => {
      if (series.length !== expected || !Number.isFinite(usage.cpuSecondsPerMinute) ||
          !Number.isFinite(usage.privateBytes) || series.some(s => s.incorrect !== 0 ||
            !Number.isFinite(s.usableMs) || !Number.isFinite(s.visibleMs) || s.visibleMs > s.usableMs)) {
        throw Error("Incomplete switching or invalid pixel measurements");
      }
      const { durationMs, cpuSecondsPerMinute, entered, exited, privateBytes, privateWorkingSetBytes, processes, samplerCpuMs } = usage;
      return { pair, arm, durationMs, cpuSecondsPerMinute, entered, exited, privateBytes, privateWorkingSetBytes,
        processes, samplerCpuMs, messages, restoreMs, restoredPrivateBytes, switches: series.length,
        ...(restoreMs === undefined ? {} : {firstSwitchMs:series[0].usableMs,restoreCpuMs,restoreDurationMs,restoredProcesses}),
        visibleMs: medians(series.map(s=>s.visibleMs)), usableMs: medians(series.map(s=>s.usableMs)) };
    });
  };
  const switching = summarize(comparison.switching, ["control","coalesce"], 50);
  const pooled = Object.fromEntries(["control", "coalesce"].map(arm => {
    const series = comparison.switching.filter(row=>row.arm === arm && row.pair > 0).flatMap(row=>row.series);
    return [arm, { switches: series.length, visibleMs:medians(series.map(s=>s.visibleMs)),
      usableMs:medians(series.map(s=>s.usableMs)), unexpected:sum(series.map(s=>s.incorrect)) }];
  }));
  return { count, electron, display, cycles, duration, listenerWarnings:data.listenerWarnings ?? 0,
    switching, pooled,
    minimized: data.switchesOnly ? null : summarize(comparison.minimized, ["control","throttle","trim"], 4) };
}
const result = {
  head: execFileSync("git", ["rev-parse","HEAD"], {cwd:root,encoding:"utf8"}).trim(),
  dirty: Boolean(execFileSync("git", ["status","--short","--","src","tests"], {cwd:root,encoding:"utf8"}).trim()),
  inputs: {}, resources:{}, physical:{},
};
for (const [key, file] of args) {
  if (key==="out") continue;
  if (!/^[a-z0-9-]+$/.test(key)) throw Error("Use a short identifier for each report");
  result.inputs[key] = sha(file);
  const data = read(key);
  if (key==="matched" || key.startsWith("matched-")) {
    result[key] = summarizePolicies(data);
  } else if (key==="activity") {
    if (data.some(row=>!row.ok)) throw Error("Incomplete activity series");
    result.activity = data.map(({kind,pair,tabs,switches,sends,firstMatchingFrameMs,pixels, switchingCpuMs,idle2500ms})=>({
      kind,pair,tabs,switches,sends,firstMatchingFrameMs,pixels,switchingCpuMs,idle2500ms,
    }));
  } else if (key.startsWith("aborted-")) {
    if (data.complete || !data.samples?.length) throw Error("Expected an interrupted resource fixture");
    const last = data.samples.at(-1);
    result[key] = { complete:false, simulatedAging:!!data.simulatedAging, count:data.count,
      keepLoadedChoices:data.actions.filter(a=>a.keep).length, lastPhase:last.phase, samples:data.samples.length,
      freeCommitMiB:last.totals.freeCommitMiB, revisits:data.revisits?.length ?? 0,
      verifiedColdReturns:data.revisits?.filter(v=>v.cold).length ?? 0, lifecycle:last.lifecycle };
  } else if (key.startsWith("predict-")) {
    const { electron, switches, series, lifecycle, preparation } = data;
    if (series.length !== switches || !switches || typeof preparation !== "boolean") throw Error("Incomplete prediction series");
    result[key] = { electron, lifecycle, preparation, patterns:["stay","leave","cross"].map(pattern=>{
      const trials = series.filter(s=>s.hover.pattern===pattern);
      if (!trials.length || trials.some(s=>s.mode!=="unloaded")) throw Error("Missing pattern");
      return { pattern, samples:trials.length, prepared:trials.filter(s=>s.hover.prepared).length,
        unexpected:sum(trials.map(s=>s.incorrect)), visibleMs:medians(trials.map(s=>s.visibleMs)),
        usableMs:medians(trials.map(s=>s.usableMs)), dwellCpuMs:medians(trials.map(s=>s.hover.cpuMs)),
        ...Object.fromEntries(["connections","requests","addedDocuments"].map(k=>[k,sum(trials.map(s=>s.hover[k]))])) };
    }) };
  } else if (key.startsWith("returns")) {
    const { electron, switches, series, lifecycle } = data;
    result[key] = { electron, lifecycle, timings: ["resident","sleeping","unloaded"].map(mode=>{
      const trials = series.filter(s=>s.mode===mode);
      if (trials.length !== switches || !switches || trials.some(s=>!Number.isFinite(s.usableMs) ||
        !Number.isFinite(s.visibleMs) || s.visibleMs > s.usableMs)) throw Error("Incomplete return series");
      return { mode, samples: trials.length, unexpected: sum(trials.map(s=>s.incorrect)),
        visibleMs:medians(trials.map(s=>s.visibleMs)), usableMs:medians(trials.map(s=>s.usableMs)) };
    }) };
  } else if (key.startsWith("glass-")) {
    const {config,hz,electron,onBattery,comparison,samples,warmup} = data;
    const glassMetrics = ({ adapter, withTrace, sceneEpochMs, motion, windowHidden }) => ({
      adapter, sceneEpochMs, sceneStartMs:withTrace.sceneStartMs, cardCopies:withTrace.cardCopies,
      wallpaperUploads:motion.wallpaperUploads, durationMs:motion.durationMs, distinctFrames:motion.distinctFrames,
      fps:motion.fps, p95Ms:motion.p95Ms, p99Ms:motion.p99Ms, peakMs:motion.peakMs,
      missedPct:motion.missedPct, inputP95Ms:motion.inputP95Ms, windowHidden,
    });
    result[key] = {config,hz,electron,onBattery,comparison,
      ...(warmup ? {warmup:glassMetrics(warmup)} : {}),
      ...(samples ? {pairs:Object.fromEntries(Object.entries(samples).map(([theme, pairs])=>[theme,
        pairs.map(({baseline,candidate})=>({ baseline:glassMetrics(baseline),candidate:glassMetrics(candidate) }))]))} : {})};
  } else if (key.startsWith("physical-")) {
    const {mode,evicted,electron,chromium,scale,rows} = data;
    result.physical[key]={mode,evicted,electron,chromium,scale,rows:rows.map(r=>({
      tabs:r.tabs, switches:r.samples.length, unexpected:r.unexpectedPixelSamples, pixels:sum(r.samples.map(s=>s.samples)),
      failed:r.samples.filter(s=>s.controlsMs<0 || s.visibleMs<0 || s.usableMs<0).length,
      summary:r.summary, guestTabs:r.guestTabs, processes:r.processes, idleCpuPercent:r.idleCpuPercent,
    }))};
  } else result.resources[key] = workload(data, key==="residency-partial");
}
if (!args.get("out")) throw Error("Specify out=summary.json");
fs.writeFileSync(args.get("out"), JSON.stringify(result, (key,value)=>
  typeof value==="number" && !Number.isInteger(value) ? Number(value.toFixed(3)) : value, 2)+"\n",{flag:"wx"});
