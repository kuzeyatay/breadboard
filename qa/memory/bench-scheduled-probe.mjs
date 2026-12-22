// node qa/memory/bench-scheduled-probe.mjs
// Measure the empty delegated-reply check with a large file-backed history.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { idleBackgroundResult } from "../../dashboard/src/lib/background-work-check.ts";
import { ensureConversationSchema } from "../../dashboard/src/lib/conversations/schema.ts";
import { seedLegacySchema } from "../../dashboard/tests/helpers/legacy-chat-schema.mjs";

const Database = createRequire(new URL("../../dashboard/package.json", import.meta.url))("better-sqlite3");
const dir = mkdtempSync(join(tmpdir(), "breadboard-probe-"));
const file = join(dir, "brain.db");
const db = new Database(file);
const indexName = "idx_conversation_messages_assistant_updated";
const rows = 10_000;
const recent = 40;
const results = [];
try {
  seedLegacySchema(db);
  db.exec(`
    CREATE TABLE scheduled_chat_jobs(enabled INTEGER, next_run_at TEXT, lease_expires_at TEXT);
    INSERT INTO users VALUES (1, 'fixture', 'fixture@example.test', 'x');
    INSERT INTO clusters VALUES (1, 1, 'Garden', 'garden', 'private', 0);
    INSERT INTO chat_sessions VALUES (1, 1, 1, 'Chat', '2025-01-01', '2025-01-01');
  `);
  ensureConversationSchema(db);
  db.exec(`DROP INDEX IF EXISTS ${indexName}`);
  const seed = db.prepare(`
    INSERT INTO conversation_messages(conversation_id, client_message_id, role, surface, content, status,
      order_index, metadata, updated_at)
    VALUES ((SELECT conversation_id FROM chat_sessions WHERE id=1), ?, 'assistant', 'garden_chat',
      'example', 'complete', ?, ?, datetime('now', ?))`);
  const metadata = JSON.stringify({ steps: ["x".repeat(8192)] });
  db.transaction(() => {
    for (let n = 0; n < rows; n++) seed.run(String(n), n, metadata, n < recent ? '-1 hour' : '-12 days');
  })();

  for (const indexed of [false, true]) {
    const start = performance.now();
    if (indexed) ensureConversationSchema(db);
    const migrationMs = performance.now() - start;
    const runs = [];
    let plan;
    for (let i = 0; i < 10; i++) {
      const reader = new Database(file, { readonly: true });
      try {
        const prepare = reader.prepare.bind(reader);
        reader.prepare = sql => {
          if (!plan && sql.includes("conversation_messages")) {
            plan = prepare("EXPLAIN QUERY PLAN " + sql).all().map(row => row.detail);
          }
          return prepare(sql);
        };
        const before = performance.now();
        const idle = idleBackgroundResult(reader, "scheduled-chats", new Date());
        if (i) runs.push(performance.now() - before);
        assert.deepEqual(idle, { operation: "scheduled-chats", dispatched: 0, handedBack: 0 });
      } finally { reader.close(); }
    }
    const medianMs = runs.toSorted((a, b) => a - b)[4];
    results.push({ indexed, migrationMs, plan, medianMs, runs });
  }
  db.exec(`UPDATE conversation_messages SET metadata='{"delegatedAgentRun":true}' WHERE order_index=0`);
  assert.equal(idleBackgroundResult(db, "scheduled-chats", new Date()), null);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  console.log(JSON.stringify({ node: process.version, rows, recent, results }, null, 2));
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
