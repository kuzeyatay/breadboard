import type Database from "better-sqlite3";
import db from "../db.ts";
import { selectionClientId } from "./inline-questions.ts";
import { isSensitiveMemoryText } from "./memory-privacy.ts";
import { normalizeChatTextSelectionReference, type AskHereThreadLevel } from "../chat-text-selection.ts";
import {
  ConversationStoreError,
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
  // PDF and web highlights can carry a URL, a short page key or an encoded
  // document path. None is a missing chat UUID. Keep the selection usable.
  if (!sourceMessageId || /^(?:pdf|web|quartz):/.test(sourceMessageId)) return null;
  const byId = /^msg_([0-9]+)$/.exec(sourceMessageId);
  if (byId && !Number.isSafeInteger(Number(byId[1]))) return null;
  try {
    const message = byId
      ? getConversationMessageById(Number(byId[1]), database)
      : getConversationMessageByClientId(conversationId, selectionClientId(sourceMessageId), "assistant", database);
    return message && message.conversation_id === conversationId && message.role === "assistant" ? message : null;
  } catch (error) {
    if (error instanceof ConversationStoreError && error.code === "invalid_client_message_id") return null;
    throw error;
  }
}

/** A long series of highlights can push their common answer outside the
 * recent window. Recover just that completed pair for local matching. Never
 * append it to the transcript sent to the model. */
export function withSelectionPair(
  messages: readonly ConversationMessageRow[],
  conversationId: number,
  before: number,
  source: string,
  database: Database.Database = db,
): readonly ConversationMessageRow[] {
  if (!source || /^(?:pdf|web|quartz):/.test(source)) return messages;
  const client = selectionClientId(source);
  try {
    const answer = messages.find(row => row.role === "assistant" && row.conversation_id === conversationId &&
      (source === `msg_${row.id}` || client === row.client_message_id))
      ?? selectionSourceAnswer(conversationId,source,database);
    if (!answer || answer.order_index >= before || answer.status !== "complete" ||
        answer.client_message_id.startsWith("recovery:")) return messages;
    const owner = (row: ConversationMessageRow) => row.role === "user" &&
      row.conversation_id === conversationId && row.client_message_id === answer.client_message_id;
    const user = messages.find(owner) ?? getConversationMessageByClientId(conversationId, answer.client_message_id, "user", database);
    if (!user || !owner(user) || user.status !== "complete" || user.order_index >= answer.order_index) return messages;
    const missing = [user, answer].filter(m => !messages.includes(m));
    if (!missing.length) return messages;
    for (const row of [user, answer]) {
      const meta = JSON.parse(row.metadata ?? "{}");
      if (!meta || meta.personalContextAllowed === false || meta.internalAgentContinuation || meta.goalContinuation ||
        meta.chatCoordination || meta.scheduledChatReceipt || meta.delegatedAgentRun ||
        isSensitiveMemoryText(row.content)) return messages;
    }
    return [...missing, ...messages].sort((a,b) => a.order_index-b.order_index);
  } catch {
    // A missing/deleted parent must not make the highlighted passage unusable.
    return messages;
  }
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
