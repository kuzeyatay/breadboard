import type Database from "better-sqlite3";

function ensureClusterColumn(
  db: Database.Database,
  name: string,
  definition: string,
): void {
  const columns = db.prepare("PRAGMA table_info(clusters)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === name)) {
    db.exec(`ALTER TABLE clusters ADD COLUMN ${definition}`);
  }
}

/**
 * Additive rollout state. Pre-feature Gardens retain their disabled value, but
 * the insert trigger makes Thought Topology the database-level default for
 * every Garden created after this schema is installed—even if a future
 * creation path forgets to list the feature column explicitly.
 */
export function ensureThoughtTopologySchema(db: Database.Database): void {
  ensureClusterColumn(
    db,
    "thought_topology_enabled",
    "thought_topology_enabled INTEGER NOT NULL DEFAULT 0 CHECK (thought_topology_enabled IN (0, 1))",
  );
  ensureClusterColumn(
    db,
    "thought_topology_revision",
    "thought_topology_revision INTEGER NOT NULL DEFAULT 0",
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS thought_topology_jobs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      cluster_id     INTEGER NOT NULL REFERENCES clusters(id) ON DELETE CASCADE,
      revision       INTEGER NOT NULL,
      reason         TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued','running','done','failed','stale')),
      runtime_job_id TEXT,
      last_error     TEXT,
      attempts       INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(cluster_id, revision)
    );
    CREATE INDEX IF NOT EXISTS idx_thought_topology_jobs_status
      ON thought_topology_jobs(status, updated_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_thought_topology_jobs_one_queued
      ON thought_topology_jobs(cluster_id) WHERE status = 'queued';

    CREATE TRIGGER IF NOT EXISTS clusters_enable_thought_topology_on_insert
    AFTER INSERT ON clusters
    WHEN NEW.thought_topology_enabled = 0
    BEGIN
      UPDATE clusters
         SET thought_topology_enabled = 1
       WHERE id = NEW.id;
    END;

    -- One vector per question-and-answer turn of a Garden chat, keyed by the
    -- question's message. Written when an answer completes (chat-nodes.ts);
    -- the Thought Topology route only reads them, so a map load never embeds.
    CREATE TABLE IF NOT EXISTS thought_topology_chat_turn_vectors (
      message_id INTEGER PRIMARY KEY REFERENCES conversation_messages(id) ON DELETE CASCADE,
      text_hash  TEXT NOT NULL,
      model      TEXT NOT NULL,
      vector     BLOB NOT NULL
    );
  `);
}

/** Track chat-map inputs on write so opening a map never scans transcript bodies. */
export function ensureTopologyChatRevisions(db: Database.Database): void {
  // All six triggers and the revision column are installed atomically.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='topology_revision_thought_topology_chat_turn_vectors_DELETE'").get()) return;
  db.transaction(() => {
    const columns = db.pragma("table_info(chat_sessions)") as Array<{ name: string }>;
    if (!columns.some(column => column.name === "topology_revision")) {
      db.exec("ALTER TABLE chat_sessions ADD COLUMN topology_revision INTEGER NOT NULL DEFAULT 0");
    }
    for (const [table, updates, scope] of [
      ["conversation_messages", "id, conversation_id, role, content, order_index, created_at, client_message_id", "conversation_id"],
      ["thought_topology_chat_turn_vectors", "message_id, text_hash, model, vector", "message_id"],
    ]) {
      for (const event of ["INSERT", "UPDATE", "DELETE"]) {
        const rows = event === "UPDATE" ? ["OLD", "NEW"] : [event === "INSERT" ? "NEW" : "OLD"];
        const ids = rows.map(row => `${row}.${scope}`).join(", ");
        const conversations = table === "conversation_messages" ? ids :
          `SELECT conversation_id FROM conversation_messages WHERE id IN (${ids})`;
        db.exec(`CREATE TRIGGER IF NOT EXISTS topology_revision_${table}_${event}
          AFTER ${event === "UPDATE" ? "UPDATE OF " + updates : event} ON ${table}
          BEGIN
            UPDATE chat_sessions SET topology_revision = topology_revision + 1
            WHERE conversation_id IN (${conversations});
          END`);
      }
    }
  }).immediate();
}
