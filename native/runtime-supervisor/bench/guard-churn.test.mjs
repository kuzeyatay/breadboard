import test from "node:test";
import assert from "node:assert/strict";
import { inspectPulses } from "./guard-churn.mjs";

const row = (processCount, mib, accountingComplete = true) =>
  ({ processCount, accountingComplete, jobCommitBytes: mib * 2 ** 20 });
const rest = row(1, 21), active = row(4, 170);
const data = [rest, active, rest, active, rest, active, rest];

test("all three memory spikes and all returns must have complete accounting", () => {
  const valid = [rest, row(2, 60), active, row(3, 110, false), ...data.slice(2)];
  assert.deepEqual(inspectPulses(valid), { restsMiB: [21, 21, 21, 21], risesMiB: [149, 149, 149], incomplete: 1 });
  assert.throws(() => inspectPulses(data.slice(0, -1)), /return to a single process/);
  assert.throws(() => inspectPulses(data.with(3, row(4, 170, false))), /allocation/);
  assert.throws(() => inspectPulses(data.with(3, row(3, 170))), /allocation/);
  assert.throws(() => inspectPulses(data.with(1, row(4, 92))), /descendant/);
});
