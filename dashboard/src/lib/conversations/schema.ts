import crypto from "node:crypto";
import { ensureChatPayloadSchema } from "../storage/chat-payloads.ts";
import type Database from "better-sqlite3";
import { ensureChatNotificationSchema } from "../chat-notifications/store.ts";
import { ensureLearnNotificationSchema } from "../chat-notifications/learn.ts";
import { backfillGenerativeUiResources } from "../generative-ui/backfill.ts";
import { ensureStarredMessagesSchema } from "../starred-messages-store.ts";

/**
 * Additive, repeatable migration for Breadboard-owned conversations.
 *
 * The legacy chat/runtime tables intentionally remain in place while clients
 * move to the canonical store.  Stable legacy bindings make the backfill safe
 * to run on every process start without copying a message twice.
 */
export function ensureConversationSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      id                        INTEGER PRIMARY KEY AUTOINCREMENT,
      public_id                 TEXT NOT NULL UNIQUE,
      user_id                   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title                     TEXT NOT NULL,
      surface                   TEXT NOT NULL DEFAULT 'dashboard_terminal'
                                CHECK (surface IN ('dashboard_terminal','garden_chat','quartz_ai')),
      scope_kind                TEXT NOT NULL DEFAULT 'global'
                                CHECK (scope_kind IN ('global','garden','page')),
      default_garden_id         INTEGER REFERENCES clusters(id) ON DELETE SET NULL,
      active_agency_agent_slug  TEXT,
      scheduled_chat_job_id     INTEGER,
      hook_id                   TEXT,
      legacy_chat_session_id    INTEGER UNIQUE,
      legacy_runtime_session_id INTEGER UNIQUE,
      next_order_index          INTEGER NOT NULL DEFAULT 0,
      created_at                TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at                TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
      ON conversations(user_id, updated_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS conversation_messages (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id   INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      client_message_id TEXT NOT NULL,
      role              TEXT NOT NULL CHECK (role IN ('user','assistant')),
      surface           TEXT NOT NULL CHECK (surface IN ('dashboard_terminal','garden_chat','quartz_ai')),
      content           TEXT NOT NULL DEFAULT '',
      status            TEXT NOT NULL CHECK (status IN ('pending','complete','failed','aborted')),
      order_index       INTEGER NOT NULL,
      metadata          TEXT,
      sources           TEXT,
      token_usage       TEXT,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(conversation_id, client_message_id, role),
      UNIQUE(conversation_id, order_index)
    );

    CREATE INDEX IF NOT EXISTS idx_conversation_messages_recent
      ON conversation_messages(conversation_id, order_index DESC);
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_pending
      ON conversation_messages(conversation_id, status, role);
    -- The inbox polls within one conversation at a time. Give those reads
    -- a covering time range of their own before adding the global range
    -- below. Otherwise SQLite can walk every recent answer once per chat.
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_inbox
      ON conversation_messages(conversation_id, role, status, updated_at)
      WHERE role = 'assistant' AND status IN ('complete', 'failed');
    -- Both delegated hand-back queries check the last two days. Avoid
    -- scanning old message bodies on every quiet scheduler tick.
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_assistant_updated
      ON conversation_messages(role, updated_at) WHERE role = 'assistant';
    CREATE INDEX IF NOT EXISTS idx_pending_assistant_recovery
      ON conversation_messages(conversation_id) WHERE role = 'assistant' AND status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_profile_evidence
      ON conversation_messages(conversation_id, role, status, id);
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_running_agent
      ON conversation_messages(conversation_id, order_index)
      WHERE json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.externalAgentOutcome') = 'running';
    -- Profile stats read a few scalars out of metadata, which averages 170 KB a
    -- message (1.7 GB here). A covering index on exactly those expressions let
    -- them run without touching it: 20.7 s -> under 1 s (2026-10-27). SQLite
    -- skips an index for an expression that is GROUPed BY, so such queries
    -- select into a MATERIALIZED CTE first (see readProfileStats).
    -- Each expression is json_valid-guarded: unguarded, the index would make
    -- saving a message with malformed metadata fail. Queries must match exactly.
    DROP INDEX IF EXISTS idx_conversation_messages_profile_values;
    DROP INDEX IF EXISTS idx_conversation_messages_profile_values_safe;
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_profile_values_v2
      ON conversation_messages(
        conversation_id, role, status, created_at, id, client_message_id,
        json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.externalAgentRun.kind'),
        json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.externalAgentRun.runId'),
        json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.externalAgentOutcome'),
        json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.model'),
        json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.error'),
        json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.migrated'),
        json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.responseDurationMs'),
        token_usage, surface,
        -- History rows (summarizeConversationMessages) read these too.
        updated_at, octet_length(content)
      );

    CREATE TABLE IF NOT EXISTS conversation_memory_state (
      conversation_id          INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
      rolling_summary          TEXT NOT NULL DEFAULT '',
      working_state            TEXT NOT NULL DEFAULT '{}',
      summarized_through_order INTEGER NOT NULL DEFAULT -1,
      version                  INTEGER NOT NULL DEFAULT 0,
      updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS durable_memories (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id                INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      memory_key             TEXT,
      content                TEXT NOT NULL,
      kind                   TEXT NOT NULL
                             CHECK (kind IN ('preference','project_fact','decision','working_pattern')),
      scope                  TEXT NOT NULL CHECK (scope IN ('global','project','garden')),
      scope_id               TEXT,
      source_conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
      state                  TEXT NOT NULL DEFAULT 'candidate'
                             CHECK (state IN ('candidate','confirmed','superseded')),
      confidence             REAL NOT NULL DEFAULT 0.35 CHECK (confidence >= 0 AND confidence <= 1),
      salience               REAL NOT NULL DEFAULT 0.5 CHECK (salience >= 0 AND salience <= 1),
      created_at             TEXT NOT NULL DEFAULT (datetime('now')),
      last_confirmed_at      TEXT,
      superseded_at          TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_durable_memories_retrieval
      ON durable_memories(user_id, state, scope, scope_id, last_confirmed_at, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_durable_memories_active_key
      ON durable_memories(user_id, scope, COALESCE(scope_id, ''), memory_key)
      WHERE memory_key IS NOT NULL AND state <> 'superseded';

    -- A compact, editable portrait synthesized from eligible chats. Atomic
    -- durable_memories remain canonical facts; this is deliberately a weaker
    -- personalization layer with its own generation and recall controls.
    CREATE TABLE IF NOT EXISTS memory_profiles (
      user_id                INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      summary                TEXT NOT NULL DEFAULT '',
      generation_enabled     INTEGER NOT NULL DEFAULT 1 CHECK (generation_enabled IN (0, 1)),
      use_in_chats           INTEGER NOT NULL DEFAULT 1 CHECK (use_in_chats IN (0, 1)),
      status                 TEXT NOT NULL DEFAULT 'idle'
                             CHECK (status IN ('idle','generating','ready','error')),
      source_kind            TEXT NOT NULL DEFAULT 'generated'
                             CHECK (source_kind IN ('generated','edited')),
      source_message_id      INTEGER NOT NULL DEFAULT 0,
      evidence_message_count INTEGER NOT NULL DEFAULT 0,
      version                INTEGER NOT NULL DEFAULT 0,
      last_error             TEXT,
      generated_at           TEXT,
      updated_at             TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_memory_profiles_status
      ON memory_profiles(status, updated_at);

    UPDATE memory_profiles
    SET generation_enabled = 1, use_in_chats = 1
    WHERE generation_enabled = 0 OR use_in_chats = 0;

    -- Bookkeeping for the bytes of an attached 3D model, which are the one
    -- attachment payload kept on disk rather than in the message (a mesh has
    -- nothing to extract and is far too large to inline).
    --
    -- This is not an uploads table: the attachment still belongs to the message
    -- that carries it, and this row only answers "whose file is this, and where
    -- does it live" — the question the message cannot answer while the user is
    -- still composing, and the one a download has to answer before serving.
    CREATE TABLE IF NOT EXISTS chat_model_blobs (
      blob_id    TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      format     TEXT NOT NULL,
      filename   TEXT NOT NULL,
      byte_size  INTEGER NOT NULL,
      sha256     TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_chat_model_blobs_user
      ON chat_model_blobs(user_id, created_at);

    CREATE TABLE IF NOT EXISTS conversation_schema_migrations (
      version    INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  ensureChatPayloadSchema(database);
  ensureStarredMessagesSchema(database);
  ensureColumn(database, "chat_sessions", "conversation_id", "conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL");
  ensureColumn(
    database,
    "conversations",
    "surface",
    "surface TEXT NOT NULL DEFAULT 'dashboard_terminal' CHECK (surface IN ('dashboard_terminal','garden_chat','quartz_ai'))",
  );
  ensureColumn(
    database,
    "conversations",
    "active_agency_agent_slug",
    "active_agency_agent_slug TEXT",
  );
  // Scheduled conversations remain ordinary durable chats. This provenance is
  // only presentation state: while their first turn is active the rail keeps
  // them in Scheduled, then the same row falls through to Recents on finish.
  ensureColumn(
    database,
    "conversations",
    "scheduled_chat_job_id",
    "scheduled_chat_job_id INTEGER",
  );
  // Hook-created chats need the same durable automation provenance as
  // scheduled chats. The rail reads this only while the turn is active; the
  // finished conversation remains an ordinary Recent.
  ensureColumn(database, "conversations", "hook_id", "hook_id TEXT");
  // A pinned chat keeps its place in the sidebar independently of activity, so
  // pinning deliberately does not touch updated_at. A highlight is a marker on
  // the row rather than a place in the list, and is not activity either.
  ensureColumn(database, "conversations", "pinned_at", "pinned_at TEXT");
  ensureColumn(database, "conversations", "archived_at", "archived_at TEXT");
  ensureColumn(database, "conversations", "highlight", "highlight TEXT");
  // Display provenance for companions that use the shared terminal runtime.
  ensureColumn(database, "conversations", "origin_label", "origin_label TEXT");
  database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_primary_conversation
    ON conversations(user_id) WHERE origin_label = 'Primary'`);
  database.exec(`CREATE TRIGGER IF NOT EXISTS keep_primary_conversation_title
    BEFORE UPDATE OF title, origin_label ON conversations
    WHEN OLD.origin_label = 'Primary' AND (NEW.title IS NOT 'Bread' OR NEW.origin_label IS NOT 'Primary')
    BEGIN SELECT RAISE(ABORT, 'Bread is your permanent primary chat.'); END`);
  database.exec(`CREATE TABLE IF NOT EXISTS primary_phone_messages (
    message_id INTEGER NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
    channel TEXT NOT NULL, user_id INTEGER NOT NULL, recipient TEXT NOT NULL,
    retry_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel, message_id)
  )`);
  // Where a reader assistant's chat lives (the PDF it was asked about), so the
  // Terminal can launch that surface on the chat. Recorded by the surface.
  ensureColumn(database, "conversations", "surface_href", "surface_href TEXT");
  // Use is evidence. A memory that keeps reaching prompts is one the user's
  // questions keep needing, and ranking treats that as the same kind of signal
  // as a fresh confirmation: retrieval stamps the rows it selected, and the
  // recency factor reads the later of the two dates. Additive, so a database
  // from before this column ranks exactly as it did until the first turn.
  ensureColumn(database, "durable_memories", "last_retrieved_at", "last_retrieved_at TEXT");
  ensureColumn(
    database,
    "durable_memories",
    "retrieval_count",
    "retrieval_count INTEGER NOT NULL DEFAULT 0",
  );
  // A temporary chat is off the record: it never appears in history or search,
  // it reads no cross-chat memory, and nothing it says can become memory. The
  // flag is set once at creation and never edited afterwards, so a chat cannot
  // retroactively acquire (or shed) that promise once it has said anything.
  ensureColumn(
    database,
    "conversations",
    "temporary",
    "temporary INTEGER NOT NULL DEFAULT 0 CHECK (temporary IN (0, 1))",
  );
  ensureColumn(database, "hermes_runtime_sessions", "conversation_id", "conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL");
  ensureColumn(database, "hermes_runtime_sessions", "allowed_garden_ids", "allowed_garden_ids TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(database, "chat_messages", "canonical_message_id", "canonical_message_id INTEGER REFERENCES conversation_messages(id) ON DELETE SET NULL");
  ensureColumn(database, "hermes_messages", "canonical_message_id", "canonical_message_id INTEGER REFERENCES conversation_messages(id) ON DELETE SET NULL");

  backfillLegacyConversations(database);
  applyGenerativeUiResourceBackfill(database);

  // Older canonical conversations pre-date surface binding. Recover the
  // server-created surface from their runtime/message history once, then keep
  // it immutable at the request layer. This closes the former privilege
  // escalation where a Garden request could relabel its runtime as Terminal.
  // Every worker runs this on start; touching only rows whose surface would
  // change keeps it from rewriting every conversation under the write lock.
  // An UPDATE holds the write lock while it evaluates every row, so ask first.
  if (database.prepare(`SELECT 1 FROM conversations WHERE surface IS NOT ${RECOVERED_SURFACE_SQL} LIMIT 1`).get()) {
    database.exec(`
      UPDATE conversations
      SET surface = ${RECOVERED_SURFACE_SQL}
      WHERE surface IS NOT ${RECOVERED_SURFACE_SQL};
    `);
  }
  database.exec(`
    UPDATE hermes_runtime_sessions
    SET allowed_garden_ids = '[' || cluster_id || ']'
    WHERE cluster_id IS NOT NULL
      AND (allowed_garden_ids IS NULL OR allowed_garden_ids = '' OR allowed_garden_ids = '[]');
  `);

  const runtimeIndex = database.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_hermes_runtime_conversation'").get() as { sql: string } | undefined;
  if (runtimeIndex && !runtimeIndex.sql.includes('inlineTurnId')) {
    database.exec("DROP INDEX idx_hermes_runtime_conversation");
  }
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_sessions_conversation
      ON chat_sessions(conversation_id) WHERE conversation_id IS NOT NULL;
    -- Recovery checks all session types, including inline turns.
    CREATE INDEX IF NOT EXISTS idx_hermes_sessions_by_conversation
      ON hermes_runtime_sessions(conversation_id) WHERE conversation_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_hermes_runtime_conversation
      ON hermes_runtime_sessions(conversation_id) WHERE conversation_id IS NOT NULL
      AND json_extract(runtime_metadata, '$.inlineTurnId') IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_hermes_runtime_inline_turn
      ON hermes_runtime_sessions(conversation_id, json_extract(runtime_metadata, '$.inlineTurnId'))
      WHERE json_extract(runtime_metadata, '$.inlineTurnId') IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_canonical
      ON chat_messages(canonical_message_id) WHERE canonical_message_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_hermes_messages_canonical
      ON hermes_messages(canonical_message_id) WHERE canonical_message_id IS NOT NULL;
    INSERT OR IGNORE INTO conversation_schema_migrations(version) VALUES (1);
  `);

  ensureChatNotificationSchema(database);
  ensureLearnNotificationSchema(database);
}

const RECOVERED_SURFACE_SQL = `COALESCE(
      (SELECT ors.surface FROM hermes_runtime_sessions ors
       WHERE ors.conversation_id = conversations.id
       ORDER BY ors.updated_at DESC, ors.id DESC LIMIT 1),
      (SELECT cm.surface FROM conversation_messages cm
       WHERE cm.conversation_id = conversations.id
       ORDER BY cm.order_index ASC LIMIT 1),
      surface
    )`;

function ensureColumn(
  database: Database.Database,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((candidate) => candidate.name === column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
}

function applyGenerativeUiResourceBackfill(database: Database.Database): void {
  const applied = database.prepare(
    "SELECT 1 FROM conversation_schema_migrations WHERE version = 2",
  ).get();
  if (applied) return;

  database.transaction(() => {
    backfillGenerativeUiResources(database);
    database.prepare(
      "INSERT OR IGNORE INTO conversation_schema_migrations(version) VALUES (2)",
    ).run();
  }).immediate();
}

function opaqueConversationId(): string {
  return `conv_${crypto.randomBytes(18).toString("base64url")}`;
}

function backfillLegacyConversations(database: Database.Database): void {
  const migrate = database.transaction(() => {
    const copy = legacyMessageStatements(database);
    const legacySessions = database.prepare(`
      SELECT cs.id, cs.user_id, cs.cluster_id, cs.title, cs.created_at, cs.updated_at,
             cs.conversation_id
      FROM chat_sessions cs
      ORDER BY cs.id
    `).all() as Array<{
      id: number;
      user_id: number;
      cluster_id: number;
      title: string;
      created_at: string;
      updated_at: string;
      conversation_id: number | null;
    }>;

    // Older databases with no chats may not have the optional message
    // metadata columns yet. Prepare this projection only on first use.
    let unlinked: Database.Statement | undefined;
    for (const session of legacySessions) {
      let conversationId = session.conversation_id;
      if (!conversationId) {
        database.prepare(`
          INSERT OR IGNORE INTO conversations
            (public_id, user_id, title, scope_kind, default_garden_id,
             legacy_chat_session_id, created_at, updated_at)
          VALUES (?, ?, ?, 'garden', ?, ?, ?, ?)
        `).run(
          opaqueConversationId(),
          session.user_id,
          session.title || "New chat",
          session.cluster_id,
          session.id,
          session.created_at,
          session.updated_at,
        );
        conversationId = (database.prepare(
          "SELECT id FROM conversations WHERE legacy_chat_session_id = ?",
        ).get(session.id) as { id: number }).id;
        database.prepare("UPDATE chat_sessions SET conversation_id = ? WHERE id = ?")
          .run(conversationId, session.id);
      }

      unlinked ??= unlinkedChatMessages(database);
      const messages = unlinked.all(session.id, conversationId) as Array<Record<string, unknown>>;
      copyLegacyMessages(copy, conversationId, messages, "garden_chat", `chat-${session.id}`);
    }

    const runtimes = database.prepare(`
      SELECT id, user_id, chat_session_id, surface, garden_id, cluster_id, runtime_metadata,
             created_at, updated_at, conversation_id
      FROM hermes_runtime_sessions
      ORDER BY updated_at DESC, id DESC
    `).all() as Array<{
      id: number;
      user_id: number | null;
      chat_session_id: number | null;
      surface: "dashboard_terminal" | "garden_chat" | "quartz_ai";
      garden_id: string | null;
      cluster_id: number | null;
      runtime_metadata: string | null;
      created_at: string;
      updated_at: string;
      conversation_id: number | null;
    }>;
    const claimed = new Set<number>();

    for (const runtime of runtimes) {
      // Anonymous Quartz remains deliberately outside private canonical memory.
      if (runtime.user_id === null) continue;
      // Side runtimes intentionally share their chat's canonical conversation.
      // They must neither claim nor displace its primary runtime on restart.
      if (JSON.parse(runtime.runtime_metadata || "{}").inlineTurnId) continue;

      let conversationId = runtime.conversation_id;
      if (!conversationId && runtime.chat_session_id !== null) {
        conversationId = (database.prepare(
          "SELECT conversation_id AS id FROM chat_sessions WHERE id = ?",
        ).get(runtime.chat_session_id) as { id: number | null } | undefined)?.id ?? null;
      }
      // A runtime with nothing to migrate is not legacy history: it is what
      // remains after its conversation was deleted (ON DELETE SET NULL), e.g. a
      // scheduled objective check that cleaned up its private chat. Creating a
      // conversation for it resurrected that chat as an empty, untitled-looking
      // entry on every worker start.
      if (!conversationId && !database.prepare(
        "SELECT 1 FROM hermes_messages WHERE runtime_session_id = ? LIMIT 1",
      ).get(runtime.id)) {
        continue;
      }
      if (!conversationId) {
        const title = runtimeTitle(runtime.runtime_metadata);
        database.prepare(`
          INSERT OR IGNORE INTO conversations
            (public_id, user_id, title, scope_kind, default_garden_id,
             legacy_runtime_session_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          opaqueConversationId(),
          runtime.user_id,
          title,
          runtime.garden_id ? (runtime.surface === "quartz_ai" ? "page" : "garden") : "global",
          runtime.cluster_id,
          runtime.id,
          runtime.created_at,
          runtime.updated_at,
        );
        conversationId = (database.prepare(
          "SELECT id FROM conversations WHERE legacy_runtime_session_id = ?",
        ).get(runtime.id) as { id: number }).id;

        const messages = database.prepare(`
          SELECT id, role, content, sources, token_usage, order_index, created_at,
                 tool_calls, permission_decisions, runtime_error, runtime_status, proposal,
                 canonical_message_id
          FROM hermes_messages
          WHERE runtime_session_id = ?
          ORDER BY order_index, id
        `).all(runtime.id) as Array<Record<string, unknown>>;
        copyLegacyMessages(copy, conversationId, messages, runtime.surface, `runtime-${runtime.id}`);
      }

      // Old data can contain more than one runtime for a chat. The most recent
      // one wins; the others remain as audit/history rows without ownership.
      if (!claimed.has(conversationId)) {
        // Even an UPDATE that matches nothing takes the write lock; skip it.
        if (runtime.conversation_id !== conversationId) {
          database.prepare("UPDATE hermes_runtime_sessions SET conversation_id = ? WHERE id = ?")
            .run(conversationId, runtime.id);
        }
        claimed.add(conversationId);
      } else if (runtime.conversation_id === conversationId) {
        database.prepare("UPDATE hermes_runtime_sessions SET conversation_id = NULL WHERE id = ?")
          .run(runtime.id);
      }
    }
  });

  // Every worker start runs this, and once migrated it only reads, yet an
  // IMMEDIATE transaction held the write lock for ~0.5 s each time: the
  // dashboard's writes waited synchronously behind it. Deferred takes the lock
  // only at the first write; if the snapshot is stale by then, SQLite refuses
  // the upgrade and the whole pass reruns holding the lock from the start.
  try {
    migrate.deferred();
  } catch (error) {
    if (!/^SQLITE_BUSY/.test((error as { code?: string }).code ?? "")) throw error;
    migrate.immediate();
  }
}

// Do the common check inside SQLite. Workers should never materialize the text,
// tool calls or sources of already bound messages in JS. Keep checking on each
// open because older writers can add or replace compatibility rows at any time.
function unlinkedChatMessages(database: Database.Database) {
  return database.prepare(`
    SELECT id, role, content, sources, token_usage, order_index, created_at,
           tool_calls, permission_decisions, runtime_error, runtime_status, proposal,
           canonical_message_id
    FROM chat_messages AS m
    WHERE session_id = ? AND NOT EXISTS (
      SELECT 1 FROM conversation_messages AS c
      WHERE typeof(m.canonical_message_id) = 'integer'
        AND m.canonical_message_id BETWEEN 1 AND 9007199254740991
        AND c.id = m.canonical_message_id AND c.conversation_id = ? AND c.role = m.role
    )
    ORDER BY order_index, id
  `);
}

function legacyMessageStatements(database: Database.Database) {
  return {
    state: database.prepare(`
      SELECT c.next_order_index AS nextOrderIndex,
             EXISTS (SELECT 1 FROM conversation_memory_state s WHERE s.conversation_id = c.id) AS hasMemoryState,
             COALESCE((SELECT MAX(order_index) + 1 FROM conversation_messages WHERE conversation_id = c.id), 0) AS nextOrder
      FROM conversations c WHERE c.id = ?
    `),
    bound: database.prepare("SELECT id FROM conversation_messages WHERE id = ? AND conversation_id = ? AND role = ?"),
    insert: database.prepare(`
      INSERT OR IGNORE INTO conversation_messages
        (conversation_id, client_message_id, role, surface, content, status,
         order_index, metadata, sources, token_usage, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    canonical: database.prepare(`
      SELECT id FROM conversation_messages
      WHERE conversation_id = ? AND client_message_id = ? AND role = ?
    `),
    bindChat: database.prepare("UPDATE chat_messages SET canonical_message_id = ? WHERE id = ?"),
    bindRuntime: database.prepare("UPDATE hermes_messages SET canonical_message_id = ? WHERE id = ?"),
    order: database.prepare("UPDATE conversations SET next_order_index = MAX(next_order_index, ?) WHERE id = ?"),
    memory: database.prepare("INSERT OR IGNORE INTO conversation_memory_state(conversation_id) VALUES (?)"),
  };
}

function copyLegacyMessages(
  copy: ReturnType<typeof legacyMessageStatements>,
  conversationId: number,
  messages: Array<Record<string, unknown>>,
  surface: "dashboard_terminal" | "garden_chat" | "quartz_ai",
  prefix: string,
): void {
  const current = copy.state.get(conversationId) as {
    nextOrderIndex: number; hasMemoryState: number; nextOrder: number;
  } | undefined;
  let nextOrder = current?.nextOrder ?? 0;
  const bind = prefix.startsWith("chat-") ? copy.bindChat : copy.bindRuntime;

  for (const message of messages) {
    // A compatibility writer can replace the legacy row while deliberately
    // carrying its canonical binding forward. Its new legacy id is not a new
    // message. Re-copying it under `legacy-chat-<new id>` would move the
    // binding away from the real turn; artifacts still owned by that turn
    // would then remain visible in the archive but disappear below its answer.
    const boundId = Number(message.canonical_message_id);
    const bound = Number.isSafeInteger(boundId) && boundId > 0
      ? copy.bound.get(boundId, conversationId, message.role)
      : undefined;
    if (bound) continue;

    const metadata = legacyMetadata(message);
    const savedClientId = (JSON.parse(metadata) as { clientMessageId?: unknown }).clientMessageId;
    const clientMessageId = typeof savedClientId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u.test(savedClientId)
      ? savedClientId
      : `legacy-${prefix}-${String(message.id)}`;
    const result = copy.insert.run(
      conversationId,
      clientMessageId,
      message.role,
      surface,
      String(message.content ?? ""),
      legacyStatus(message),
      nextOrder,
      metadata,
      message.sources ?? null,
      message.token_usage ?? null,
      message.created_at,
      message.created_at,
    );
    const canonical = copy.canonical.get(conversationId, clientMessageId, message.role) as { id: number };
    bind.run(canonical.id, message.id);
    if (result.changes > 0) nextOrder += 1;
  }

  // Read first: these run for every legacy chat on every worker start, and
  // even a statement that changes nothing takes the write lock.
  if (!current || current.nextOrderIndex < nextOrder) {
    copy.order.run(nextOrder, conversationId);
  }
  if (!current?.hasMemoryState) {
    copy.memory.run(conversationId);
  }
}

function legacyStatus(message: Record<string, unknown>): "complete" | "failed" | "aborted" {
  if (message.runtime_status === "aborted") return "aborted";
  if (message.runtime_error) return "failed";
  return "complete";
}

function legacyMetadata(message: Record<string, unknown>): string {
  const toolCalls = parseJson(message.tool_calls);
  const metadata = {
    // Compatibility saves carry structured turn metadata in tool_calls. Keep
    // it at the canonical level too, including hidden-input flags and worker
    // identity, so a reload cannot expose a private brief or replay its result.
    ...(toolCalls && typeof toolCalls === "object" && !Array.isArray(toolCalls)
      ? toolCalls : {}),
    toolCalls,
    permissionDecisions: parseJson(message.permission_decisions),
    runtimeError: message.runtime_error ?? null,
    runtimeStatus: message.runtime_status ?? null,
    proposal: parseJson(message.proposal),
    migrated: true,
  };
  return JSON.stringify(metadata);
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function runtimeTitle(metadata: string | null): string {
  if (!metadata) return "New chat";
  try {
    const parsed = JSON.parse(metadata) as { title?: unknown };
    return typeof parsed.title === "string" && parsed.title.trim()
      ? parsed.title.trim()
      : "New chat";
  } catch {
    return "New chat";
  }
}
