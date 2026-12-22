import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { QaRunPaths } from "./environment";

export const sessionSearches = [
  { query: "Session reading room 1", type: "garden" },
  { query: "Session reading 73", type: "chat" },
  { query: "Sample observation", type: "note" },
] as const;

// Called after registration, while the disposable installation is closed.
// Never open a chosen profile or let a URL select an arbitrary directory.
export function seedSessionProfile(paths: QaRunPaths, slugs: string[]) {
  assert([2, 9].includes(slugs.length) && new Set(slugs).size === slugs.length);
  assert(slugs.every(slug => /^[a-z0-9][a-z0-9_-]*$/i.test(slug)));
  const root = realpathSync.native(paths.runRoot);
  const data = join(root, "user-data", "Data");
  assert.equal(realpathSync.native(paths.dataDir), data);
  const database = join(data, "database", "brain.db");
  assert.equal(realpathSync.native(database), database);
  const db = new DatabaseSync(database);
  try {
    db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    const find = db.prepare("SELECT id, user_id, name FROM clusters WHERE slug = ?");
    const gardens = slugs.map((slug, index) => {
      const row = find.get(slug);
      assert(row && row.name === "Session reading room " + (index + 1));
      return row;
    });
    assert(gardens.every(g => g.user_id === gardens[0]!.user_id));
    const session = db.prepare("INSERT INTO chat_sessions(cluster_id,user_id,title) VALUES (?,?,?)");
    const chat = db.prepare(`INSERT INTO conversations(public_id,user_id,title,surface,scope_kind,default_garden_id,
      legacy_chat_session_id,next_order_index) VALUES (?,?,?,'garden_chat','garden',?,?,100)`);
    const bind = db.prepare("UPDATE chat_sessions SET conversation_id=? WHERE id=?");
    const memory = db.prepare("INSERT INTO conversation_memory_state(conversation_id) VALUES (?)");
    // A completed Garden chat has a public conversation key and an owned
    // runtime binding. Without them each ordinary goal lookup rejects this
    // fixture before reaching the data read. Never create a live run.
    const runtime = db.prepare(`INSERT INTO hermes_runtime_sessions(
      conversation_id, surface, user_id, chat_session_id, agent_name, cluster_id, garden_id,
      workspace_key, runtime_kind, external_session_id, allowed_garden_ids)
      VALUES (?, 'garden_chat', ?, ?, 'breadboard', ?, ?, ?, 'hermes', ?, ?)`);
    const messages = db.prepare(`INSERT INTO conversation_messages(conversation_id,client_message_id,role,surface,
      content,status,order_index) VALUES (?,?,?,'garden_chat',?,'complete',?)`);
    const legacy = db.prepare(`INSERT INTO chat_messages(session_id,role,content,order_index,canonical_message_id)
      VALUES (?,?,?,?,?)`);
    for (let i = 0; i < 100; i++) {
      const garden = gardens[i % gardens.length]!;
      const title = "Session reading " + i;
      const sid = session.run(garden.id!, garden.user_id!, title).lastInsertRowid;
      const publicId = "conv_qa_reading_" + String(i).padStart(13, "0");
      const cid = chat.run(publicId, garden.user_id!, title, garden.id!, sid).lastInsertRowid;
      bind.run(cid, sid);
      memory.run(cid);
      runtime.run(cid, garden.user_id!, sid, garden.id!, slugs[i % gardens.length]!,
        "conversation-" + publicId, "qa-local-" + i, JSON.stringify([garden.id]));
      for (let j = 0; j < 100; j++) {
        const role = j % 2 ? "assistant" : "user";
        const text = "Reading " + i + " line " + j + ". " + "A local observation. ".repeat(j % 2 ? 40 : 4);
        const mid = messages.run(cid, "turn-" + Math.floor(j/2), role, text, j).lastInsertRowid;
        legacy.run(sid, role, text, j, mid);
      }
    }
    const result = db.prepare(`SELECT count(*) AS linked FROM chat_messages l
      JOIN chat_sessions s ON s.id=l.session_id
      JOIN conversations c ON c.id=s.conversation_id AND c.public_id GLOB 'conv_qa_reading_*'
      JOIN hermes_runtime_sessions h ON h.conversation_id=c.id AND h.chat_session_id=s.id AND h.user_id=c.user_id
      JOIN conversation_messages m ON m.id=l.canonical_message_id AND m.conversation_id=c.id AND m.role=l.role`).get();
    assert.equal(result?.linked, 10_000);
    db.exec("COMMIT");
  } finally { db.close(); }
  for (const slug of slugs) {
    const dir = join(data, "quartz", "content", slug);
    assert.equal(realpathSync.native(dir), dir);
    const folder = join(dir, "Study", "Examples");
    mkdirSync(folder, { recursive: true });
    assert.equal(realpathSync.native(folder), folder);
    for (let i = 0; i < 20; i++) {
      writeFileSync(join(folder, "reading-" + i + ".md"),
        "# Reading " + i + "\n\n" + "Sample observation for the local reading session.\n\n".repeat(12),
        { flag: "wx" });
    }
  }
  return { chats: 100, messages: 10_000, gardens: slugs.length, notes: 20 * slugs.length, runtimeBindings: 100 };
}
