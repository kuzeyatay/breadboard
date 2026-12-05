import db from "../db.ts";
import { MessagingNotificationStore } from "../messaging-notifications/store.ts";
import { resolveWhatsAppSelfTarget } from "../messaging/self-target.ts";
import { normalizeWhatsAppIdentifier } from "../whatsapp/identity.ts";
import { WhatsAppStore } from "../whatsapp/store.ts";

export function primaryPhoneTarget(userId: number, channel: "telegram" | "whatsapp", database = db): string | null {
  if (channel === "telegram") {
    const target = new MessagingNotificationStore(database).telegramOwnerTarget(userId);
    return target.ok ? target.target.chatId : null;
  }
  const store = new WhatsAppStore(database);
  const settings = store.settings();
  if (settings.ownerUserId !== userId) return null;
  const target = resolveWhatsAppSelfTarget({
    linkedNumber: settings.linkedNumber,
    chats: store.listChats(userId, 100),
    normalize: normalizeWhatsAppIdentifier,
  });
  return target.ok ? target.target.chatId : null;
}
