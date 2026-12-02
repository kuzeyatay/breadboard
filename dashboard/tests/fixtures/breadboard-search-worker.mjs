import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { searchBreadboardInWorker } from "../../src/lib/breadboard-search-client.ts";

const [database, owner, other] = process.argv.slice(2);
const search = (id, signal = new AbortController().signal) =>
  searchBreadboardInWorker({ database, userId: Number(id), query: "Fourier" }, signal);

const warm = await search(owner);
assert.deepEqual(warm.unavailable, []);
assert.ok(warm.results.some(hit => hit.id.startsWith("note:math/")));
assert.ok(!warm.results.some(hit => hit.id.startsWith("note:secret/")));

// The other user's garden hasn't been indexed. Keep its first index write
// waiting in native SQLite while the dashboard processes a timer and aborts.
const writer = new Database(database);
writer.exec("BEGIN IMMEDIATE");
const active = new AbortController();
const queued = new AbortController();
try {
  const blocked = search(other, active.signal);
  const stale = search(owner, queued.signal);
  assert.equal(await Promise.race([blocked.then(() => "finished"), delay(200, "heartbeat")]), "heartbeat");
  queued.abort();
  await assert.rejects(stale, { name: "AbortError" });
  active.abort();
  await assert.rejects(blocked, { name: "AbortError" });
} finally {
  writer.exec("ROLLBACK");
  writer.close();
}

const recovered = await search(other);
assert.deepEqual(recovered.unavailable, []);
assert.ok(recovered.results.some(hit => hit.id.startsWith("note:secret/")));
assert.ok(!recovered.results.some(hit => hit.id.startsWith("note:math/")));
