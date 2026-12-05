import type Database from "better-sqlite3";
import { createConversation, getConversationMessageByClientId, presentConversationMessage, type ConversationMessageRow, type ConversationRow } from "../conversations/store.ts";
import { ensurePrimaryConversation } from "../conversations/primary.ts";
import { typedByOwner } from "../initiative/gate.ts";
import { BREAD_BOT_HANDLE, botByHandle, botHandle, mentionedHandles } from "./mentions.ts";
import { botsStore } from "./server.ts";
import db from "../db.ts";

function ownerExchange(source: ConversationRow, message: ConversationMessageRow, metadata?: Record<string, unknown>) {
  return !source.temporary && !source.buzz_room_id && source.origin_label !== "swarm-worker" &&
    source.origin_label !== "Telegram" && source.origin_label !== "WhatsApp" &&
    typedByOwner(message.client_message_id) && !metadata?.internalAgentContinuation && !metadata?.chatCoordination &&
    !metadata?.goalContinuation && !metadata?.delegatedAgentRun && !metadata?.scheduledChatReceipt;
}

function dedicatedChat(database: Database.Database, userId: number, botId: string) {
  return botsStore(database).chat(userId, botId, title => createConversation({ userId, title, originLabel: "Bot" }, database));
}

export function recordBotDelegation(source: ConversationRow, clientMessageId: string, botId: string, database = db) {
  const message = getConversationMessageByClientId(source.id, clientMessageId, "user", database);
  if (!message || !ownerExchange(source, message, presentConversationMessage(message).metadata)) return;
  database.transaction(() => {
    const target = dedicatedChat(database, source.user_id, botId);
    botsStore(database).linkMention(source.user_id, target, message.id, false);
  })();
}

/** Called in the same transaction that accepts the source turn. A mention is
 * a reference to that exchange, never a second turn or a message to a phone. */
export function recordBotMentions(database: Database.Database, source: ConversationRow, message: ConversationMessageRow,
  metadata?: Record<string, unknown>) {
  if (!message.content.includes("@") || !ownerExchange(source, message, metadata)) return;
  const store = botsStore(database);
  const roster = store.list(source.user_id);
  const handles = mentionedHandles(message.content, [BREAD_BOT_HANDLE, ...roster.map(bot => botHandle(bot.name))]);
  for (const handle of handles) {
    let target: string;
    if (handle === BREAD_BOT_HANDLE) {
      target = ensurePrimaryConversation(source.user_id, database).public_id;
    } else {
      const bot = botByHandle(roster, handle);
      if (!bot) continue;
      target = dedicatedChat(database, source.user_id, bot.id);
    }
    if (target !== source.public_id) store.linkMention(source.user_id, target, message.id);
  }
}
