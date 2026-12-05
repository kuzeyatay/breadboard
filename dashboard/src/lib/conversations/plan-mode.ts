import type Database from "better-sqlite3";
import db from "../db.ts";
import { selectedPlanMode } from "../composer-mode.ts";
import { annotateConversationTurn, type ConversationMessageRow } from "./store.ts";

/** Mode changes are attached to the turn that requested them. Looking back
 * from its order index makes a reload or retry independent of newer turns. */
export function resolvePlanModeTurn(input: {
  conversationId: number;
  clientMessageId: string;
  orderIndex: number;
  text: string;
  branchHistory?: ConversationMessageRow[];
}, database: Database.Database = db) {
  const exit = /^\s*\/default(?:\s+|$)/i.exec(input.text);
  const enter = selectedPlanMode(input.text) === true;
  let active: boolean;
  let previouslySelected = false;
  if (exit || enter) {
    active = enter;
    annotateConversationTurn({ conversationId: input.conversationId, clientMessageId: input.clientMessageId,
      metadata: { planMode: active } }, database);
  } else {
    const previous = input.branchHistory
      ? input.branchHistory.filter(row => row.role === "user").map(row => {
          try { return JSON.parse(row.metadata || "{}")?.planMode; } catch { return undefined; }
        }).findLast(value => typeof value === "boolean")
      : (database.prepare(`
          SELECT json_extract(metadata, '$.planMode') AS active FROM conversation_message_reads
          WHERE conversation_id = ? AND role = 'user' AND order_index < ?
            AND CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.planMode') END IN ('true','false')
          ORDER BY order_index DESC LIMIT 1
        `).get(input.conversationId, input.orderIndex) as { active: number } | undefined)?.active;
    previouslySelected = previous !== undefined;
    active = Boolean(previous);
  }
  const text = exit ? input.text.slice(exit[0].length) : input.text;
  return {
    active,
    commandText: active && !enter ? `/plan ${text}` : text,
    directive: active
      ? "Plan Mode is active. Follow the supplied Codex Plan Mode guidance for this entire turn. Explore and ask questions before finalizing. Only the user's /default control ends this mode."
      : exit || previouslySelected ? "Plan Mode has ended. Resume default collaboration mode." : "",
    acknowledgement: enter && /^\s*\/(?:skill:)?plan(?:-mode)?\s*$/i.test(text)
      ? "Plan Mode is on. What would you like to plan? Use /default to leave Plan Mode."
      : exit && !text.trim() ? "Plan Mode is off." : null,
  };
}
