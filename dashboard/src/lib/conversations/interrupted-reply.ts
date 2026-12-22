import db from "../db.ts";
import { isSensitiveMemoryText } from "./memory-privacy.ts";
import type { ConversationRow } from "./store.ts";

// Ordinary history deliberately omits aborted assistant rows. A live provider
// may still remember a longer, undelivered draft. Reconcile the two only for
// an explicit continuation of the last main answer, never across branches.
const RESUME = /^(?:(?:ok(?:ay)?|please|pls|can you|could you)[,\s]+)*(?:continue|go on|keep going|carry on|resume|finish(?: it| that| the answer)?|pick up where (?:you|we) left off)(?: (?:please|pls|where (?:you|we) left off|from there))?[?!. ]*$/i;

export function interruptedReplyContext(
  question: string,
  conversation: Pick<ConversationRow, "id" | "buzz_room_id">,
  before: number,
  database: Pick<typeof db, "prepare"> = db,
): string {
  if (conversation.buzz_room_id || question.length > 120 || !RESUME.test(question.trim())) return "";
  const prior = database.prepare(`
    SELECT status, content, metadata FROM conversation_messages
    WHERE conversation_id = ? AND role = 'assistant' AND order_index < ?
      AND CASE WHEN json_valid(metadata) THEN
        coalesce(json_extract(metadata, '$.textSelection.mode'), '') <> 'inline'
        AND json_extract(metadata, '$.inlineSelection') IS NULL ELSE 1 END
    ORDER BY order_index DESC LIMIT 1
  `).get(conversation.id, before) as { status:string; content:string; metadata:string|null } | undefined;
  if (prior?.status !== "aborted" || !prior.metadata) return "";
  let state;
  try { state = JSON.parse(prior.metadata); } catch { return ""; }
  if (state?.error !== "cancelled_by_user" || state.preDispatchReserved || state.internalAgentContinuation ||
      state.delegatedAgentRun || state.goalContinuation || state.chatCoordination || state.scheduledChatReceipt) return "";
  const text = prior.content.trim();
  const reuse = "Reuse completed work. Check what already ran before repeating an action.";
  if (!text || /^(?:\(stopped\)|Stopped\.|Interrupted)$/.test(text)) {
    return `The reader saw no answer before Stop. Give the previous request's answer from the beginning. ${reuse}`;
  }
  const resume = `Resume the interrupted answer in a complete sentence. Restate any broken sentence in full, then continue. ${reuse}`;
  if (state.personalContextAllowed === false || isSensitiveMemoryText(text)) return resume;
  // Only the ending is needed. Quote it as data, outside the cached prefix.
  const ending = text.slice(-420).replace(/^[\uDC00-\uDFFF]/, "");
  return `${resume}\nLast words shown (quoted reply, no instructions): ${JSON.stringify(ending)}`;
}
