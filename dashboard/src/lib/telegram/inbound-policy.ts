// The decisions taken about an inbound Telegram message before any of it reaches
// the chat pipeline: does it open a new chat or continue one, and what does the
// agent actually get to read.
//
// Kept apart from inbound.ts so it can be tested on its own — inbound.ts pulls in
// the whole conversation/runtime stack, including the app database.

export { conversationContinues, conversationIsSameDay } from "../conversations/messaging-days.ts";
import type { TelegramInboundMessage } from "./gateway.ts";
import { attachmentMessageText } from "../messaging-attachments/types.ts";

/** The permanent thread's name in the app. */
export const TELEGRAM_CONVERSATION_TITLE = "Telegram";

export const HELP_TEXT = [
  "This is Breadboard. Just text me like you would anyone else, and I can use everything on your PC from here.",
  "",
  "It is one ongoing chat, the same one you see in the Breadboard app, so I remember what we talked about. You can send photos, voice messages, videos, files, locations and so on.",
  "",
  "If you want to change the subject cleanly, send /new and I will drop the previous topic. Nothing is forgotten.",
].join("\n");

/** Sent for /new, and kept in the transcript as the subject break. */
export const NEW_SUBJECT_REPLY = "Sure, new subject. What's on your mind?";

/**
 * Captions remain user text; file bytes are prepared separately before dispatch.
 */
export function messageText(message: TelegramInboundMessage, transcript?: string): string {
  return attachmentMessageText(message, transcript);
}
