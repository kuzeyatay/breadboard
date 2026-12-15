import test from "node:test";
import assert from "node:assert/strict";
import { catalogResponses } from "../src/lib/hermes/catalog-response-cache.ts";
import { invalidateCommandResponseCache, loadCachedCommandResponse, peekCachedCommandResponse } from "../src/lib/hermes/command-client-cache.ts";
import { invalidateSkillsCatalogCache, loadCachedSkillsCatalog, peekCachedSkillsCatalog } from "../src/lib/hermes/skills-catalog-client-cache.ts";
import { invalidateAgencyAgentsClientCache, loadAgencyAgentsClientCatalog, peekCachedAgencyAgentsClientCatalog } from "../src/lib/hermes/agency-agents-client.ts";

function clock(t) {
  let now = 100, serial = 0, calls = 0;
  const timers = new Map();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    assert(delay > 0 && delay <= 2_147_483_647);
    timers.set(++serial, { at: now + delay, callback });
    assert.equal(timers.size, 1, "one cleanup per renderer");
    return serial;
  });
  t.mock.method(globalThis, "clearTimeout", id => timers.delete(id));
  return {
    at(time) {
      now = time;
      for (const [id, timer] of timers) if (timer.at <= now) {
        timers.delete(id);
        calls++;
        timer.callback();
      }
    },
    next: () => timers.values().next().value?.at,
    calls: () => calls,
  };
}

test("idle catalog snapshots expire together without another read or a stale timer deleting a replacement", t => {
  const time = clock(t);
  const a = catalogResponses(2);
  const b = catalogResponses(1);
  t.after(() => { a.clear(); b.clear(); });
  a.set("first", 1, 2001);
  b.set("roster", 2, 2201);
  a.set("last", 3, 2443);
  assert.equal(time.next(), 3000);
  time.at(2000);
  assert.equal(a.get("first").value, 1);
  a.set("last", 4, 5000);
  time.at(3000);
  assert.equal(time.calls(), 1);
  assert.deepEqual([...a.keys()], ["last"]);
  assert.deepEqual([...b.keys()], []);
  assert.equal(a.get("last").value, 4);
  assert.equal(time.next(), 5000);
  b.set("short", 5, 3350);
  assert.equal(time.next(), 4000);
  b.clear();
  assert.equal(time.next(), 5000);
  time.at(7000);
  assert.deepEqual([...a.keys()], []);
  assert.equal(time.next(), undefined);
});

test("insertion bounds, replacement, invalidation and long deadlines keep the timer bounded", t => {
  const time = clock(t);
  const entries = catalogResponses(2);
  t.after(() => entries.clear());
  entries.set("a", 1, 5000);
  entries.set("b", 2, 1000);
  entries.set("a", 3, 3000);
  entries.set("c", 4, 4000);
  assert.deepEqual([...entries.keys()], ["a", "c"]);
  assert.equal(time.next(), 3000);
  entries.delete("a");
  assert.equal(time.next(), 4000);
  entries.delete("c");
  assert.equal(time.next(), undefined);
  entries.set("long", 7, 3_000_000_000);
  time.at(2_147_483_747);
  assert.equal(time.next(), 3_000_000_000);
  time.at(3_000_000_000);
  assert.equal(entries.get("long"), undefined);
  entries.set("stale", 8, Date.now());
  assert.deepEqual([...entries.keys()], []);
  assert.equal(time.next(), undefined);
});

test("a full catalog reuses an expired slot even before its cleanup timer fires", t => {
  const time = clock(t);
  const entries = catalogResponses(2);
  t.after(() => entries.clear());
  entries.set("old but fresh", 1, 6000);
  entries.set("new but expired", 2, 1100);
  time.at(1101);
  assert.equal(time.calls(), 0);
  entries.set("third", 3, 7000);
  assert.deepEqual([...entries.keys()], ["old but fresh", "third"]);
  assert.equal(time.next(), 6000);
});

test("the three consumers check freshness before the shared cleanup and make no background requests", async t => {
  const time = clock(t);
  const reset = () => {
    invalidateCommandResponseCache();
    invalidateSkillsCatalogCache();
    invalidateAgencyAgentsClientCache();
  };
  t.after(reset);
  let reads = 0;
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true, json: async () => ({ ok: true, agents: [{ id: ++reads }], divisions: [{}] }),
  }));
  const read = () => Promise.all([loadCachedCommandResponse("command"),
    loadCachedSkillsCatalog("skills"), loadAgencyAgentsClientCatalog()]);
  const first = await read();
  time.at(300099);
  assert.deepEqual(await read(), first);
  assert.equal(reads, 3);
  time.at(300100);
  assert.equal(time.calls(), 0);
  assert.equal(peekCachedCommandResponse("command"), null);
  assert.equal(peekCachedSkillsCatalog("skills"), null);
  assert.equal(peekCachedAgencyAgentsClientCatalog(), null);
  await read();
  assert.equal(reads, 6);
  time.at(301000);
  assert.equal(peekCachedAgencyAgentsClientCatalog().agents[0].id, 6);
  time.at(601000);
  assert.equal(time.next(), undefined);
  assert.equal(reads, 6);
  reset();
  assert.equal(time.next(), undefined);
});
