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

/** Keep the Thinking disclosure available to viewers restoring a running turn. */
export function persistAssistantProgress(input: {
  conversationId: number;
  clientMessageId: string;
  reasoning?: string;
  progressNotes?: readonly string[];
  /**
   * Inline tool rows. Saved with the rest so a turn whose pump is replaced
   * (Breadboard restarted, or the dashboard was stopped under memory pressure)
   * keeps every tool it already ran instead of finishing with an empty list.
   */
  toolCalls?: ReadonlyArray<Record<string, unknown>>;
}, database: Pick<typeof db, "prepare" | "transaction"> = db): void {
  const metadata = {
    ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
    ...(input.progressNotes !== undefined ? { progressNotes: input.progressNotes } : {}),
    ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
  };
  if (Object.keys(metadata).length === 0) return;
  // Only the pending assistant owns these updates. Late events must not alter
  // a completed/stopped response, its user message, or another concurrent turn.
  const patch = JSON.stringify(metadata);
  database.transaction(() => {
    const updated = database.prepare(`
      UPDATE conversation_messages
      SET metadata = json_patch(COALESCE((SELECT metadata FROM conversation_message_reads WHERE id=conversation_messages.id), '{}'), ?), updated_at = datetime('now')
      WHERE conversation_id = ? AND client_message_id = ?
        AND role = 'assistant' AND status = 'pending'
      RETURNING id
    `).get(patch, input.conversationId, input.clientMessageId) as { id: number } | undefined;
    if (!updated) return;

    // Garden tabs restore from chat_messages. Keep its progress in step with
    // the canonical row while the run is active, not just at finalization.
    // The shared transaction prevents a late checkpoint racing completion.
    // Their tool rows live under `calls`, not `toolCalls`.
    const { toolCalls, ...rest } = metadata;
    const legacyPatch = JSON.stringify({ ...rest, ...(toolCalls !== undefined ? { calls: toolCalls } : {}) });
    database.prepare(`
      UPDATE chat_messages
      SET tool_calls = json_patch(COALESCE(tool_calls, '{}'), ?)
      WHERE canonical_message_id = ? AND role = 'assistant'
    `).run(legacyPatch, updated.id);
  }).immediate();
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
