// Words for everything Breadboard sends on Telegram on its own.
//
// A reminder, a finished background chat, a failure: each used to be a fixed
// template with a label on top, which is exactly what made the thread read as a
// notification feed. Here the same facts go to the background model the owner
// chose in Settings, with the voice the Telegram turns use, and come back as one
// ordinary text message.
//
// Delivery never depends on that model. Every caller supplies a plain fallback
// sentence; a slow, failed or off-brief answer sends the fallback instead, on
// time. The model only ever improves the wording.

import { normalizeAssistantModelId, NO_MODEL_SENTINEL } from "../ai-models.ts";
import { localChatmockBaseUrl, normalizeChatmockBaseUrl } from "../chatmock-server.ts";
import { PHONE_VOICE_LINES, renderPhoneTime } from "./voice.ts";

export interface OwnerMessageRequest {
  /** The background model the owner selected; the caller resolves it. */
  model: string;
  /** What happened, in a sentence, for the model. Not shown to the owner. */
  event: string;
  /** The facts the message is built from. Nothing outside these may be stated. */
  facts: Record<string, unknown>;
  /** Strings that must survive word for word (an event title, a question). */
  mustInclude?: readonly string[];
  /** Sent as-is when the model cannot be used. Already a plain sentence. */
  fallback: string;
  /** The thread's latest messages, oldest first, so wording does not repeat. */
  recent?: ReadonlyArray<{ role: "user" | "assistant"; content: string }>;
  now?: Date;
  /** Give up and send the fallback after this long. */
  deadlineMs?: number;
  maxChars?: number;
  baseUrl?: string;
  fetcher?: typeof fetch;
}

export interface OwnerMessageResult {
  text: string;
  /** False when the fallback was used. */
  written: boolean;
  /** Why the fallback was used, for logs and tests. */
  reason?: "no_model" | "request_failed" | "empty" | "too_long" | "missing_fact" | "label" | "meta";
}

const DEFAULT_DEADLINE_MS = 8_000;
const DEFAULT_MAX_CHARS = 900;

/** A heading or a "Reminder:"-style label on the first line. */
const LABEL_OPENING =
  /^\s*(?:#{1,6}\s|\*{0,2}(?:reminder|notification|update|alert|heads[- ]up|fyi|response ready|follow-up ready|status)\*{0,2}\s*[:—–-])/i;

/** The model talking about the task instead of doing it. */
const META =
  /\b(?:here(?:'s| is) (?:the|your|a) (?:message|text|reminder)|as an ai|the fallback|must[- ]include|the facts (?:say|provided|above)|i (?:was|am) asked to (?:write|send))\b/i;

function squash(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Check the model's text against what the message has to carry. Emoji are not
 * checked: the owner wants no fixed emoji labels, not a ban on emoji.
 */
export function checkOwnerMessage(
  text: string,
  request: Pick<OwnerMessageRequest, "mustInclude" | "maxChars">,
): OwnerMessageResult["reason"] | null {
  const clean = text.trim();
  if (!clean) return "empty";
  if (clean.length > (request.maxChars ?? DEFAULT_MAX_CHARS)) return "too_long";
  if (LABEL_OPENING.test(clean)) return "label";
  if (META.test(clean)) return "meta";
  const haystack = squash(clean);
  for (const fact of request.mustInclude ?? []) {
    const needle = squash(fact);
    if (needle && !haystack.includes(needle)) return "missing_fact";
  }
  return null;
}

function systemPrompt(request: OwnerMessageRequest): string {
  return [
    "You are Bread, texting the person who uses your shared desktop and phone chat.",
    ...PHONE_VOICE_LINES,
    renderPhoneTime({ now: request.now ?? new Date() }),
    "You are about to send them one message on your own initiative. Write only that message: the exact text they will read, nothing before or after it, no quotation marks around it.",
    "Use only the facts you are given. Do not add times, places, names, numbers or promises that are not in them.",
    "Keep it short: usually one to three sentences. No headings, no bullet lists, no label on the first line.",
    request.mustInclude?.length
      ? `These must appear word for word: ${request.mustInclude.map((fact) => JSON.stringify(fact)).join(", ")}.`
      : "",
    "If the recent messages show you already said something similar, do not repeat the same opening or phrasing.",
  ].filter(Boolean).join("\n");
}

/**
 * One natural message for the owner, or the fallback.
 *
 * Never throws and never waits past the deadline: the caller sends whatever
 * comes back, so a reminder is on time whether or not the model answered.
 */
export async function writeOwnerMessage(
  request: OwnerMessageRequest,
): Promise<OwnerMessageResult> {
  const fallback = request.fallback.trim();
  const model = normalizeAssistantModelId(request.model);
  if (!model || model === NO_MODEL_SENTINEL) {
    return { text: fallback, written: false, reason: "no_model" };
  }
  try {
    const response = await (request.fetcher ?? fetch)(
      `${normalizeChatmockBaseUrl(request.baseUrl) ?? localChatmockBaseUrl()}/chat/completions`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.OPENAI_API_KEY || "local"}`,
        },
        signal: AbortSignal.timeout(request.deadlineMs ?? DEFAULT_DEADLINE_MS),
        body: JSON.stringify({
          model,
          stream: false,
          max_completion_tokens: 900,
          reasoning_effort: "low",
          messages: [
            { role: "system", content: systemPrompt(request) },
            {
              role: "user",
              content: JSON.stringify({
                whatHappened: request.event,
                facts: request.facts,
                recentMessages: (request.recent ?? []).slice(-6).map((message) => ({
                  from: message.role === "user" ? "them" : "you",
                  text: message.content.slice(0, 400),
                })),
              }),
            },
          ],
        }),
      },
    );
    if (!response.ok) return { text: fallback, written: false, reason: "request_failed" };
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const raw = payload.choices?.[0]?.message?.content;
    if (typeof raw !== "string") return { text: fallback, written: false, reason: "empty" };
    const text = raw.trim().replace(/^["“](.*)["”]$/s, "$1").trim();
    const problem = checkOwnerMessage(text, request);
    if (problem) return { text: fallback, written: false, reason: problem };
    return { text, written: true };
  } catch {
    return { text: fallback, written: false, reason: "request_failed" };
  }
}
