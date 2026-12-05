import db from "../db.ts";
import { BotsStore } from "./store.ts";
import type { ConversationRow } from "../conversations/store.ts";
import { PRIMARY_ORIGIN_LABEL } from "../conversations/origin-label.ts";
const stores = new WeakMap<typeof db, BotsStore>();
export function botsStore(database = db): BotsStore {
  let store = stores.get(database);
  if (!store) { store = new BotsStore(database); stores.set(database, store); }
  return store;
}
export function isDefaultBotChat(chat: ConversationRow, database = db): boolean {
  if (chat.origin_label === PRIMARY_ORIGIN_LABEL) return true;
  if (chat.origin_label !== "Bot") return false;
  const bot = botsStore(database).forConversation(chat.user_id, chat.public_id);
  return Boolean(bot?.prebuilt && !bot.archived);
}
