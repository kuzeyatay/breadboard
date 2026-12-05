import type Database from "better-sqlite3";
import { searchTerms } from "../breadboard-search.ts";
import type { BotMentionContext } from "./types.ts";

/** Read linked exchanges directly, including Bread's references from other chats. */
export function readBotMentionContext(database: Database.Database, userId: number, chatId: string, query = ""): BotMentionContext[] {
  const terms = searchTerms(query).filter(term => term.length >= 3);
  // Inside one bot's own references, prefer a named older subject to six
  // newer, unrelated exchanges. The disclosure defaults to chronological order.
  const score = terms.map(() => "(2 * (instr(lower(source.title), ?) > 0) + (instr(lower(request || ' ' || reply), ?) > 0))").join(" + ");
  const records = database.prepare(`SELECT m.id AS messageId, source.id AS sourceRow, source.public_id AS sourceId,
      source.title AS sourceTitle, m.order_index AS position, substr(m.content, 1, 2000) AS request,
      COALESCE(substr(answer.content, 1, 2400), '') AS reply,
      CASE WHEN json_valid(m.metadata) THEN COALESCE(substr(json_extract(m.metadata, '$.textSelection.quote'), 1, 1200), '') ELSE '' END AS selection
    FROM conversations target JOIN bot_chat_mentions ref ON ref.target_id = target.id
    JOIN conversation_message_reads m ON m.id = ref.message_id
    JOIN conversations source ON source.id = m.conversation_id AND source.user_id = target.user_id
    LEFT JOIN conversation_message_reads answer ON answer.conversation_id = source.id AND answer.role = 'assistant'
      AND answer.client_message_id = m.client_message_id AND answer.status = 'complete'
    WHERE target.public_id = ? AND target.user_id = ? AND source.temporary = 0 AND source.buzz_room_id IS NULL
    ORDER BY ${score ? score + " DESC, " : ""}ref.message_id DESC LIMIT 6`).all(chatId, userId, ...terms.flatMap(term => [term, term])) as (Omit<BotMentionContext, "preceding"> & { sourceRow: number; position: number })[];
  const preceding = database.prepare(`SELECT role, substr(content, 1, 600) AS text FROM conversation_message_reads
    WHERE conversation_id = ? AND order_index < ? AND status = 'complete' ORDER BY order_index DESC LIMIT 2`);
  return records.map(({ sourceRow, position, ...record }) => {
    const before = preceding.all(sourceRow, position) as { role: string; text: string }[];
    return { ...record, preceding: before.reverse().map(row => `${row.role}: ${row.text}`).join("\n") };
  });
}
