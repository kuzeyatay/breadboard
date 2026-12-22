// Run from the repo root with node --expose-gc qa/memory/bench-chat-reopen.mjs.
// This measures the migration on a warmed, synthetic in-memory database only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { ensureConversationSchema } from "../../dashboard/src/lib/conversations/schema.ts";
import { seedLegacySchema } from "../../dashboard/tests/helpers/legacy-chat-schema.mjs";

const Database = createRequire(new URL("../../dashboard/package.json", import.meta.url))("better-sqlite3");

function measure(messages, chats) {
  const db = new Database(":memory:");
  try {
    seedLegacySchema(db);
    db.exec(`
      CREATE INDEX idx_chat_messages_session_order ON chat_messages(session_id, order_index);
      INSERT INTO users VALUES (1, 'fixture', 'fixture@example.test', 'x');
      INSERT INTO clusters VALUES (1, 1, 'Garden', 'garden', 'private', 0);
    `);
    const session = db.prepare("INSERT INTO chat_sessions VALUES (?, 1, 1, 'Chat', '2025-01-01', '2025-01-01')");
    const insert = db.prepare(`INSERT INTO chat_messages(session_id,role,content,order_index,created_at)
      VALUES (?, ?, ?, ?, '2025-01-01')`);
    db.transaction(() => {
      for (let i = 1; i <= chats; i++) {
        session.run(i);
        for (let j = 0; j < messages / chats; j++) {
          insert.run(i, j % 2 ? "assistant" : "user", String(j).padEnd(1024, "x"), j);
        }
      }
    })();
    ensureConversationSchema(db);
    ensureConversationSchema(db);
    const changes = () => db.prepare("SELECT total_changes()").pluck().get();
    const before = changes();
    const prepare = db.prepare;
    let prepares = 0;
    db.prepare = function (...args) { prepares++; return prepare.apply(this, args); };
    ensureConversationSchema(db);
    db.prepare = prepare;
    const runs = [];
    for (let i = 0; i < 9; i++) {
      globalThis.gc?.();
      const heap = process.memoryUsage().heapUsed;
      const cpu = process.cpuUsage();
      const start = performance.now();
      ensureConversationSchema(db);
      const ms = performance.now() - start;
      const { user, system } = process.cpuUsage(cpu);
      runs.push({ ms, cpuMs: (user + system) / 1000, heapDelta: process.memoryUsage().heapUsed - heap });
    }
    assert.equal(changes(), before, "the migrated database should be unchanged");
    assert.equal(db.prepare("SELECT count(*) FROM conversation_messages").pluck().get(), messages);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    const median = key => runs.map(r => r[key]).sort((a,b) => a - b)[4];
    return { messages, chats, prepares, medianMs: median("ms"), medianCpuMs: median("cpuMs"),
      medianHeapDelta: median("heapDelta"), runs };
  } finally { db.close(); }
}

console.log(JSON.stringify({ node: process.version, forcedGc: !!globalThis.gc,
  cases: [[0, 0], [1000, 10], [10000, 10], [10000, 100], [10000, 1000]].map(args => measure(...args)) }, null, 2));
