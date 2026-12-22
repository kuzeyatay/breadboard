import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { ChildProcess } from "node:child_process";
import { dashboardReadWorker } from "../src/lib/dashboard-read-worker.ts";

test("the lean desktop server launches readers from its configured dashboard checkout", async (t) => {
  const checkout = path.resolve(import.meta.dirname, "..");
  t.mock.method(process, "cwd", () => path.join(checkout, ".next-desktop", "standalone"));
  const originalRoot = process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR;
  t.after(() => {
    if (originalRoot === undefined) delete process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR;
    else process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = originalRoot;
  });
  process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR = checkout;
  const read = dashboardReadWorker("tests/fixtures/dashboard-read-worker.mjs", "Reader");
  assert.equal(await read({ value: "from checkout" }), "from checkout");
});

test("reader failures, expired deadlines and cancelled queue entries leave the next request usable", async () => {
  const read = dashboardReadWorker("tests/fixtures/dashboard-read-worker.mjs", "Reader", 1500);
  const echo = () => read({ value: "ok" });
  for (const mode of ["exit", "disconnect", "invalid", "empty"]) {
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

for (const mode of ["throws", "returns false"]) {
  test(`a worker whose termination ${mode} disconnects and yields to the next reader`, async t => {
    const read = dashboardReadWorker("tests/fixtures/dashboard-read-worker.mjs", "Reader", 3000);
    const denied = t.mock.method(ChildProcess.prototype, "kill", function () {
      // Only the isolated fixture is affected. It exits when the parent closes IPC.
      assert.equal(path.basename(this.spawnargs.at(-1)), "dashboard-read-worker.mjs");
      if (mode === "throws") throw Object.assign(new Error("synthetic stop failure"), { code: "EPERM" });
      return false;
    }, { times: 1 });
    t.after(() => {
      const fixture = denied.mock.calls[0]?.this;
      if (fixture?.connected) fixture.disconnect();
    });
    await assert.rejects(read({ mode: "invalid" }), { status: 503 });
    assert.equal(denied.mock.callCount(), 1);
    assert.equal(denied.mock.calls[0].this.connected, false);
    assert.equal(await read({ value: "next" }), "next");
  });
}
