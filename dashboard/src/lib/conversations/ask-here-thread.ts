import type Database from "better-sqlite3";
import db from "../db.ts";
import { selectionClientId } from "./inline-questions.ts";
import { normalizeChatTextSelectionReference, type AskHereThreadLevel } from "../chat-text-selection.ts";
import {
  getConversationMessageByClientId,
  getConversationMessageById,
  type ConversationMessageRow,
} from "./store.ts";

/** How far up a chain of Ask here questions the context reaches. */
export const ASK_HERE_THREAD_DEPTH = 4;

function selectionOf(message: ConversationMessageRow) {
  try {
    const metadata: unknown = JSON.parse(message.metadata ?? "{}");
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
    const selection = normalizeChatTextSelectionReference((metadata as Record<string, unknown>).textSelection);
    return selection?.mode === "inline" ? selection : null;
  } catch {
    return null;
  }
}

/** The assistant message a selection's sourceMessageId names, in this conversation only. */
export function selectionSourceAnswer(
  conversationId: number,
  sourceMessageId: string,
  database: Database.Database = db,
): ConversationMessageRow | null {
  const byId = /^msg_([0-9]+)$/.exec(sourceMessageId);
  const message = byId
    ? getConversationMessageById(Number(byId[1]), database)
    : getConversationMessageByClientId(conversationId, selectionClientId(sourceMessageId), "assistant", database);
  return message && message.conversation_id === conversationId && message.role === "assistant" ? message : null;
}

/**
 * The levels above a nested Ask here question, outermost first.
 *
 * An Ask here answer can itself be highlighted, so a side thread nests: the
 * original response, a question about part of it, a question about part of
 * that answer, and so on. The turn only names the answer it was asked on, so
 * without the levels above it the model could not tell which message "the
 * original proof" was (2026-12-05: it asked the user to paste lines that were
 * in the proof two levels up). Read from the store rather than the recent
 * history window, which a long side thread outgrows.
 */
export function askHereThread(
  conversationId: number,
  sourceMessageId: string,
  database: Database.Database = db,
): AskHereThreadLevel[] {
  const levels: AskHereThreadLevel[] = [];
  const seen = new Set<number>();
  let current = selectionSourceAnswer(conversationId, sourceMessageId, database);
  while (current && levels.length < ASK_HERE_THREAD_DEPTH && !seen.has(current.id)) {
    seen.add(current.id);
    const selection = selectionOf(current);
    if (!selection) break;
    const parent = selectionSourceAnswer(conversationId, selection.sourceMessageId, database);
    if (!parent) break;
    const question = getConversationMessageByClientId(conversationId, current.client_message_id, "user", database);
    levels.unshift({ response: parent.content, highlightedText: selection.quote, question: question?.content ?? "" });
    current = parent;
  }
  return levels;
}
