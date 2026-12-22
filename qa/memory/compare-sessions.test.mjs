import test from "node:test";
import assert from "node:assert/strict";
import { compareSessions, summarizeSession } from "./compare-sessions.mjs";

function run(i, candidate = [1,2].includes(i % 4)) {
  const startedAt = 1_000 + i * 3_000_000;
  const readyAt = startedAt + 5_000;
  const cpuSeconds = candidate ? 69 : 100;
  const memory = (candidate ? 75 : 100) * 2 ** 20;
  const samples = Array.from({ length: 1_351 }, (_, x) => ({
    sampledAt: readyAt + x * 2_000,
    phase: ["opening", "terminal", "browse", "note", "composer", "reading", "minimized", "returns", "switches"][Math.min(8, Math.floor(x/150))],
    session: { cpuSeconds: x / 1_350 * cpuSeconds },
    processes: [{ pid: 123, started: "1000", role: "shell", pageFaults: x, cpuSeconds: x / 1_350 * cpuSeconds * .5,
      privateWorkingSetBytes: memory, privateBytes: memory * 2, handles: 5 }],
  }));
  return {
    workload: "packaged-ui-v1", tabs: 8, runId: "run-" + i, complete: true,
    machine: { gpu: "board", switches: { dev: false, managed: true } },
    build: (candidate ? "b" : "a").repeat(64), profile: { messages: 10_000, chats: 100, gardens: 2, notes: 40 }, mainPid: 123,
    firstUseMs: 6_000, switchMs: Array.from({ length: 50 }, (_, i) => i + 10),
    searchMs: { garden: 450, chat: 75, note: 50 },
    focusChecks: Array.from({ length: 8 }, (_, id) => ({ id, changed: true, captured: false })),
    actions: { searches: 3, terminal: true, back: true, split: true, note: true, pdf: true, draft: true,
      minimize: true, restore: true, switches: 50 },
    startedAt, readyAt, finishedAt: readyAt + 2_700_000, stoppedAt: readyAt + 2_705_000,
    samples, lifetime: { live: 0, cpuSeconds, jobFaults: 9, launched: 3 },
    pdfReturn: { id: 3, presentationMs: 20, readyMs: 31, actionMs: 104, offsetDrift: 0, idleMs: 900_000, reloaded: false },
    revisits: ["garden", "garden", "terminal", "pdf", "settings", "plan", "site", "site"].map((role, id) =>
      ({ role, id, presentationMs: 20, readyMs: 31, actionMs: 41, reloaded: id === 1,
        idleMs: id === 1 ? 1_800_000 : undefined,
        input: role === "garden" ? { locateMs: 1, inputMs: 2, clickMs: 4, characterMs: 3, prefilled: id === 1 } : undefined })),
  };
}

test("development results need explicit repository mode and the complete session", () => {
  const runs = [run(0), run(1, false)];
  for (const r of runs) {
    r.workload = "repo-ui-v1";
    r.machine.switches.dev = true;
  }
  assert.throws(() => compareSessions(runs, true));
  assert.equal(compareSessions(runs, true, "repo").workload, "repo-ui-v1");
  runs[1].workload = "packaged-ui-v1";
  assert.throws(() => compareSessions(runs, true, "repo"));
  runs[1].workload = "repo-pilot-v1";
  assert.throws(() => compareSessions(runs, true, "repo"));
  runs[1].workload = "repo-ui-v1";
  runs[1].machine.switches.dev = false;
  assert.throws(() => summarizeSession(runs[1], "repo"));
});

test("time-weighted private working set and job lifetime keep overlapping counters separate", () => {
  const r = run(0);
  r.samples[1].sampledAt -= 1_000;
  r.samples[0].processes[0].privateWorkingSetBytes *= 2;
  const result = summarizeSession(r);
  assert.equal(result.ramMiB, 100 + 50 / 2700);
  assert.equal(result.cpuSeconds, 100);
  assert.equal(result.peakMiB, 200);
  assert.equal(result.ramP95MiB, 100);
  assert.equal(result.afterReturnsMiB, 100);
  assert.equal(result.switchMs.p95, 57);
  assert.equal(result.phases.opening.durationMs, 300_000);
  assert.equal(result.phases.opening.ramMiB, 100 + 50 / 300);
  assert.equal(result.gpuDedicatedMiB, null);
  for (const sample of r.samples) {
    Object.assign(sample.processes[0], { gpuDedicatedBytes: 2 ** 20, gpuSharedBytes: 2 ** 21 });
  }
  assert.equal(summarizeSession(r).gpuSharedMiB.max, 2);
  assert.equal(summarizeSession(r).ramMiB, result.ramMiB);
});

test("owner costs include reused process IDs, transient memory and an unassigned CPU remainder", () => {
  const r = run(0);
  r.lifetime.launched = 5;
  for (const [i, sample] of r.samples.entries()) {
    if (i > 675) break;
    sample.processes.push({ ...sample.processes[0], pid: 321, started: i === 675 ? "9000" : "8000",
      role: i === 675 ? "node" : "renderer", cpuSeconds: i === 675 ? 1 : i / 674 * 36,
      pageFaults: i === 675 ? 2 : 301, privateWorkingSetBytes: 240 * 2 ** 20 });
  }
  const result = summarizeSession(r);
  const { bySampledCpu, byRam, unobservedProcesses, unattributedCpuSeconds } = result.owners;
  assert.deepEqual(bySampledCpu.map(row => row.role), ["shell", "renderer", "node"]);
  assert.deepEqual(byRam, ["renderer", "shell", "node"]);
  assert.equal(unobservedProcesses, 2);
  assert.equal(unattributedCpuSeconds, 13);
  assert.equal(result.cpuSeconds, 100);
  assert.equal(bySampledCpu[1].sampledPageFaults, 301);
  assert(Math.abs(bySampledCpu.reduce((sum, role) => sum + role.ramMiB, 0) - result.ramMiB) < 1e-8);
  r.samples[20].processes[0].cpuSeconds = 0;
  assert.throws(() => summarizeSession(r), /counter reset/);
});

test("worker attribution groups by lifetime without exporting arguments or adding to totals", () => {
  const r = run(0);
  for (const [i, sample] of r.samples.entries()) {
    sample.processes[0].service = "unknown private command";
    sample.processes.push({ ...sample.processes[0], pid: 321, role: "node",
      started: i < 675 ? "4000" : "5000", cpuSeconds: i < 675 ? 2 : 1,
      service: i === 0 ? "background" : i === 675 ? "chat-poll" : null });
  }
  const { owners, ramMiB, cpuSeconds } = summarizeSession(r);
  assert.deepEqual(owners.services.map(s => [s.service, s.sampledCpuSeconds, s.observedProcesses]),
    [["background", 2, 1], ["chat-poll", 1, 1]]);
  assert(Math.abs(owners.services.reduce((sum, s) => sum + s.ramMiB, 0) - 100) < 1e-8);
  assert.equal(owners.unattributedCpuSeconds, 47);
  assert.equal(cpuSeconds, 100);
  assert.equal(ramMiB, 200);
  assert(!JSON.stringify(owners).includes("private command"));
});

test("reversed pairs and reloads stay included and an ambiguous gain is reported", () => {
  const runs = Array.from({ length: 10 }, (_, i) => run(i));
  const result = compareSessions(runs);
  assert.equal(result.resourceMediansMet, true);
  assert.equal(result.cpu.median, .69);
  assert.equal(result.ram.median, .75);
  assert.equal(result.returns.candidate.garden.reloads, 5);
  assert.equal(result.returns.candidate.draft30.count, 5);
  assert.equal(result.returns.candidate.draft30.characterMs.p95, 3);
  assert.equal(result.returns.baseline.pdf15.actionMs.median, 104);
  assert.equal(result.crossesThreshold, false);
  assert.deepEqual(result.returnReview, []);
  assert.equal(result.pairs[1].cpuSecondsStillNeeded, 0);
  assert.equal(result.pairs[1].ramMiBStillNeeded, 0);
  runs[1].lifetime.cpuSeconds = 80;
  assert.equal(compareSessions(runs).crossesThreshold, true);
  assert.equal(compareSessions(runs).pairs[0].cpuSecondsStillNeeded, 10);
  assert.equal(compareSessions([run(0), run(1, false)], true).resourceMediansMet, false);
});

test("a repeatable return penalty is visible even with lower resource medians", () => {
  const runs = Array.from({ length: 10 }, (_, i) => run(i));
  for (const trial of runs.filter(r => r.build.startsWith("b"))) {
    trial.revisits[1].input.characterMs += 5;
    trial.revisits[2].reloaded = true;
    trial.pdfReturn.actionMs += 40;
    trial.samples.forEach(s => s.processes[0].privateWorkingSetBytes += 2 ** 20);
  }
  // One slower site response in a single run stays in the distributions.
  runs[1].revisits[7].actionMs += 500;
  const result = compareSessions(runs);
  assert.equal(result.pairs[1].ramMiBStillNeeded, 1);
  assert(result.returnReview.some(r => r.role === "draft30" && r.metric === "characterMs.p95" && r.pairedIncreases.min === 5));
  assert(result.returnReview.some(r => r.role === "pdf15" && r.metric === "actionMs.median" && r.pairedIncreases.max === 40));
  assert(result.returnReview.some(r => r.role === "terminal" && r.metric === "reloads"));
  assert(!result.returnReview.some(r => r.role === "site"));
  assert.equal(result.returns.candidate.site.actionMs.p95, 541);
});

test("missing actions, process identity gaps, repeated builds or mixed profiles cannot pass", () => {
  const runs = Array.from({ length: 10 }, (_, i) => run(i));
  assert.throws(() => compareSessions(runs.slice(0, 8)), /matched/);
  assert.throws(() => compareSessions([run(0), run(1), run(2, false), ...runs.slice(3)]), /order/);
  assert.throws(() => compareSessions([...runs.slice(0, 9), runs[0]]), /Duplicate/);
  for (const change of [
    r => { r.workload = "packaged-views-v1"; },
    r => { r.focusChecks[3].captured = true; }, r => { r.focusChecks[0].id = 1; },
    r => { r.actions.switches--; }, r => { r.machine.gpu = "other"; }, r => { r.lifetime.live++; },
    r => { r.samples[300].processes[0].started = "2000"; }, r => { r.samples.splice(90, 2); },
    r => { r.samples[800].processes[0].privateWorkingSetBytes = null; }, r => { r.complete = false; },
    r => { r.switchMs.pop(); }, r => { r.finishedAt--; }, r => { r.samples.forEach(s => s.phase = "reading"); },
    r => { r.revisits[1].idleMs--; }, r => { r.revisits[1].input.prefilled = false; },
    r => { r.revisits[0].input.characterMs = null; }, r => { r.pdfReturn.offsetDrift = 2; },
    r => { r.pdfReturn.idleMs--; }, r => { r.pdfReturn.id = 1; },
    r => { r.searchMs.note = -1; }, r => { r.actions.searches = 2; },
    r => { r.samples[8].processes[0].role = "node"; },
    r => { delete r.samples[50].processes[0].pageFaults; },
  ]) {
    const edited = run(1);
    change(edited);
    assert.throws(() => compareSessions([runs[0], edited, ...runs.slice(2)]));
  }
});
