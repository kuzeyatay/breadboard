import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Database from "better-sqlite3";
import { expireVideos, inspectVideoStorage, saveVideoDays, videoDays } from "../src/lib/recall/video-storage.ts";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "recall-media-"));
  const folder = path.join(root, "data", "data", "data", "2026-02-15");
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(root, "data", "db.sqlite");
  const db = new Database(file);
  t.after(() => { db.close(); fs.rmSync(root, { force: true, recursive: true }); });
  db.pragma("journal_mode=WAL");
  db.exec("CREATE TABLE video_chunks(id INTEGER PRIMARY KEY, file_path TEXT, evicted_at TEXT);" +
    "CREATE TABLE frames(id INTEGER PRIMARY KEY, timestamp TEXT, video_chunk_id INTEGER, full_text TEXT);" +
    "CREATE INDEX by_chunk ON frames(video_chunk_id);" +
    "CREATE VIRTUAL TABLE frames_fts USING fts5(full_text);" +
    "CREATE TABLE memories(content TEXT); INSERT INTO memories VALUES('remember this')");
  const ago = days => new Date(Date.now() - days * 86_400_000);
  function add(id, ages, { modified = 12, name = 'compact_monitor_1_' + id + '.mp4', base = folder } = {}) {
    const target = path.join(base, name);
    fs.writeFileSync(target, "video");
    fs.utimesSync(target, ago(modified), ago(modified));
    db.prepare("INSERT INTO video_chunks VALUES(?,?,NULL)").run(id, target);
    for (const days of ages) {
      db.prepare("INSERT INTO frames(timestamp,video_chunk_id,full_text) VALUES(?,?,'stationary waves')")
        .run(days == null ? "unknown" : ago(days).toISOString(), id);
      db.exec("INSERT INTO frames_fts(full_text) VALUES('stationary waves')");
    }
    return target;
  }
  return { db, root, add, file };
}

test("video retention is explicitly owner-scoped, bounded and disabled by default", async t => {
  const { root, add } = fixture(t);
  const old = add(1, [12]);
  assert.equal(videoDays(root, 1), 0);
  assert.equal((await expireVideos(root, 1)).files, 0);
  for (const days of [-1, 1, 6, '7', null, 1.5, 365]) assert.throws(() => saveVideoDays(root, 1, days));
  saveVideoDays(root, 1, 7);
  assert.throws(() => saveVideoDays(root, 2, 0));
  await assert.rejects(expireVideos(root, 2));
  saveVideoDays(root, 1, 0);
  assert.equal((await expireVideos(root, 1)).files, 0);
  assert.ok(fs.existsSync(old));
});

test("preview and expiry preserve all search records and skip ambiguous, mixed, recent and non-video files", async t => {
  const { db, root, add } = fixture(t);
  const old = add(1, [12, 11]);
  const keep = [add(2, [13, 1]), add(3, [null]), add(4, []), add(5, [20], { modified: 2 }),
    add(6, [12], { name: "voice.mp4" }), add(7, [10], { base: root }), add(8, [10]),
    add(9, [10], { name: "capture.jpg" })];
  db.prepare("INSERT INTO video_chunks VALUES(99,?,NULL)").run(keep[6].replaceAll(path.sep, "/").toUpperCase());
  saveVideoDays(root, 1, 7);
  const usage = await inspectVideoStorage(root);
  assert.equal(usage.videoBytes, 30);
  assert.equal(usage.estimates[7], 25);
  assert.equal(usage.imageBytes, 5);
  const before = db.prepare("SELECT * FROM frames").all();
  assert.equal((await expireVideos(root, 1, { preview: true })).files, 1);
  assert.ok(fs.existsSync(old));
  assert.deepEqual(await expireVideos(root, 1), { files: 1, bytes: 5, skipped: 0 });
  assert.equal(fs.existsSync(old), false);
  assert.ok(keep.every(p => fs.existsSync(p)));
  assert.equal(db.prepare("SELECT count(*) FROM video_chunks WHERE file_path='' AND evicted_at IS NOT NULL").pluck().get(), 1);
  assert.deepEqual(db.prepare("SELECT * FROM frames").all(), before);
  assert.equal(db.prepare("SELECT count(*) FROM frames_fts WHERE frames_fts MATCH 'waves'").pluck().get(), before.length);
  assert.equal(db.prepare("SELECT content FROM memories").pluck().get(), "remember this");
  assert.equal((await expireVideos(root, 1)).files, 0);
});

test("quarantine blocks changes, and bounded cleanup resumes without double deletion", async t => {
  const { root, add, file } = fixture(t);
  const first = add(1, [10]), second = add(2, [10]);
  saveVideoDays(root, 1, 7);
  fs.writeFileSync(file + ".quarantine.json", "{}");
  await assert.rejects(expireVideos(root, 1));
  assert.ok(fs.existsSync(first) && fs.existsSync(second));
  fs.unlinkSync(file + ".quarantine.json");
  assert.equal((await expireVideos(root, 1, { maxFiles: 1 })).files, 1);
  assert.equal((await expireVideos(root, 1)).files, 1);
});

test("an interrupted expiry restores an uncommitted clip and finishes a committed eviction", async t => {
  const { root, db, add } = fixture(t);
  const first = add(1, [1]);
  const second = add(2, [12]);
  const pending = (id, name) => path.join(root, "data", ".expiring-" + id + "-2026-02-15-" + path.basename(name));
  fs.renameSync(first, pending(1, first));
  fs.renameSync(second, pending(2, second));
  db.prepare("UPDATE video_chunks SET file_path='',evicted_at=CURRENT_TIMESTAMP WHERE id=2").run();
  saveVideoDays(root, 1, 7);
  assert.equal((await expireVideos(root, 1)).files, 0);
  assert.equal(fs.readFileSync(first, "utf8"), "video");
  assert.ok(!fs.existsSync(pending(1, first)) && !fs.existsSync(pending(2, second)));
  assert.ok(!fs.existsSync(second));
});

test("a saved policy runs only for the managed owner on startup and stopping cleanup cancels the next pass", async t => {
  const { root, add } = fixture(t);
  const old = add(1, [12]);
  const { resetRecallConfigCache } = await import("../src/lib/recall/config.ts");
  const { scheduleVideoMaintenance, videoOwner } = await import("../src/lib/recall/video-maintenance.ts");
  const env = {
    RECALL_ENABLED: "1", RECALL_HOME: root, RECALL_DATA_DIR: path.join(root, "data"),
    RECALL_RUNTIME_MANAGED: "1", BREADBOARD_SUPERVISOR_CONTROL_URL: "http://127.0.0.1:45678/",
    BREADBOARD_SUPERVISOR_CONTROL_TOKEN: "x".repeat(32),
  };
  const previous = { ...process.env };
  Object.assign(process.env, env);
  resetRecallConfigCache();
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    resetRecallConfigCache();
  });
  const queue = new Map();
  t.mock.method(globalThis, "setTimeout", (fn, delay) => {
    const timer = { unref() {} };
    queue.set(timer, { fn, delay });
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", timer => queue.delete(timer));
  t.mock.method(globalThis, "fetch", async (_url, init) => Response.json({
    protocolVersion: 1, ok: true, serviceId: "recall", desiredState: "running",
    serviceState: "healthy", ownedByRequester: init.headers["x-breadboard-user-id"] === "7", logTail: [],
  }));
  await assert.rejects(videoOwner(8), { code: "engine_auth_failed" });
  scheduleVideoMaintenance(7);
  assert.equal(queue.size, 0);
  saveVideoDays(root, 7, 7);
  scheduleVideoMaintenance(7);
  scheduleVideoMaintenance(7);
  assert.equal(queue.size, 1);
  const [[timer, first]] = queue;
  queue.delete(timer);
  assert.equal(first.delay, 60_000);
  await first.fn();
  assert.ok(!fs.existsSync(old));
  assert.equal([...queue.values()][0].delay, 3_600_000);
  saveVideoDays(root, 7, 0);
  scheduleVideoMaintenance(7, true);
  assert.equal(queue.size, 0);
  process.env.RECALL_DATA_DIR = path.join(root, "different");
  resetRecallConfigCache();
  await assert.rejects(videoOwner(7), { code: "engine_unavailable" });
});
