import { ownerEventMessageId } from "../messaging/event-id.ts";
import type Database from "better-sqlite3";
import db from "../db.ts";
import { listPendingQuestionNotifications } from "../chat-notifications/questions.ts";
import { typedByOwner } from "../initiative/gate.ts";
import { FollowupError } from "../initiative/followups.ts";
import { getConversationMessageByClientId } from "./store.ts";
import { PRIMARY_ORIGIN_LABEL } from "./origin-label.ts";

/** Match the actual receipt in Bread, including questions still waiting after
 * the owner has read the notification card elsewhere. */
export function deliveredPrimaryQuestions(userId: number, conversationId: number, before: number, database = db) {
  const receipt = database.prepare(`SELECT 1 FROM conversation_messages m JOIN conversations c ON c.id=m.conversation_id
    WHERE c.user_id=? AND c.id=? AND c.origin_label=? AND m.client_message_id=? AND m.role='assistant' AND m.order_index<?`);
  return listPendingQuestionNotifications(database, userId, true).filter(notice => {
    return !!receipt.get(userId, conversationId, PRIMARY_ORIGIN_LABEL, ownerEventMessageId(`notice:${notice.id}`), before);
  });
}

export function primaryOwnerReply(conversationId: number, clientMessageId: string, database = db) {
  const message = clientMessageId ? getConversationMessageByClientId(conversationId, clientMessageId, "user", database) : null;
  let metadata;
  try { metadata = message?.metadata ? JSON.parse(message.metadata) ?? {} : {}; }
  catch { throw new FollowupError("owner_answer_required", "This action needs a reply from the owner in Bread."); }
  if (!message?.content.trim() || !typedByOwner(clientMessageId) || metadata.internalAgentContinuation ||
      metadata.goalContinuation || metadata.chatCoordination || metadata.scheduledChatReceipt || metadata.delegatedAgentRun) {
    throw new FollowupError("owner_answer_required", "This action needs a reply from the owner in Bread.");
  }
  return message;
}

/** The model identifies the question. The answer itself comes from the
 * human turn in Bread. A notice cannot supply its own answer or destination. */
export async function answerPrimaryQuestion(input: {
  userId: number; conversationId: number; clientMessageId: string; noticeId: string; quote?: string;
}, database: Database.Database = db, relay = async (userId: number, sessionId: number, requestId: string, answer: string) => {
  const { answerClarification } = await import("../hermes/answer-clarification.ts");
  await answerClarification(userId, sessionId, requestId, answer);
}) {
  const message = primaryOwnerReply(input.conversationId, input.clientMessageId, database);
  const pending = deliveredPrimaryQuestions(input.userId, input.conversationId, message.order_index, database);
  const notice = pending.find(item => item.id === input.noticeId);
  if (!notice?.clarification) throw new FollowupError("question_not_waiting", "That task is no longer waiting on a question delivered to this chat.");
  const raw = message.content.trim();
  const answer = input.quote?.trim() || raw;
  if (!raw.includes(answer) || answer.length > 20_000) {
    throw new FollowupError("owner_quote_required", "Use the owner's exact words from their current reply.");
  }
  if (pending.length > 1) {
    const folded = raw.toLowerCase();
    // Match whole labels: question_1 must never select question_10, and a
    // short title such as "R" can be part of an unrelated word.
    const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, " ").trim();
    const reply = " " + words(raw) + " ";
    const mentions = (label: string) => Boolean(words(label)) && reply.includes(" " + words(label) + " ");
    const named = pending.filter(item => mentions(item.id) ||
      (item.chatTitle && mentions(item.chatTitle)) ||
      item.clarification?.choices.some(choice => choice.toLowerCase() === folded));
    if (named.length !== 1 || named[0].id !== notice.id) {
      throw new FollowupError("question_ambiguous", "Several tasks are waiting. Ask for the answer with the task title or question ID.");
    }
  }
  await relay(input.userId, notice.clarification.sessionId, notice.clarification.requestId, answer);
  return { answered: true, chat: notice.chatTitle, question: notice.clarification.question };
}
