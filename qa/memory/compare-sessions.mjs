// Pass chronological session.json files for ONE tab count. Alternate the order
// within each pair (A B, B A, ...). Use --aa for an unchanged-build noise run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sorted = xs => [...xs].sort((a, b) => a - b);
function median(xs) {
  const values = sorted(xs);
  return (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2;
}
const stats = xs => ({
  min: Math.min(...xs), median: median(xs), p95: sorted(xs)[Math.ceil(xs.length * .95) - 1], max: Math.max(...xs),
});
const valid = n => Number.isFinite(n) && n >= 0;
const mib = 2 ** 20;
const cpuTarget = .70, ramTarget = .75;
// Only emit the Windows sampler's labels, even when reading imported captures.
// A service is a subset of its process role. Never add both to a session total.
const serviceNames = new Set([
  "dashboard", "background", "chat-poll", "lexical", "index", "search",
  "quartz-read", "quartz-publish", "chatmock", "hermes", "voicebox",
]);

// The last sample of a process gives a lower bound on its lifetime CPU.
// A worker can start and exit between samples. Its CPU (and the final bit
// of work after each last sample) stays in the job total and its remainder.
// Memory has no lifetime total, so integrate each role on the same grid,
// using zero for an absent role, and keep GPU allocations separate.
function sampledOwners(rows, lifetime, elapsed) {
  const owners = new Map(), services = new Map(), latest = new Map();
  for (const [i, row] of rows.entries()) {
    const weight = ((rows[i + 1] ?? row).sampledAt - (rows[i - 1] ?? row).sampledAt) / (2 * elapsed);
    for (const p of row.processes) {
      assert(/^[a-z][a-z-]+$/.test(p.role ?? "") && valid(p.cpuSeconds) && valid(p.pageFaults),
        "Missing process attribution");
      const key = p.pid + ":" + p.started;
      const prior = latest.get(key);
      if (prior) {
        assert.equal(prior.process.role, p.role, "Process role changed");
        assert(p.cpuSeconds >= prior.process.cpuSeconds, "Process counter reset");
      }
      const ramMiB = weight * p.privateWorkingSetBytes / mib;
      const service = serviceNames.has(p.service) ? p.service : prior?.service;
      latest.set(key, { process: p, service, ramMiB: (prior?.ramMiB ?? 0) + ramMiB });
      if (!owners.has(p.role)) {
        owners.set(p.role, { role: p.role, observedProcesses: 0, sampledCpuSeconds: 0, ramMiB: 0, sampledPageFaults: 0 });
      }
      owners.get(p.role).ramMiB += ramMiB;
    }
  }
  let sampled = 0;
  for (const { process: p, service, ramMiB } of latest.values()) {
    const owner = owners.get(p.role);
    owner.observedProcesses++;
    owner.sampledCpuSeconds += p.cpuSeconds;
    owner.sampledPageFaults += p.pageFaults;
    if (service) {
      const key = p.role + ":" + service;
      const group = services.get(key) ?? { role: p.role, service, observedProcesses: 0, sampledCpuSeconds: 0, ramMiB: 0 };
      group.observedProcesses++;
      group.sampledCpuSeconds += p.cpuSeconds;
      group.ramMiB += ramMiB;
      services.set(key, group);
    }
    sampled += p.cpuSeconds;
  }
  assert(latest.size <= lifetime.launched && sampled <= lifetime.cpuSeconds + .05, "Process totals exceed the job");
  return {
    bySampledCpu: [...owners.values()].sort((a, b) => b.sampledCpuSeconds - a.sampledCpuSeconds),
    byRam: [...owners.values()].sort((a, b) => b.ramMiB - a.ramMiB).map(o => o.role),
    services: [...services.values()].sort((a, b) => b.sampledCpuSeconds - a.sampledCpuSeconds),
    unobservedProcesses: lifetime.launched - latest.size,
    unattributedCpuSeconds: Math.max(0, lifetime.cpuSeconds - sampled),
  };
}

export function summarizeSession(run, source = "packaged") {
  assert(source === "packaged" || source === "repo");
  assert.equal(run.workload, source + "-ui-v1");
  assert.equal(run.machine?.switches?.dev, source === "repo", "Desktop mode mismatch");
  assert.equal(run.machine.switches.managed, true, "Unmanaged session");
  assert.equal(run.complete, true, "Incomplete session");
  assert([8, 26].includes(run.tabs));
  assert.match(run.build, /^[a-f0-9]{64}$/);
  assert(run.machine && run.profile && run.runId);
  assert.equal(run.profile.messages, 10_000);
  assert.equal(run.profile.chats, 100);
  assert.equal(run.profile.gardens, run.tabs === 8 ? 2 : 9);
  assert.equal(run.profile.notes, 20 * run.profile.gardens);
  assert.equal(run.actions.switches, 50);
  assert.equal(run.actions.searches, 3);
  for (const type of ["garden", "chat", "note"]) assert(valid(run.searchMs?.[type]), "Missing " + type + " search");
  assert.equal(run.switchMs?.length, 50);
  assert(run.switchMs.every(valid));
  assert(valid(run.firstUseMs) && run.firstUseMs >= run.readyAt - run.startedAt);
  for (const action of ["terminal", "back", "split", "note", "pdf", "draft", "minimize", "restore"]) {
    assert.equal(run.actions[action], true, "Missing " + action);
  }
  assert.equal(run.revisits.length, run.tabs);
  const roles = run.tabs === 8 ? [2, 1, 1, 1, 1, 2] : [9, 4, 2, 1, 1, 9];
  for (const [i, role] of ["garden", "pdf", "terminal", "plan", "settings", "site"].entries()) {
    assert.equal(run.revisits.filter(r => r.role === role).length, roles[i], role);
  }
  assert.equal(new Set(run.revisits.map(r => r.id)).size, run.tabs);
  assert.equal(run.focusChecks?.length, run.tabs, "Missing focus checks");
  for (const { id } of run.revisits) {
    const check = run.focusChecks.find(entry => entry.id === id);
    assert(check?.captured === false, "A tab lacks normal background eligibility");
  }
  assert(run.revisits.some(r => r.role === "pdf" && r.id === run.pdfReturn.id), "Unknown PDF");
  assert(valid(run.pdfReturn.idleMs) && run.pdfReturn.idleMs >= 15 * 60_000, "Short PDF idle");
  assert(valid(run.pdfReturn.offsetDrift) && run.pdfReturn.offsetDrift <= 1, "PDF lost its scroll position");
  for (const r of [...run.revisits, run.pdfReturn]) {
    assert(valid(r.presentationMs) && valid(r.readyMs) && valid(r.actionMs) && r.actionMs >= r.readyMs &&
      typeof r.reloaded === "boolean");
    if (r.role === "garden") {
      assert(typeof r.input?.prefilled === "boolean");
      for (const name of ["locateMs", "inputMs", "clickMs", "characterMs"]) assert(valid(r.input[name]), name);
    }
  }
  const drafts = run.revisits.filter(r => r.role === "garden" && r.input.prefilled);
  assert.equal(drafts.length, 1, "Expected one prefilled draft");
  assert(valid(drafts[0].idleMs) && drafts[0].idleMs >= 30 * 60_000, "Short draft idle");
  assert(run.startedAt > 0 && run.readyAt > run.startedAt);
  assert(run.finishedAt - run.readyAt >= 45 * 60_000, "Short session");
  assert(run.stoppedAt >= run.finishedAt);
  const lifetime = run.lifetime;
  assert.equal(lifetime.live, 0);
  assert(lifetime.launched > 0 && valid(lifetime.cpuSeconds) && lifetime.cpuSeconds > 0);
  const rows = run.samples;
  assert(rows.length >= 2 && Math.abs(rows[0].sampledAt - run.readyAt) <= 5_000 &&
    Math.abs(rows.at(-1).sampledAt - run.finishedAt) <= 5_000, "Missing start/end samples");
  const memory = [], commit = [], handles = [], time = [], dedicated = [], shared = [];
  const phases = {};
  let previous, main;
  for (const row of rows) {
    assert(valid(row.sampledAt));
    assert(row.processes.length && new Set(row.processes.map(p => p.pid)).size === row.processes.length);
    const owner = row.processes.find(p => p.pid === run.mainPid);
    main ??= owner?.started;
    assert(main && owner?.started === main, "Main process identity missing or changed");
    const sum = name => row.processes.reduce((total, p) => {
      assert(p.pid > 0 && p.started && valid(p[name]), "Missing " + name);
      return total + p[name];
    }, 0);
    memory.push(sum("privateWorkingSetBytes") / mib);
    assert(memory.at(-1) > 0);
    commit.push(sum("privateBytes") / mib);
    handles.push(sum("handles"));
    if (row.processes.every(p => valid(p.gpuDedicatedBytes) && valid(p.gpuSharedBytes))) {
      dedicated.push(sum("gpuDedicatedBytes") / mib);
      shared.push(sum("gpuSharedBytes") / mib);
    }
    assert(valid(row.session.cpuSeconds) && row.session.cpuSeconds <= lifetime.cpuSeconds + .05);
    if (previous) {
      const dt = row.sampledAt - previous.sampledAt;
      assert(dt > 0 && dt <= 5_000, "Gap in samples");
      assert(row.session.cpuSeconds >= previous.session.cpuSeconds - .05, "CPU accounting reset");
      time.push(dt);
      const interval = phases[previous.phase] ??= { durationMs: 0, cpuSeconds: 0, ramMiB: 0 };
      interval.durationMs += dt;
      interval.cpuSeconds += row.session.cpuSeconds - previous.session.cpuSeconds;
      interval.ramMiB += dt * (memory.at(-2) + memory.at(-1)) / 2;
    }
    previous = row;
  }
  const elapsed = rows.at(-1).sampledAt - rows[0].sampledAt;
  for (const phase of ["opening", "terminal", "browse", "note", "composer", "reading", "minimized"]) {
    assert(Object.hasOwn(phases, phase), "Missing phase " + phase);
  }
  for (const phase of Object.values(phases)) phase.ramMiB /= phase.durationMs;
  assert(elapsed / time.length <= 2_100, "RAM sampling too sparse");
  const ram = time.reduce((sum, dt, i) => sum + dt * (memory[i] + memory[i+1]) / 2, 0) / elapsed;
  return { cpuSeconds: lifetime.cpuSeconds, ramMiB: ram, ramP95MiB: stats(memory).p95,
    peakMiB: Math.max(...memory), afterReturnsMiB: memory.at(-1), peakPrivateBytesMiB: Math.max(...commit),
    owners: sampledOwners(rows, lifetime, elapsed),
    peakHandles: Math.max(...handles), startupMs: run.readyAt - run.startedAt,
    jobFaultsIncludingDriver: lifetime.jobFaults,
    durationMs: run.stoppedAt - run.startedAt, launched: lifetime.launched,
    firstUseMs: run.firstUseMs, searchMs: run.searchMs, switchMs: stats(run.switchMs), phases,
    startupCpuSeconds: rows[0].session.cpuSeconds, shutdownCpuSeconds: lifetime.cpuSeconds - rows.at(-1).session.cpuSeconds,
    gpuSamples: dedicated.length, gpuDedicatedMiB: dedicated.length ? stats(dedicated) : null,
    gpuSharedMiB: shared.length ? stats(shared) : null };
}

export function compareSessions(runs, aa = false, source = "packaged") {
  assert(runs.length % 2 === 0 && runs.length >= (aa ? 2 : 10), "Need matched pairs");
  assert.equal(new Set(runs.map(r => r.runId)).size, runs.length, "Duplicate run");
  const [a, b] = runs;
  assert.equal(a.build === b.build, aa, "Use --aa only for an unchanged build");
  const pairs = [], baseline = [], candidate = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (i) assert(run.startedAt > runs[i-1].stoppedAt, "Overlapping or unordered runs");
    for (const key of ["machine", "profile", "tabs", "actions"]) assert.deepEqual(run[key], a[key], key);
    const isBaseline = i % 4 === 0 || i % 4 === 3;
    assert.equal(run.build, (isBaseline ? a : b).build, "Alternate pair order");
    (isBaseline ? baseline : candidate).push({ run, result: summarizeSession(run, source) });
  }
  for (const [index, {result: control}] of baseline.entries()) {
    const trial = candidate[index].result;
    pairs.push({
      control, trial, cpu: trial.cpuSeconds / control.cpuSeconds, ram: trial.ramMiB / control.ramMiB,
      cpuSecondsStillNeeded: Math.max(0, trial.cpuSeconds - cpuTarget * control.cpuSeconds),
      ramMiBStillNeeded: Math.max(0, trial.ramMiB - ramTarget * control.ramMiB),
    });
  }
  const cpu = stats(pairs.map(p => p.cpu)), ram = stats(pairs.map(p => p.ram));
  function timings(rows) {
    const measurements = { count: rows.length, reloads: rows.filter(v => v.reloaded).length,
      presentationMs: stats(rows.map(v => v.presentationMs)), readyMs: stats(rows.map(v => v.readyMs)),
      actionMs: stats(rows.map(v => v.actionMs)) };
    if (rows.every(v => valid(v.idleMs))) measurements.idleMs = stats(rows.map(v => v.idleMs));
    if (rows.every(v => v.input)) {
      measurements.clickMs = stats(rows.map(v => v.input.clickMs));
      measurements.characterMs = stats(rows.map(v => v.input.characterMs));
    }
    return measurements;
  }
  function latency(group) {
    const visits = group.flatMap(({run}) => run.revisits);
    return {
      ...Object.fromEntries([...new Set(visits.map(v => v.role))].map(role =>
        [role, timings(visits.filter(v => v.role === role))])),
      draft30: timings(visits.filter(v => v.role === "garden" && v.input.prefilled)),
      pdf15: timings(group.map(({run}) => run.pdfReturn)),
    };
  }
  // Pooling responses can obscure a slower return on every matched run.
  // Compare the same role and statistic within each pair as well. This is a
  // reason to investigate, never proof of equivalence or a substitute for A/A.
  const returnReview = [];
  const pairedReturns = baseline.map((control, index) => ({
    before: latency([control]), after: latency([candidate[index]]),
  }));
  for (const [role, values] of Object.entries(pairedReturns[0].before)) {
    function check(metric, value) {
      const differences = pairedReturns.map(({ before, after }) => value(after[role]) - value(before[role]));
      if (differences.every(delta => delta > 0)) {
        returnReview.push({ role, metric, pairedIncreases: stats(differences) });
      }
    }
    check("reloads", v => v.reloads);
    for (const name of ["presentationMs", "readyMs", "actionMs", "clickMs", "characterMs"]) {
      if (!values[name]) continue;
      for (const stat of ["median", "p95"]) check(name + "." + stat, v => v[name][stat]);
    }
  }
  return {
    workload: a.workload, tabs: a.tabs, baselineBuild: a.build, candidateBuild: b.build, aa,
    pairs, cpu, ram, returns: { baseline: latency(baseline), candidate: latency(candidate) },
    returnReview,
    resourceMediansMet: !aa && cpu.median <= cpuTarget && ram.median <= ramTarget,
    crossesThreshold: (cpu.min <= cpuTarget && cpu.max > cpuTarget) || (ram.min <= ramTarget && ram.max > ramTarget),
    scope: (source === "repo" ? "Isolated repository desktop. " : "Packaged desktop. ") +
      "UI workload only. Check return timing against A/A noise, visuals, agent and service workloads separately.",
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = process.argv.slice(2);
  const source = files[0] === "--repo" ? "repo" : "packaged";
  if (source === "repo") files.shift();
  const aa = files[0] === "--aa";
  if (aa) files.shift();
  const report = compareSessions(files.map(file => JSON.parse(readFileSync(file, "utf8"))), aa, source);
  console.log(JSON.stringify(report, null, 2));
  if (!aa && (!report.resourceMediansMet || report.crossesThreshold || report.returnReview.length)) process.exitCode = 1;
}
