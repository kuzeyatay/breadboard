import assert from "node:assert/strict";
import test from "node:test";
import { childEnvironment, compare } from "./chatmock-matched.mjs";

// Synthetic records exercise the driver without starting Python or touching a model.
function sample(threads) {
  const memory = { commitMiB: threads === null ? 700 : 250, workingSetMiB: 240 };
  return {
    threads: threads === null ? null : String(threads),
    effectiveThreads: threads ?? 16,
    importMs: 200.1, loadMs: 50.2, firstMs: 10.1,
    firstHash: "a".repeat(64), batchHash: "b".repeat(64),
    batchMs: threads === null ? [150, 100, 110] : [130, 180, 90],
    concurrentBatchMs: [130, 120, 110], concurrentQueryMs: [12, 14, 11],
    initial: memory, numpy: memory, fastembed: memory,
    first: memory, final: memory, afterConcurrent: memory,
  };
}

test("the parent thread overrides never leak into a child", () => {
  const source = { TEMP: "scratch", OPENBLAS_NUM_THREADS: "1", GOTO_NUM_THREADS: "1",
    OPENBLAS_DEFAULT_NUM_THREADS: "4", OMP_NUM_THREADS: "4" };
  assert.deepEqual(childEnvironment(null, source), { TEMP: "scratch" });
  assert.deepEqual(childEnvironment(2, source), { TEMP: "scratch", OPENBLAS_NUM_THREADS: "2" });
  assert.equal(source.OPENBLAS_NUM_THREADS, "1");
});

test("A/A results stay separate and A/B alternates in matched pairs", () => {
  const calls = [];
  const { rows, summary: { AA, AB } } = compare(2, threads => {
    calls.push(threads);
    return sample(threads);
  });
  assert.deepEqual(calls, Array(5).fill([null, null, null, 2, 2, null]).flat());
  assert.equal(rows.length, 30);
  assert.equal(new Set(rows.map(row => row.pair)).size, 15);
  assert.equal(AA.pairs, 5);
  assert.equal(AB.pairs, 10);
  assert.deepEqual(AA.control, AA.repeat);
  assert.equal(AA.slowerPairs.batchMs, 0);
  assert.equal(AB.slowerPairs.batchMs, 10);
  assert.deepEqual(AB.candidate.batchMs, { n: 30, p50: 130, p95: 180, max: 180 });
  assert.equal(AB.control.startupMs.p50, 260.4);
  assert.equal(AB.candidate.final.commitMiB.p50, 250);
  assert.equal(AB.candidate.afterConcurrent.workingSetMiB.p50, 240);
  assert.equal(AB.candidate.concurrentQueryMs.n, 30);
  assert.equal(AB.control.effectiveThreads, 16);
  assert.equal(AB.candidate.effectiveThreads, 2);
});

test("reject ineffective or drifting settings, changed output and incomplete timing", () => {
  const tamper = overrides => () => compare(2, threads => ({
    ...sample(threads), ...(threads === null ? {} : overrides),
  }));
  assert.throws(tamper({ effectiveThreads: 16 }), /Effective OpenBLAS/);
  assert.throws(tamper({ firstHash: "c".repeat(64) }), /Short query output/);
  assert.throws(tamper({ batchHash: "c".repeat(64) }), /Batch output/);
  assert.throws(tamper({ concurrentQueryMs: [] }), /Incomplete workload/);
  assert.throws(tamper({ batchMs: [12, NaN, 9] }), /Invalid sample/);
  assert.throws(() => compare(2, () => ({ ...sample(null), effectiveThreads: 2 })),
    /Control already/);
  let index = 0;
  assert.throws(() => compare(2, threads => ({ ...sample(threads), effectiveThreads: 16 - index++ })),
    /Effective OpenBLAS/);
});
