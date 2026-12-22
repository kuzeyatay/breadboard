import type Database from "better-sqlite3";
import { typedByOwner } from "../initiative/gate.ts";
import { primaryPhoneTarget } from "../messaging/primary-target.ts";
import { isAttending, statusDelivery } from "../messaging-notifications/presence.ts";

type Channel = "telegram" | "whatsapp";

/** Reserve the desktop text, optional acknowledgment and final reply together. */
export function queuePrimaryTurn(db: Database.Database, userId: number, clientId: string,
  metadata: Record<string, unknown> | undefined, userMessage: number, assistantMessage: number, acknowledgment: number | null = null) {
  if (!typedByOwner(clientId) || /^(telegram|whatsapp|review)-/.test(clientId) ||
      metadata?.externalMessaging || metadata?.internalAgentContinuation || metadata?.chatCoordination ||
      metadata?.goalContinuation || metadata?.deliveryChannel) return;
  const insert = db.prepare(`INSERT OR IGNORE INTO primary_phone_messages
    (message_id, channel, user_id, recipient) VALUES (?, ?, ?, ?)`);
  for (const channel of ["telegram", "whatsapp"] as const) {
    const recipient = primaryPhoneTarget(userId, channel, db);
    if (recipient) {
      insert.run(userMessage, channel, userId, recipient);
      if (acknowledgment !== null) insert.run(acknowledgment, channel, userId, recipient);
      insert.run(assistantMessage, channel, userId, recipient);
    }
  }
}

/** The connected gateway sends the actual transcript text without appending another row. */
export async function deliverPrimaryTurn(db: Database.Database, userId: number, channel: Channel,
  send: (recipient: string, text: string) => Promise<void>): Promise<void> {
  // Keep the transcript in order even when two gateway polls overlap.
  const next = db.prepare(`SELECT q.message_id, q.recipient, q.retry_at, q.attempts, m.role, m.content, m.status,
      m.client_message_id, m.updated_at, d.message_id IS NOT NULL AS seen
    FROM primary_phone_messages q JOIN conversation_message_reads m ON m.id = q.message_id
    LEFT JOIN chat_notification_dismissals d ON d.message_id = m.id AND d.user_id = q.user_id
    WHERE q.channel = ? AND q.user_id = ?
    ORDER BY q.message_id LIMIT 1`).get(channel, userId) as
    { message_id: number; recipient: string; retry_at: number; attempts: number; role: string; content: string;
      status: string; client_message_id: string | null; updated_at: string; seen: number } | undefined;
  if (!next || next.retry_at > Date.now() || next.status === "pending") return;
  const remove = db.prepare("DELETE FROM primary_phone_messages WHERE channel = ? AND message_id = ?");
  // Decide per completed message. A turn begun at the desktop can finish
  // after the owner has left, even if its prompt and acknowledgment were seen.
  const finalAnswer = next.role === "assistant" && !next.client_message_id?.startsWith("primary-ack:");
  const delivery = finalAnswer ? statusDelivery(db, userId, Date.parse(next.updated_at.includes("T")
    ? next.updated_at : next.updated_at.replace(" ", "T") + "Z")) : isAttending(db, userId) ? "skip" : "send";
  if (next.status !== "complete" || !next.content.trim() || next.attempts >= 3 || next.seen || delivery === "skip" ||
      primaryPhoneTarget(userId, channel, db) !== next.recipient) {
    remove.run(channel, next.message_id);
    return;
  }
  if (delivery === "wait") return;
  const claimed = db.prepare(`UPDATE primary_phone_messages SET retry_at = ?, attempts = attempts + 1
    WHERE channel = ? AND message_id = ? AND retry_at = ?`)
    .run(Date.now() + 300_000, channel, next.message_id, next.retry_at);
  if (!claimed.changes) return;
  await send(next.recipient, next.role === "user" ? `You wrote on your PC:\n${next.content}` : next.content);
  remove.run(channel, next.message_id);
}
