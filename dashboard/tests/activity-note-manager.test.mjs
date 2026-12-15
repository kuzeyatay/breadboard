import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

process.env.BREADBOARD_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "activity-notes-"));
process.env.BREADBOARD_ACTIVITY_MEMORY = "off";
await import("../scripts/learn-worker-import-hook.mjs");
const { pageActivityNotes, changeActivityNote } = await import("../src/lib/recall/activity-note-manager.ts");
const { ensureActivityMemorySchema, searchActivityNotes, activityMemoryAllowed } = await import("../src/lib/recall/activity-memory.ts");
const Database = createRequire(import.meta.url)("better-sqlite3");

function fixture(t) {
  const db = new Database(":memory:");
  t.after(() => db.close());
  ensureActivityMemorySchema(db);
  const add = db.prepare("INSERT INTO activity_memory_notes (user_id, day, content) VALUES (?, ?, ?)");
  for (let i = 1; i <= 25; ++i) add.run(7, "2026-03-01", "Relay design " + i);
  add.run(7, "2026-03-02", "Reviewed convolution with Alice");
  add.run(8, "2026-03-03", "Alice's private conversation");
  db.exec("INSERT INTO activity_memory_notes_fts (rowid, content) SELECT id, content FROM activity_memory_notes");
  return db;
}

test("owner can browse, filter by date and search all pages while agent access is off", (t) => {
  const db = fixture(t);
  assert.equal(activityMemoryAllowed(7), false);
  const first = pageActivityNotes(7, {}, db);
  assert.equal(first.total, 26);
  assert.equal(first.pages, 3);
  assert.equal(first.longTerm[0].day, "2026-03-02");
  const second = pageActivityNotes(7, { page: 2 }, db);
  const last = pageActivityNotes(7, { page: 99 }, db);
  assert.equal(last.page, 3);
  assert.equal(new Set([...first.longTerm, ...second.longTerm, ...last.longTerm].map((n) => n.id)).size, 26);
  assert.equal(pageActivityNotes(7, { day: "2026-03-01" }, db).total, 25);
  assert.equal(pageActivityNotes(7, { query: "Alice", day: "2026-03-01" }, db).total, 0);
  assert.equal(pageActivityNotes(7, { query: "alice convo" }, db).total, 1);
  assert.equal(pageActivityNotes(7, { query: '" OR private*' }, db).total, 0);
  assert.equal(pageActivityNotes(7, { query: "relay 1" }, db).total, 11);
  for (const bad of [{ page: 0 }, { day: "2026-02-31" }, { query: "*" }, { userId: 8 }]) {
    assert.throws(() => pageActivityNotes(7, bad, db), { status: 400 });
  }
});

test("correction and forgetting change the owner's note and its search entry together", (t) => {
  const db = fixture(t);
  const { id, revision } = pageActivityNotes(7, {}, db).longTerm[0];
  const edit = { id, revision, content: "Studied wavelets" };
  const forget = { id, revision, confirm: "forget-note" };
  assert.throws(() => changeActivityNote(8, "PATCH", edit, db), { status: 409 });
  assert.throws(() => changeActivityNote(8, "DELETE", forget, db), { status: 409 });
  changeActivityNote(7, "PATCH", edit, db);
  assert.equal(searchActivityNotes(7, ["convolution"], db).length, 0);
  assert.equal(searchActivityNotes(7, ["wavelets"], db)[0].id, id);
  assert.throws(() => changeActivityNote(7, "DELETE", forget, db), { status: 409 });
  const corrected = pageActivityNotes(7, { query: "wavelets" }, db).longTerm[0];
  changeActivityNote(7, "DELETE", { ...forget, revision: corrected.revision }, db);
  assert.equal(pageActivityNotes(7, {}, db).total, 25);
  assert.equal(db.prepare("SELECT count(*) FROM activity_memory_notes_fts WHERE rowid = ?").pluck().get(id), 0);
  assert.equal(searchActivityNotes(8, ["Alice"], db).length, 1);
});

test("a failed correction leaves the original full-text result intact", (t) => {
  const db = fixture(t);
  const { id, revision } = pageActivityNotes(7, {}, db).longTerm[0];
  db.exec("CREATE TRIGGER fail_edit BEFORE UPDATE ON activity_memory_notes BEGIN SELECT raise(ABORT, 'fail'); END");
  assert.throws(() => changeActivityNote(7, "PATCH", { id, revision, content: "Studied wavelets" }, db));
  assert.equal(searchActivityNotes(7, ["convolution"], db)[0].id, id);
});

test("sensitive legacy notes are withheld and invalid changes never mutate data", (t) => {
  const db = fixture(t);
  const legacy = db.prepare("INSERT INTO activity_memory_notes (user_id, day, content) VALUES (7, ?, ?)").run("2026-04-04", "password example");
  db.prepare("INSERT INTO activity_memory_notes_fts (rowid, content) VALUES (?, ?)").run(legacy.lastInsertRowid, "password example");
  assert.deepEqual(searchActivityNotes(7, ["example"], db), []);
  const first = pageActivityNotes(7, {}, db).longTerm[0];
  assert.equal(first.redacted, true);
  assert.equal(first.content, "");
  const { id, revision } = first;
  for (const content of [" ", "two\nlines", "a".repeat(401), "password test", 123]) {
    assert.throws(() => changeActivityNote(7, "PATCH", { id, revision, content }, db), { status: 400 });
  }
  for (const bad of [null, [], {}, { id, revision }, { confirm: true }, { confirm: "clear-screen-memory", id },
    { confirm: "clear-screen-memory", userId: 8 }, { id: String(id), revision, confirm: "forget-note" }]) {
    assert.throws(() => changeActivityNote(7, "DELETE", bad, db), { status: 400 });
  }
  assert.equal(pageActivityNotes(7, {}, db).total, 27);
  changeActivityNote(7, "DELETE", { confirm: "clear-screen-memory" }, db);
  assert.equal(pageActivityNotes(7, {}, db).total, 0);
  assert.equal(db.prepare("SELECT count(*) FROM activity_memory_notes_fts").pluck().get(), 1);
  assert.equal(searchActivityNotes(8, ["Alice"], db).length, 1);
});
