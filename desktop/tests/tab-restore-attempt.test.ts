import assert from "node:assert/strict";
import { test } from "node:test";
import { RestoreAttempt } from "../src/main/tab-lifecycle.ts";

test("the first pending-to-ready transition interrupts a long backoff", async () => {
  const attempt = new RestoreAttempt();
  const probes = attempt.probes([0, 60_000]);
  assert.equal((await probes.next()).value, "scheduled");
  const waiting = probes.next();
  attempt.pageReady();
  assert.equal((await waiting).value, "progress");
  attempt.abort();
  assert((await probes.next()).done);
});

test("a completion during a renderer probe survives until the next retry", async () => {
  const attempt = new RestoreAttempt();
  const probes = attempt.probes([0, 60_000]);
  await probes.next();
  attempt.pageReady();
  assert.equal((await probes.next()).value, "progress");
  attempt.abort();
  assert((await probes.next()).done);
});

test("one early probe cannot consume the remaining recovery opportunities", async () => {
  const attempt = new RestoreAttempt();
  const observed = [];
  for await (const reason of attempt.probes([0, 40, 5])) {
    observed.push(reason);
    attempt.pageReady();
  }
  assert.deepEqual(observed, ["scheduled", "progress", "scheduled", "scheduled"]);
});

test("an interrupted switch removes its pending timer even without a completion signal", async () => {
  const attempt = new RestoreAttempt();
  const probes = attempt.probes([0, 60_000]);
  await probes.next();
  const waiting = probes.next();
  attempt.abort();
  attempt.pageReady();
  assert((await waiting).done);
});

test("a page without a readiness signal follows the normal retry sequence", async () => {
  const attempt = new RestoreAttempt();
  const observed = [];
  for await (const reason of attempt.probes([0, 1, 2, 3])) observed.push(reason);
  assert.deepEqual(observed, Array(4).fill("scheduled"));
});
