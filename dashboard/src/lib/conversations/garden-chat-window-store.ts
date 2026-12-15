import type Database from "better-sqlite3";
import { chatStamp, type GardenWindow, windowAnchor, windowBounds, WINDOW_ROW_CHARS, WINDOW_ROWS } from "./garden-chat-window.ts";

// Rich, delegated, edited and branching answers require the ordinary decoder
// and its full context. Start with plain, complete exchanges only.
const plainFields = new Set(["clientMessageId", "responseDurationMs", "responseCompletedAt"]);
export function plainMetadata(raw: string | null) {
  if (!raw) return true;
  try {
    const data = JSON.parse(raw);
    return data !== null && typeof data === "object" && !Array.isArray(data) &&
      Object.keys(data).every(name => plainFields.has(name));
  } catch { return false; }
}

// A poll only needs the latest nonblank answer. Find its primary key by
// walking the (session_id, order_index) index backwards before reading sizes.
// A duplicate order in older imported histories must retain the old query's
// tie behavior, so leave that batch to the original full ranking.
export function indexedAssistantVersions(db: Database.Database, ids: readonly number[]) {
  const result = new Map<number, string>();
  if (!ids.length) return result;
  const rows = db.prepare(`
    WITH requested(session) AS (VALUES ${ids.map(() => "(?)").join(",")})
    SELECT m.session_id, m.created_at, m.order_index, LENGTH(m.content), LENGTH(COALESCE(m.tool_calls, '')),
           COALESCE(m.runtime_status, ''), m.runtime_error IS NOT NULL,
           EXISTS (SELECT 1 FROM chat_messages other
                   WHERE other.session_id = m.session_id AND other.order_index = m.order_index AND other.id <> m.id)
    FROM requested r
    JOIN chat_messages m ON m.id = (
      SELECT id FROM chat_messages WHERE session_id = r.session AND role = 'assistant' AND TRIM(content) <> ''
      ORDER BY order_index DESC LIMIT 1
    )
  `).raw().all(...ids) as [number, string, number, number, number, string, number, number][];
  for (const [id, created, index, length, tools, status, error, tied] of rows) {
    if (tied) return null;
    result.set(id, [created, index, length, tools, status, error].join(":"));
  }
  return result;
}

export function readGardenWindow(db: Database.Database, viewer: number, garden: number,
  thread: number, at: string, revision: string): GardenWindow | null {
  const anchor = windowAnchor(at);
  if (!anchor || !Number.isSafeInteger(thread) || thread <= 0 ||
      !revision.startsWith(`chat:${viewer}:${garden}:`) || revision.length > 192) return null;
  return db.transaction((): GardenWindow | null => {
    // All reads share the same SQLite snapshot, starting with the owner and
    // canonical conversation binding. Never issue writes or settle agent work.
    const chat = db.prepare(`
      SELECT cs.updated_at, c.id AS cid, c.public_id AS publicId,
        (SELECT COUNT(*) FROM chat_messages WHERE session_id = cs.id) AS total
      FROM chat_sessions cs
      JOIN clusters g ON g.id = cs.cluster_id AND g.user_id = cs.user_id
      JOIN conversations c ON c.id = cs.conversation_id AND c.user_id = cs.user_id
        AND c.legacy_chat_session_id = cs.id AND c.default_garden_id = cs.cluster_id
      WHERE cs.id = ? AND cs.cluster_id = ? AND cs.user_id = ?
        AND g.visibility = 'private' AND cs.history_surface = 'garden_chat' AND cs.page_key = ''
        AND c.surface = 'garden_chat' AND c.temporary = 0 AND c.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM conversation_messages m
          WHERE m.conversation_id = c.id AND m.status = 'pending')
        AND NOT EXISTS (SELECT 1 FROM hermes_runtime_sessions rs JOIN hermes_runs r ON r.runtime_session_id = rs.id
          WHERE rs.chat_session_id = cs.id AND r.status = 'active')
    `).get(thread, garden, viewer) as { updated_at: string; cid: number; publicId: string; total: number } | undefined;
    if (!chat) return null;
    const bounds = windowBounds(anchor, chat.total);
    if (!bounds) return null;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'garden_response_branches'").get() &&
        db.prepare("SELECT 1 FROM garden_response_branches WHERE session_id = ? LIMIT 1").get(thread)) return null;
    const versions = indexedAssistantVersions(db, [thread]);
    if (!versions || chatStamp(viewer, garden, chat.updated_at, versions.get(thread), chat.total) !== revision) return null;

    // Apply the window before joining. A missing or mismatched canonical row
    // invalidates the entire slice instead of shifting its visible indices.
    const entries = db.prepare(`
      SELECT m.canonical_message_id AS id, m.role, m.content, m.tool_calls AS metadata
      FROM (SELECT * FROM chat_messages WHERE session_id = ?
            ORDER BY order_index LIMIT ? OFFSET ?) m
      JOIN conversation_messages c ON c.id = m.canonical_message_id AND c.conversation_id = ?
        AND c.role = m.role AND c.status = 'complete' AND c.content = m.content
      WHERE m.runtime_error IS NULL AND (m.runtime_status IS NULL OR m.runtime_status = 'complete')
        AND m.role IN ('user', 'assistant')
        AND NOT EXISTS (SELECT 1 FROM chat_messages other
          WHERE other.session_id = m.session_id AND other.order_index = m.order_index AND other.id <> m.id)
        AND LENGTH(m.content) BETWEEN 1 AND ? AND LENGTH(COALESCE(m.tool_calls, '')) <= 1024
        AND COALESCE(m.sources, '') IN ('', '[]') AND c.client_message_id NOT LIKE 'goal:%'
      ORDER BY m.order_index
    `).all(thread, WINDOW_ROWS, bounds.first, chat.cid, WINDOW_ROW_CHARS) as {
      id: number; role: "user" | "assistant"; content: string; metadata: string | null;
    }[];
    if (entries.length !== WINDOW_ROWS || `msg_${entries[bounds.index - bounds.first].id}` !== anchor.id ||
        entries.some(row => !plainMetadata(row.metadata) || !row.content.trim() ||
          row.content.length > WINDOW_ROW_CHARS || /<|!\[|^\s*\/|\x60\x60\x60|~~~/.test(row.content))) return null;
    return {
      viewer, garden, thread, conversationId: chat.publicId, revision, first: bounds.first, total: chat.total,
      rows: entries.map(({ id, role, content }) => ({ id: `msg_${id}`, role, content })),
    };
  })();
}
