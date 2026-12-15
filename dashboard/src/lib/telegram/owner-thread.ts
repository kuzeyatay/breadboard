// Saying something to the owner on Telegram, on Breadboard's own initiative.
//
// The one path every unprompted message takes: word it with the voice writer
// (background model, plain fallback), send it to the owner's own private chat,
// and record it in the permanent Telegram conversation so the next reply is
// answered by an agent that knows what it said.

import { listRecentConversationMessages } from "../conversations/store.ts";
import { sendOwnerText, type OwnerMessageKind } from "../hermes/messaging-service.ts";
import { ensurePrimaryConversation } from "../conversations/primary.ts";
import { selectedModelForUser } from "../selected-model.ts";
import { writeOwnerMessage, type OwnerMessageRequest, type OwnerMessageResult } from "./voice-writer.ts";

/** The owner's shared desktop and phone conversation, oldest first. */
export function recentOwnerThread(
  userId: number,
  limit = 6,
): Array<{ role: "user" | "assistant"; content: string }> {
  try {
    const primary = ensurePrimaryConversation(userId);
    return listRecentConversationMessages(primary.id, limit).map((row) => ({
      role: row.role,
      content: row.content ?? "",
    }));
  } catch {
    return [];
  }
}

export type OwnerNote = Pick<
  OwnerMessageRequest,
  "event" | "facts" | "mustInclude" | "fallback" | "deadlineMs" | "maxChars" | "fetcher"
>;

/** Word a note for this owner with their background model. Never throws. */
export function writeForOwner(userId: number, note: OwnerNote): Promise<OwnerMessageResult> {
  return writeOwnerMessage({
    ...note,
    model: selectedModelForUser(userId),
    recent: recentOwnerThread(userId),
  });
}

/** Word it, send it to the owner's Telegram, and keep it in the thread. */
export async function tellOwnerOnTelegram(input: {
  userId: number;
  note: OwnerNote;
  kind: OwnerMessageKind;
  stillNeeded?: () => boolean;
  /** Kept on the transcript row; never shown to the owner. */
  metadata?: Record<string, unknown>;
}): Promise<OwnerMessageResult & { skipped?: true }> {
  const result = await writeForOwner(input.userId, input.note);
  if (input.stillNeeded && !input.stillNeeded()) return { ...result, skipped: true };
  await sendOwnerText({
    channel: "telegram",
    userId: input.userId,
    text: result.text,
    kind: input.kind,
    metadata: input.metadata,
  });
  return result;
}
