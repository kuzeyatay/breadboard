import db from "../db.ts";

/**
 * Progress a running turn has already shown: the Thinking text, its progress
 * notes and the tool calls drawn inline under it.
 */
export interface SavedAssistantProgress {
  reasoning: string;
  progressNotes: string[];
  toolCalls: Array<Record<string, unknown>>;
}

type ProgressDatabase = Pick<typeof db, "prepare" | "transaction">;
const writers = new WeakMap<ProgressDatabase, ReturnType<typeof progressWriter>>();

// Keep the two statements with their connection, never with a particular run.
// A late checkpoint must not update a completed response or a different chat.
function progressWriter(database: ProgressDatabase) {
  const update = database.prepare(`
    UPDATE conversation_messages
    SET metadata = json_patch(COALESCE((SELECT metadata FROM conversation_message_reads WHERE id=conversation_messages.id), '{}'), ?), updated_at = datetime('now')
    WHERE conversation_id = ? AND client_message_id = ?
      AND role = 'assistant' AND status = 'pending'
    RETURNING id
  `);
  let legacy: import("better-sqlite3").Statement<[string, number]> | undefined;
  return database.transaction((conversationId: number, clientMessageId: string, patch: string, legacyPatch: string) => {
    const row = update.get(patch, conversationId, clientMessageId) as { id: number } | undefined;
    if (!row) return;
    // Keep the Garden mirror in the same transaction. An older installation
    // with no pending message need not have the mirror columns yet.
    legacy ??= database.prepare<[string, number]>(`
      UPDATE chat_messages
      SET tool_calls = json_patch(COALESCE(tool_calls, '{}'), ?)
      WHERE canonical_message_id = ? AND role = 'assistant'
    `);
    legacy.run(legacyPatch, row.id);
  }).immediate;
}

/** Keep the Thinking disclosure available to viewers restoring a running turn. */
export function persistAssistantProgress(input: {
  conversationId: number;
  clientMessageId: string;
  reasoning?: string;
  /** A label accompanying the same thinking update, on the canonical row. */
  activityLabel?: string;
  progressNotes?: readonly string[];
  /**
   * Inline tool rows. Saved with the rest so a turn whose pump is replaced
   * (Breadboard restarted, or the dashboard was stopped under memory pressure)
   * keeps every tool it already ran instead of finishing with an empty list.
   */
  toolCalls?: ReadonlyArray<Record<string, unknown>>;
}, database: ProgressDatabase = db): void {
  const { reasoning, progressNotes, toolCalls, activityLabel } = input;
  if (reasoning === undefined && progressNotes === undefined && toolCalls === undefined) return;
  let write = writers.get(database);
  if (!write) {
    write = progressWriter(database);
    writers.set(database, write);
  }
  const patch = JSON.stringify({ reasoning, progressNotes, toolCalls, activityLabel });
  // The legacy row uses "calls" and has no activity label.
  const legacyPatch = toolCalls === undefined && activityLabel === undefined
    ? patch
    : JSON.stringify({ reasoning, progressNotes, calls: toolCalls });
  write(input.conversationId, input.clientMessageId, patch, legacyPatch);
}

/**
 * What a still-pending answer already showed, for a pump that takes over its
 * run. Without this the new pump started from nothing: its first event
 * overwrote the saved notes with its own short list, and its final write
 * replaced every tool the turn had run with an empty one.
 */
export function readSavedAssistantProgress(input: {
  conversationId: number;
  clientMessageId: string;
}, database: Pick<typeof db, "prepare"> = db): SavedAssistantProgress | null {
  const row = database.prepare(`
    SELECT metadata FROM conversation_message_reads
    WHERE conversation_id = ? AND client_message_id = ?
      AND role = 'assistant' AND status = 'pending'
    ORDER BY id DESC LIMIT 1
  `).get(input.conversationId, input.clientMessageId) as { metadata: string | null } | undefined;
  if (!row?.metadata) return null;
  let value: unknown;
  try { value = JSON.parse(row.metadata); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const metadata = value as Record<string, unknown>;
  const reasoning = typeof metadata.reasoning === "string" ? metadata.reasoning : "";
  const progressNotes = Array.isArray(metadata.progressNotes)
    ? metadata.progressNotes.filter((note): note is string => typeof note === "string" && Boolean(note.trim()))
    : [];
  const toolCalls = Array.isArray(metadata.toolCalls)
    ? metadata.toolCalls.filter((call): call is Record<string, unknown> =>
      Boolean(call) && typeof call === "object" && !Array.isArray(call) &&
      typeof (call as { toolCallId?: unknown }).toolCallId === "string")
    : [];
  if (!reasoning && progressNotes.length === 0 && toolCalls.length === 0) return null;
  return { reasoning, progressNotes, toolCalls };
}
