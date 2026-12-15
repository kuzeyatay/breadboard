import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { RecallClient } from "../src/lib/recall/client.ts";
import { invalidateRecorderProbes, statusHealth } from "../src/lib/recall/health-probes.ts";
import { searchStoredScreenHistory } from "../src/lib/recall/stored-screen-history.ts";

function defaultSetting(t, name) {
  const prior = process.env[name];
  delete process.env[name];
  t.after(() => {
    if (prior === undefined) delete process.env[name];
    else process.env[name] = prior;
    invalidateRecorderProbes();
  });
}

test("status joins same-owner reads by default, keeps deadlines and releases results and failures", async t => {
  defaultSetting(t, "BREADBOARD_RECALL_SHARE_HEALTH");
  const config = { apiKey: "test-key", healthTimeoutMs: 200, baseUrl: "http://recorder.invalid" };
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const gates = [];
  const load = () => {
    const gate = Promise.withResolvers();
    gates.push(gate);
    return gate.promise;
  };
  const query = () => statusHealth(7, config, load);
  const first = query(), duplicate = query();
  assert.equal(gates.length, 1);
  const others = [statusHealth(8, config, load), statusHealth(7, { ...config }, load)];
  now += 101;
  const fresh = query();
  assert.equal(gates.length, 4);
  gates[0].resolve({ status: "old", monitors: ["display"] });
  (await first).monitors.push("test");
  assert.deepEqual((await duplicate).monitors, ["display"]);
  const joined = query();
  assert.equal(gates.length, 4, "completion of an old probe cannot erase the new one");
  gates[1].resolve({ status: "other owner" });
  gates[2].resolve({ status: "different config" });
  assert.deepEqual((await Promise.all(others)).map(v => v.status), ["other owner", "different config"]);
  gates[3].reject(new Error("fixture unavailable"));
  await Promise.all([assert.rejects(fresh, /unavailable/), assert.rejects(joined, /unavailable/)]);
  const retry = query();
  assert.equal(gates.length, 5);
  gates[4].resolve({ status: "healthy" });
  assert.equal((await retry).status, "healthy");
  const completed = query();
  assert.equal(gates.length, 6);
  gates[5].resolve({ status: "new" });
  assert.equal((await completed).status, "new");
});

test("the 65th active owner bypasses sharing until space is available", async t => {
  defaultSetting(t, "BREADBOARD_RECALL_SHARE_HEALTH");
  t.mock.method(performance, "now", () => 0);
  const config = { apiKey: "synthetic", baseUrl: "http://recorder.invalid", healthTimeoutMs: 1000 };
  const pending = Promise.withResolvers();
  let calls = 0;
  const poll = owner => statusHealth(owner, config, () => { calls++; return pending.promise; });
  const requests = Array.from({ length: 64 }, (_, i) => poll(i + 1));
  requests.push(poll(64), poll(65), poll(65));
  assert.equal(calls, 66);
  config.healthTimeoutMs = 2000;
  requests.push(poll(64));
  assert.equal(calls, 67, "an altered timeout requires a new request");
  pending.resolve({ status: "healthy" });
  await Promise.all(requests);
  await Promise.all([poll(65), poll(65)]);
  assert.equal(calls, 68);
});

test("credential changes, file keys, startup checks, controls and rollback get independent requests", async t => {
  defaultSetting(t, "BREADBOARD_RECALL_SHARE_HEALTH");
  process.env.BREADBOARD_RECALL_SHARE_HEALTH = "1";
  const config = { apiKey: "synthetic", baseUrl: "http://recorder.invalid", healthTimeoutMs: 1000 };
  const pending = Promise.withResolvers();
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "POST") {
      assert.equal(url, config.baseUrl + "/audio/stop");
      return new Response("{}");
    }
    const number = ++requests;
    await pending.promise;
    return new Response(JSON.stringify({ status: String(number) }));
  });
  const poll = () => new RecallClient(config).health(7);
  const results = [poll(), poll(), new RecallClient(config).health()];
  assert.equal(requests, 2);
  config.apiKey = "rotated";
  results.push(poll());
  assert.equal(requests, 3);
  await new RecallClient(config).setAudioCapture(false);
  results.push(poll());
  assert.equal(requests, 4);
  process.env.BREADBOARD_RECALL_SHARE_HEALTH = "0";
  results.push(poll(), poll());
  assert.equal(requests, 6);
  pending.resolve();
  assert.deepEqual((await Promise.all(results)).map(v => v.status), ["1", "1", "2", "3", "4", "5", "6"]);
  process.env.BREADBOARD_RECALL_SHARE_HEALTH = "1";
  const dynamic = { ...config, apiKey: null };
  let calls = 0;
  const probe = () => statusHealth(7, dynamic, async () => ({ status: String(++calls) }));
  assert.deepEqual((await Promise.all([probe(), probe()])).map(v => v.status), ["1", "2"]);
});

test("late text loading keeps the 4,000-row boundary, UTC ties, filters and quarantine", t => {
  defaultSetting(t, "BREADBOARD_RECALL_INDEX_FIRST");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recall-index-fixture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, "db.sqlite"));
  try {
    db.exec(`CREATE TABLE frames(id INTEGER PRIMARY KEY, timestamp TEXT, app_name TEXT, window_name TEXT,
      full_text TEXT, accessibility_text TEXT, text_source TEXT);
      CREATE INDEX idx_frames_timestamp ON frames(timestamp)`);
    const insert = db.prepare("INSERT INTO frames VALUES (?, ?, ?, ?, ?, ?, ?)");
    db.transaction(() => {
      for (let i = 1; i <= 4010; i++) {
        const when = i % 2 ? "2026-01-01T10:00:00.500Z" : "2026-01-01T10:00:00.500+00:00";
        insert.run(i, when, i % 3 ? "Editor" : "Other", "Window" + i % 11,
          i % 4 ? "café 雪" : null, "fallback", i % 4 ? "ocr" : "a11y");
      }
      insert.run(4011, "2026-01-01T10:00:00.601Z", null, null, null, null, null);
    })();
  } finally { db.close(); }
  const query = { contentType: "ocr", startTime: "2026-01-01T10:00:00.000Z", endTime: "2026-01-01T10:00:00.600Z" };
  for (const extra of [{ limit: 1 }, { limit: 20 }, { limit: 4000 }, { limit: 7, appName: "editor" }, { windowName: "Window9" }]) {
    const read = () => searchStoredScreenHistory(dir, { ...query, ...extra }, 6);
    process.env.BREADBOARD_RECALL_INDEX_FIRST = "0";
    const baseline = read();
    delete process.env.BREADBOARD_RECALL_INDEX_FIRST;
    assert.deepEqual(read(), baseline);
    process.env.BREADBOARD_RECALL_INDEX_FIRST = "1";
    assert.ok(baseline?.hits.length);
    assert.deepEqual(read(), baseline);
    if (extra.limit === 4000) assert.equal(baseline.hasMore, false);
  }
  fs.writeFileSync(path.join(dir, "db.sqlite.quarantine.json"), "{}");
  assert.equal(searchStoredScreenHistory(dir, query, 6), null);
});
