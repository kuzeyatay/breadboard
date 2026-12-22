import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { DatabaseSync } from "node:sqlite";

const source = readFileSync(new URL("../electron/session-profile.ts", import.meta.url), "utf8");
const { seedSessionProfile, sessionSearches } = await import("data:text/javascript;base64," +
  Buffer.from(stripTypeScriptTypes(source)).toString("base64"));

test("session profile creates linked chats on the current Breadboard schema", async t => {
  const runRoot = mkdtempSync(join(tmpdir(), "breadboard-qa-seeding-"));
  const dataDir = join(runRoot, "user-data", "Data");
  const slugs = ["room-1", "room-2"];
  for (const slug of slugs) mkdirSync(join(dataDir, "quartz", "content", slug), { recursive: true });
  process.env.BREADBOARD_DATA_DIR = dataDir;
  process.env.BREADBOARD_LEARN_SOURCE_ROOT = resolve(import.meta.dirname, "../../dashboard/src");
  let db;
  t.after(() => {
    db?.close();
    rmSync(runRoot, { recursive: true, force: true });
  });
  await import("../../dashboard/scripts/learn-worker-import-hook.mjs");
  db = (await import("../../dashboard/src/lib/db.ts")).default;
  const uid = db.prepare("INSERT INTO users(username,email,password_hash) VALUES ('test','test@example.invalid','unused')").run().lastInsertRowid;
  for (const [i, slug] of slugs.entries()) db.prepare("INSERT INTO clusters(user_id,slug,name) VALUES (?,?,?)")
    .run(uid, slug, "Session reading room " + (i + 1));
  db.close();
  db = null;
  assert.throws(() => seedSessionProfile({ runRoot, dataDir }, ["..", "room-2"]));
  assert.throws(() => seedSessionProfile({ runRoot, dataDir: runRoot }, slugs));
  const result = seedSessionProfile({ runRoot, dataDir }, slugs);
  assert.deepEqual(result, { chats: 100, messages: 10_000, gardens: 2, notes: 40, runtimeBindings: 100 });
  db = new DatabaseSync(join(dataDir, "database", "brain.db"), { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM chat_messages").get().n, 10_000);
  const refs = db.prepare(`SELECT c.public_id, h.external_session_id
    FROM conversations c
    JOIN chat_sessions s ON s.conversation_id=c.id AND s.id=c.legacy_chat_session_id
    JOIN clusters g ON g.id=s.cluster_id AND g.user_id=c.user_id
    JOIN hermes_runtime_sessions h ON h.conversation_id=c.id AND h.chat_session_id=s.id
    WHERE h.garden_id=g.slug AND h.user_id=g.user_id AND h.cluster_id=g.id
      AND h.surface='garden_chat' AND h.live_session_id IS NULL AND h.filesystem_mode='restricted'`).all();
  assert.equal(new Set(refs.map(r => r.public_id)).size, 100);
  assert(refs.every(r => /^conv_[a-zA-Z0-9_-]{24}$/.test(r.public_id) && r.external_session_id));
  assert.equal(db.prepare("SELECT count(*) AS n FROM hermes_runs").get().n, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
  const { searchBreadboard } = await import("../../dashboard/src/lib/breadboard-search-server.ts");
  const Database = createRequire(new URL("../../dashboard/package.json", import.meta.url))("better-sqlite3");
  db = new Database(join(dataDir, "database", "brain.db"), { fileMustExist: true });
  for (const { query, type } of sessionSearches) {
    const data = await searchBreadboard(db, uid, query, { contentPath: join(dataDir, "quartz", "content") });
    assert.deepEqual(data.unavailable, []);
    assert(data.results.some(row => row.type === type &&
      (type === "note" ? row.snippet.includes(query) : row.title === query)), type);
  }
});
