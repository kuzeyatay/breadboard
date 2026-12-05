// The decisions taken about an inbound WhatsApp message before any of it reaches
// the chat pipeline: does it open a new chat or continue one, and what does the
// agent actually get to read.
//
// Kept apart from inbound.ts so it can be tested on its own — inbound.ts pulls in
// the whole conversation/runtime stack, including the app database.

export { conversationIsSameDay } from "../conversations/messaging-days.ts";
import type { WhatsAppInboundMessage } from "./bridge.ts";
import { attachmentMessageText } from "../messaging-attachments/types.ts";

/** WhatsApp's practical display limit; the bridge chunks anything longer. */
export const MAX_REPLY_CHARS = 4_000;

export const HELP_TEXT = [
  "You are talking to Breadboard.",
  "",
  "Your linked private chat continues in Bread under Primary in the Breadboard app.",
  "Send photos, voice messages, videos, stickers, files, contacts, locations or polls with an optional caption.",
  "",
  "*/new* — start a fresh subject",
  "*/help* — show this",
].join("\n");

/**
 * Captions remain user text; file bytes are prepared separately before dispatch.
 */
export function messageText(message: WhatsAppInboundMessage): string {
  return attachmentMessageText(message);
}
