import type Database from "better-sqlite3";
import db from "../db.ts";
import { primaryPhoneTarget } from "../messaging/primary-target.ts";
import { createConversation, getConversationById, type ConversationRow } from "./store.ts";
import { PRIMARY_CHAT_TITLE, PRIMARY_ORIGIN_LABEL } from "./origin-label.ts";

/** Reuse the owner's bound phone transcript when upgrading an existing account. */
export function ensurePrimaryConversation(userId: number, database: Database.Database = db): ConversationRow {
  const find = database.prepare("SELECT * FROM conversations WHERE user_id = ? AND origin_label = 'Primary'");
  const existing = find.get(userId) as ConversationRow | undefined;
  if (existing) return existing;
  return database.transaction(() => {
    const concurrent = find.get(userId) as ConversationRow | undefined;
    if (concurrent) return concurrent;
    for (const channel of ["telegram", "whatsapp"] as const) {
      const target = primaryPhoneTarget(userId, channel, database);
      if (!target) continue;
      const table = channel === "telegram" ? "telegram_chats" : "whatsapp_chats";
      const bound = database.prepare(`SELECT c.id FROM ${table} p JOIN conversations c ON c.id = p.conversation_id
        WHERE p.chat_id = ? AND p.user_id = ? AND p.is_group = 0 AND c.user_id = ?
          AND c.surface = 'dashboard_terminal' AND c.temporary = 0 AND c.origin_label = ?`)
        .get(target, userId, userId, channel === "telegram" ? "Telegram" : "WhatsApp") as { id: number } | undefined;
      if (bound) {
        database.prepare("UPDATE conversations SET title = ?, origin_label = ?, pinned_at = NULL, archived_at = NULL WHERE id = ?")
          .run(PRIMARY_CHAT_TITLE, PRIMARY_ORIGIN_LABEL, bound.id);
        return getConversationById(bound.id, database)!;
      }
    }
    return createConversation({ userId, title: PRIMARY_CHAT_TITLE, originLabel: PRIMARY_ORIGIN_LABEL }, database);
  }).immediate();
}
