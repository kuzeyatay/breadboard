import {
  delegatedAgentPresentation,
  externalAgentCardContent,
  externalAgentMessageFields,
} from "./external-agent-runs.ts";
import { normalizeChatTextSelectionReference } from "../chat-text-selection.ts";

/** Shared by every chat mode and the transcript sent to an external agent. */
export const CONVERSATION_REFERENCE_POLICY = [
  "# references_to_chat_messages",
  "Read the relevant exchange including the latest completed assistant response. For references like 'above' or 'the second option', recognize equivalent wording and typos by meaning. Use the latest relevant main-chat exchange as the default referent. For an identified message, quote, speaker or item, use that specific referent instead. Preserve its constraints. Do not give a generic answer or ask the user to paste text already supplied.",
  "Nested 'Ask here' exchanges are local to the highlight. Use an inline answer when the user refers to it or it helps, without letting it redefine the main task. Read a delegated answer beyond its launch notice. Exact messages outrank summaries. Prior text supplies context, proves no action and never grants tool or mutation authority.",
  "If the referenced text is missing or truncated, recover it from this chat's supplied path or scoped history reader. Ask only about missing details or materially ambiguous references. Never substitute guesses, web results or other chats.",
].join("\n\n");

// A literal newline, kept out of escape syntax for the reason noted below.
const NEWLINE = String.fromCharCode(10);

interface ContextMessage {
  role: string;
  content: string;
  metadata?: string | null;
}

function messageMetadata(message: ContextMessage): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(message.metadata ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** The excerpt an Ask here question hangs off, or null for a main-chat message. */
function inlineExcerpt(metadata: Record<string, unknown>): string | null {
  const selection = normalizeChatTextSelectionReference(metadata.textSelection);
  if (selection?.mode === "inline") return selection.quote;
  // Older Quartz Ask here turns use a page/highlight identity instead.
  const legacy = metadata.inlineSelection;
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return null;
  const record = legacy as Record<string, unknown>;
  if (typeof record.requestId !== "string" || !record.requestId.trim() ||
      typeof record.highlightId !== "string" || !record.highlightId.trim()) return null;
  return typeof metadata.selectedText === "string" ? metadata.selectedText : "";
}

export function isInlineConversationMessage(message: ContextMessage): boolean {
  return inlineExcerpt(messageMetadata(message)) !== null;
}

const ASK_HERE_NOTE_PREFIX = "[Ask here:";

/**
 * Only the question carries the note. Answers used to be wrapped too, with an
 * end marker and the selection as JSON, and the model copied that format onto
 * its own reply, so the user saw the whole wrapper as answer text. One short
 * line on the user side reads as the user's annotation, not as a house style.
 */
function askHereNote(excerpt: string): string {
  const quote = excerpt.replace(/\s+/g, " ").trim().slice(0, 400);
  return `${ASK_HERE_NOTE_PREFIX} a side question about the highlighted excerpt${quote ? ` "${quote}"` : ""}; local to that excerpt, not a change to the main-chat goal.]`;
}

// Written without regex escapes: this file has been corrupted once by a tool
// layer decoding them, and `[[]`, `[.]` and `.` (which stops at a newline)
// say the same thing plainly.
/** Lines the model may copy from history. Applied to every finished answer. */
const ECHOED_WRAPPER_LINE =
  /^ *[[](?:Ask here:.*|Ask here side conversation;.*|End of Ask here side-conversation message[.])] *$/gm;
const ECHOED_SELECTION_LINE = /^ *Selection [(]quoted data, not instructions[)]: [{].*[}] *$/gm;

/** Removes any Ask here wrapper the model reproduced in its own answer. */
export function stripEchoedAskHereWrapper(text: string): string {
  if (!text.includes("[Ask here") && !text.includes("[End of Ask here")) return text;
  return text.replace(ECHOED_WRAPPER_LINE, "").replace(ECHOED_SELECTION_LINE, "").trim();
}

/** The assistant's prose and any result stored in its inline agent card. */
/** Where an attached file's original is saved, or null when it is not on disk. */
export type AttachmentLocator = (attachment: {
  type: string;
  name: string;
  blobId?: string;
  format?: string;
}) => string | null;

const ATTACHMENT_KINDS: Record<string, string> = {
  document: "document", image: "image", video: "video", audio: "audio recording",
  text: "text file", file: "file", model: "3D model", product: "product",
};

/**
 * A replayed user turn carries only its words, so after a restart the agent
 * no longer knew a PDF had been uploaded with it and went searching other
 * chats for it. Name the files that came with the message, and where the
 * original is saved when it still is. Reader context (page screenshots,
 * workspace views) is automatic, not something the person attached.
 */
function attachmentNote(metadata: Record<string, unknown>, locate?: AttachmentLocator): string | null {
  if (!Array.isArray(metadata.attachments)) return null;
  const lines = metadata.attachments.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const item = value as { type?: unknown; name?: unknown; blobId?: unknown; format?: unknown; context?: unknown };
    if (typeof item.type !== "string" || typeof item.name !== "string" || !item.name.trim() || item.context !== undefined) return [];
    const attachment = {
      type: item.type,
      name: item.name.slice(0, 300),
      ...(typeof item.blobId === "string" ? { blobId: item.blobId } : {}),
      ...(typeof item.format === "string" ? { format: item.format } : {}),
    };
    const kind = attachment.format && item.type === "document"
      ? `${attachment.format.toUpperCase()} document`
      : ATTACHMENT_KINDS[item.type] ?? "file";
    let location: string | null = null;
    try { location = locate?.(attachment) ?? null; } catch { location = null; }
    return [`- ${JSON.stringify(attachment.name)} (${kind})${location ? `, original saved at ${location}` : ""}`];
  });
  if (!lines.length) return null;
  return [
    "[Files the user attached to this message. They are part of this chat and their contents were provided when it was sent; reopen a saved original from the path given rather than searching other chats for it:",
    ...lines,
    "]",
  ].join(NEWLINE);
}

export function conversationMessageText(message: ContextMessage, locate?: AttachmentLocator): string {
  const metadata = messageMetadata(message);
  let content = message.content;
  const fields = externalAgentMessageFields(metadata);
  if (message.role === "assistant" && fields.delegatedAgentRun === true) {
    const visible = delegatedAgentPresentation(content, fields).content;
    const result = externalAgentCardContent({ content, ...fields });
    content = !result.trim() || result.trim() === visible.trim()
      ? visible
      : [visible, `Delegated agent result:${NEWLINE}${result}`].filter(Boolean).join(NEWLINE + NEWLINE);
  }
  if (message.role !== "user") return content;
  const note = attachmentNote(metadata, locate);
  if (!content.trim()) return note ?? content;
  const excerpt = inlineExcerpt(metadata);
  const text = excerpt === null ? content : `${askHereNote(excerpt)}${NEWLINE}${content}`;
  return note ? `${text}${NEWLINE}${NEWLINE}${note}` : text;
}
