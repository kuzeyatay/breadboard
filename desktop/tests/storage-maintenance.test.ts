import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { startStorageMaintenance, type StorageCoordinatorOptions } from "../src/main/storage-maintenance";

const session = { cookies: { async get() { return []; } } } as unknown as StorageCoordinatorOptions["session"];
const dashboardUrl = () => "http://127.0.0.1:3100";

test("idle maintenance retries after the Windows idle clock becomes available again", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  let unavailable = true;
  let calls = 0;
  const stop = startStorageMaintenance({
    dashboardUrl, session,
    idleSeconds() {
      if (unavailable) throw new Error("idle clock unavailable");
      return 240;
    },
    async fetch() { calls++; return Response.json({ housekeepingAllowed: false }); },
  });
  try {
    t.mock.timers.tick(15_000);
    await setImmediate();
    assert.equal(calls, 0);
    unavailable = false;
    t.mock.timers.tick(1000);
    await setImmediate();
    assert.equal(calls, 1);
  } finally { stop(); }
});

test("a completed HTTP request cannot start compaction after the coordinator stops", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  let finish!: () => void;
  let compacted = false;
  const response = Response.json({ housekeepingAllowed: true });
  const original = response.json.bind(response);
  response.json = async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return original();
  };
  const stop = startStorageMaintenance({
    dashboardUrl, session, idleSeconds: () => 240,
    fetch: async () => response,
    afterMaintenance() { compacted = true; },
  });
  try {
    t.mock.timers.tick(15_000);
    await setImmediate();
    stop();
    finish();
    await setImmediate();
    assert.equal(compacted, false);
  } finally { stop(); }
});
