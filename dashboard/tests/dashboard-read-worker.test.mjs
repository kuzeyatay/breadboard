import test from "node:test";
import assert from "node:assert/strict";
import { dashboardReadWorker } from "../src/lib/dashboard-read-worker.ts";

test("reader failures, expired deadlines and cancelled queue entries leave the next request usable", async () => {
  const read = dashboardReadWorker("tests/fixtures/dashboard-read-worker.mjs", "Reader", 1500);
  const echo = () => read({ value: "ok" });
  for (const mode of ["exit", "disconnect"]) {
    await assert.rejects(read({ mode }), { status: 503 });
    assert.equal(await echo(), "ok");
  }
  const active = read({ mode: "wait" });
  const queued = Array.from({ length: 16 }, () => new AbortController());
  const requests = queued.map(controller => read({ value: "stale" }, controller.signal));
  await assert.rejects(echo(), { status: 503 });
  for (const controller of queued) controller.abort();
  await Promise.all(requests.map(request => assert.rejects(request, { name: "AbortError" })));
  await assert.rejects(active, /timed out/);
  assert.equal(await echo(), "ok");
});
