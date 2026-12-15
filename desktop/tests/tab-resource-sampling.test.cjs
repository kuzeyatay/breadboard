const test = require("node:test");
const assert = require("node:assert/strict");
const { pageRoles, cpuDelta, totals, separateSampler, byRole } = require("./helpers/tab-resource-sampling.cjs");

const row = (pid, cpuSeconds, started = "a") => ({ pid, started, cpuSeconds,
  privateBytes: pid * 1024, privateWorkingSetBytes: pid * 128, handles: 7 });

test("one process is counted once across roles and the observer is accounted separately", () => {
  const processes = [row(3, 0), row(2, 0), row(3, 0), row(4, 0)];
  const sample = separateSampler({ processes, commitLimitMb: 32768, commitTotalMb: 20000 }, 4);
  assert.equal(sample.sampler.pid, 4);
  assert.equal(totals(sample).privateBytes, 5120);
  assert.equal(totals(sample).gpuSharedBytes, null);
  const roles = byRole(sample, [{ pid: 3, role: "guest" }, { pid: 3, role: "guest" }]);
  assert.equal(roles.shared.processes, 1);
  assert.equal(roles.other.privateBytes, 2048);
  assert.throws(() => separateSampler(sample, 5));
});

test("dormant tab inspection cannot wake its contents getter", () => {
  const page = { id: 5, getOSProcessId: () => 11, isDestroyed: () => false };
  const roles = pageRoles({ window: { id: 3 }, tabs: [
    { dormantHost: {}, get contents() { throw Error("woken"); } },
    { contents: page, id: 8, generation: 1, view: { virtual: true } },
  ] });
  assert.equal(roles.length, 1);
  assert.equal(roles[0].role, "guest");
});

test("CPU deltas exclude unmatched processes and recycled PIDs", () => {
  const before = { sampledAt: 0, processes: [row(1, 1), row(2, 1), row(3, 1)] };
  const after = { sampledAt: 30000, processes: [row(1, 3), row(2, 4, "b"), row(5, 1)] };
  assert.deepEqual(cpuDelta(before, after), { durationMs: 30000, cpuSecondsPerMinute: 4, matched: 1, entered: 2, exited: 2 });
  assert.equal(cpuDelta(before, before).cpuSecondsPerMinute, null);
});

test("per-role CPU keeps shared and repurposed processes separate", () => {
  const before = { sampledAt: 0, processes: [1,2,3,4,5].map(pid => row(pid, 1)) };
  const after = { sampledAt: 30000, processes: [1,2,3,4,5].map(pid => row(pid, 1 + pid, pid === 5 ? "new" : "a")) };
  const roles = [{pid: 1, role: "pdf"}, {pid: 1, role: "garden"}, {pid: 2, role: "gpu"}];
  const result = cpuDelta(before, after, roles, [...roles, {pid: 3, role: "garden"}]);
  assert.deepEqual(result.roleSeconds, {shared: 1, gpu: 2, changed: 3, other: 4});
  assert.equal(result.cpuSecondsPerMinute, 20);
  assert.equal(result.matched, 4);
});
