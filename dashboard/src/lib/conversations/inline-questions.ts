import { normalizeChatTextSelectionReference } from "../chat-text-selection.ts";
import type { ConversationMessageRow } from "./store.ts";
import { isSensitiveMemoryText } from "./memory-privacy.ts";

/** Garden wraps the same client id that Terminal stores directly. */
export function selectionClientId(source: string): string {
  return /^client:(.+):assistant$/.exec(source)?.[1] ?? source;
}

/**
 * Follow highlighted answers, never the last N questions in the chat.
 * The first question can point to an external passage with no parent answer.
 * Stay inside the existing history window, even for long or malformed chains.
 */
export function inlineQuestionTrail(
  messages: readonly ConversationMessageRow[],
  conversationId: number,
  before: number,
  source: string,
) {
  const prior = messages.filter(row => row.conversation_id === conversationId && row.order_index < before);
  const questions: string[] = [];
  let passage: string | undefined;
  let nearby: { before?: string; after?: string } | undefined;
  let firstHighlight: string | undefined;
  while (source && questions.length < 10) {
    const clientId = selectionClientId(source);
    const byId = /^msg_\d+$/.test(source);
    const answer = prior.find(row => row.role === "assistant" && row.order_index < before &&
      (byId ? source === `msg_${row.id}` : row.client_message_id === clientId));
    if (!answer || answer.status !== "complete") break;
    const user = prior.find(row => row.role === "user" && row.client_message_id === answer.client_message_id
      && row.order_index < answer.order_index);
    if (!user?.content.trim() || user.status !== "complete") break;
    try {
      const meta = JSON.parse(user.metadata ?? "{}");
      if (meta.internalAgentContinuation || meta.goalContinuation || meta.chatCoordination ||
        meta.scheduledChatReceipt || meta.delegatedAgentRun) break;
      questions.unshift(user.content);
      const selection = normalizeChatTextSelectionReference(meta.textSelection);
      if (selection?.mode === "inline") firstHighlight = selection.quote;
      passage = selection?.mode === "inline" && /^(?:web|pdf|quartz):/.test(selection.sourceMessageId)
        ? selection.quote : undefined;
      nearby = passage && selection && (selection.prefix || selection.suffix) &&
        (meta.personalContextAllowed == null || meta.personalContextAllowed === true || meta.personalContextAllowed === 1) &&
        !isSensitiveMemoryText([selection.prefix, passage, selection.suffix].join(" "))
        ? { before: selection.prefix, after: selection.suffix } : undefined;
      if (selection?.mode !== "inline") break;
      source = selection.sourceMessageId;
      before = user.order_index;
    } catch {
      break;
    }
  }
  return {
    questions,
    // Reserve one of the three Garden restatement slots for the original subject.
    recall: questions.length > 3 ? [questions[0], ...questions.slice(-2)] : questions,
    // When a page condition sits just outside the highlight it can
    // matter on the very first follow-up, even a one-word "why?".
    anchor: questions.length ? {
      question: questions[0],
      passage: nearby || questions.length > 1 ? passage ?? firstHighlight : undefined,
      ...(nearby ? { nearby } : {}),
    } : undefined,
  };
}
