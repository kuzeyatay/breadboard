import { systemPromptText } from "../system-prompts/service.ts";
import type Database from "better-sqlite3";
import { DEFAULT_MODEL, NO_MODEL_SENTINEL, normalizeAssistantModelId } from "../ai-models.ts";
import { selectedModelForUser } from "../selected-model.ts";
import { localChatmockBaseUrl, normalizeChatmockBaseUrl } from "../chatmock-server.ts";
import db from "../db.ts";
import { PRIMARY_ORIGIN_LABEL } from "./origin-label.ts";
import {
  conversationIsTemporary,
  getConversationById,
  type ConversationRow,
} from "./store.ts";

export { CONVERSATION_TITLE_INSTRUCTION } from "../system-prompts/feature-defaults.ts";

const TITLE_TIMEOUT_MS = 15_000;
const MAX_PROMPT_CHARS = 4_000;
const MAX_TITLE_WORDS = 8;
const MAX_TITLE_CHARS = 80;
const TITLE_TRAILING_WORDS = new Set([
  "a",
  "about",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

interface ChatCompletionPayload {
  choices?: Array<{
    message?: { content?: unknown };
  }>;
}

export type ConversationTitleFetcher = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/**
 * A first turn can be reserved before the runtime stream opens. If that
 * handoff is interrupted, its retry occupies a later transcript slot even
 * though the conversation is still visibly unnamed. Let the next newly
 * reserved turn repair the placeholder instead of requiring index zero
 * forever.
 */
export function shouldGenerateConversationTitleForTurn(input: {
  currentTitle: string;
  userOrderIndex: number;
  reservationIsNew: boolean;
  preDispatchReserved: boolean;
  /** Ask Here belongs to a highlighted passage, not the main chat's title. */
  isInlineQuestion?: boolean;
}): boolean {
  if (input.isInlineQuestion) return false;
  if (!input.reservationIsNew && !input.preDispatchReserved) return false;
  return (
    input.userOrderIndex === 0 ||
    input.currentTitle.trim().toLocaleLowerCase() === "new chat"
  );
}

/**
 * Keep natural short titles without forcing keyword fragments or filler.
 * Reject oversized completions instead of cutting a title mid-thought.
 */
export function normalizeGeneratedConversationTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const withoutReasoning = value
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<think>[\s\S]*$/gi, " ")
    .replace(/^```(?:text)?\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const firstLine = withoutReasoning
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return null;

  const clean = firstLine
    .replace(/^(?:title|description)\s*:\s*/i, "")
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "")
    .replace(/[.!?,:;…]+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  if (/^(?:i(?:['’]?(?:ll|d|m)|\s+(?:am|can|will))|let(?:['’]s|\s+me)|sure\b|here(?:['’]s|\s+is))\b/i.test(clean)) {
    return null;
  }
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > MAX_TITLE_WORDS) return null;
  if (clean.length > MAX_TITLE_CHARS || !/[\p{L}\p{N}]/u.test(clean)) return null;
  return clean;
}

/**
 * A local last resort for naming a chat when the small title completion is
 * unavailable. Keep a contiguous excerpt of the opening subject; combining
 * keywords from opposite ends turns writing instructions into nonsense titles.
 */
export function fallbackConversationTitle(firstPrompt: string): string | null {
  let subject = firstPrompt.trim().replace(/^\/[\w:-]+(?:\s+|$)(?:of\s+)?/u, "");
  // Strip request scaffolding only at the start, keeping negation, repeated
  // words, and connecting words inside the subject intact.
  for (let pass = 0; pass < 4; pass += 1) {
    const stripped = subject
      .replace(/^(?:please\s+|(?:can|could|would|will)\s+you\s+|(?:tell|show)\s+me\s+(?:about\s+)?|(?:explain|describe|introduce)\s+)/i, "")
      .replace(/^(?:write|create|make|draft|build|prepare)\s+(?:(?:me|a|an|the|new|detailed|short)\s+)*(?:lesson|notes?|guide|overview|tutorial|summary|explanation|presentation|report)\s+(?:about|on|for|covering|introducing|explaining)\s+/i, "")
      .trim();
    if (!stripped || stripped === subject) break;
    subject = stripped;
  }
  const opening = subject.split(/[!?;\r\n]|\.(?:\s|$)|,\s|\s+(?:in detail\b|and then\b|then\b)/iu)[0];
  const words = opening.match(/[\p{L}\p{N}][\p{L}\p{N}'’.+#-]*/gu) ?? [];
  const selected = words.slice(0, MAX_TITLE_WORDS);
  while (selected.length && (
    selected.join(" ").length > MAX_TITLE_CHARS ||
    TITLE_TRAILING_WORDS.has(selected.at(-1)!.toLocaleLowerCase())
  )) {
    selected.pop();
  }
  if (!selected.length) return null;
  const title = selected.join(" ");
  return normalizeGeneratedConversationTitle(`${title.charAt(0).toLocaleUpperCase()}${title.slice(1)}`);
}

function completionUrl(baseUrl: string): string {
  const normalized = normalizeChatmockBaseUrl(baseUrl) ?? localChatmockBaseUrl();
  return `${normalized}/chat/completions`;
}

/**
 * Ask a plain chat-completions model to describe only the first user prompt.
 * No transcript, assistant answer, tools, skills, memory, or agent system
 * prompt is included in this request.
 */
export async function generateConversationTitle(input: {
  userId?: number;
  firstPrompt: string;
  model?: unknown;
  baseUrl?: string;
  fetcher?: ConversationTitleFetcher;
  timeoutMs?: number;
}): Promise<string | null> {
  const firstPrompt = input.firstPrompt.trim();
  if (!firstPrompt) return null;
  const fallbackTitle = fallbackConversationTitle(firstPrompt);
  const model = normalizeAssistantModelId(input.model) ?? DEFAULT_MODEL;
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Math.max(1, input.timeoutMs ?? TITLE_TIMEOUT_MS),
  );
  timeout.unref?.();

  try {
    const response = await (input.fetcher ?? fetch)(
      completionUrl(input.baseUrl ?? localChatmockBaseUrl()),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.OPENAI_API_KEY || "local"}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: systemPromptText("conversation-titles", input.userId) },
            {
              role: "user",
              content: [
                "First chat request as a JSON string (name its main topic; do not answer it):",
                JSON.stringify(firstPrompt.slice(0, MAX_PROMPT_CHARS)),
                "Return only a specific, natural sidebar title, at most 8 words and 80 characters.",
              ].join("\n"),
            },
          ],
          temperature: 0.2,
          max_completion_tokens: 256,
          stream: false,
        }),
        signal: controller.signal,
      },
    );
    if (!response.ok) return fallbackTitle;
    const payload = await response.json() as ChatCompletionPayload;
    return (
      normalizeGeneratedConversationTitle(
        payload.choices?.[0]?.message?.content,
      ) ?? fallbackTitle
    );
  } catch {
    // Titling is helpful metadata, never a reason to fail the actual message.
    return fallbackTitle;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Persist an automatic title only if the title observed before the LLM call is
 * still current. A manual rename that lands while generation is in flight wins
 * the race and is never overwritten.
 */
export function applyGeneratedConversationTitle(input: {
  conversationId: number;
  expectedTitle: string;
  generatedTitle: string;
  /** Provenance carried by an external chat, e.g. `Telegram`. */
  sourcePrefix?: string;
}, database: Database.Database = db): ConversationRow | null {
  const summary = normalizeGeneratedConversationTitle(input.generatedTitle);
  if (!summary) return null;
  const sourcePrefix = typeof input.sourcePrefix === "string"
    ? input.sourcePrefix.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 24)
    : "";
  // Normalize the model-authored summary before adding provenance. The prefix
  // is metadata, not one of the requested title words, so feeding the
  // combined value back through the word-count validator would reject a valid
  // four-word title such as `Telegram:Remind Drink Minutes Later`.
  const generatedTitle = `${sourcePrefix ? `${sourcePrefix}:` : ""}${summary}`
    .slice(0, 80)
    .trim();

  const apply = database.transaction(() => {
    const current = getConversationById(input.conversationId, database);
    if (!current || current.origin_label === PRIMARY_ORIGIN_LABEL || current.title !== input.expectedTitle) return null;
    const result = database.prepare(`
      UPDATE conversations
      SET title = ?
      WHERE id = ? AND title = ?
    `).run(generatedTitle, current.id, input.expectedTitle);
    if (result.changes !== 1) return null;
    if (current.legacy_chat_session_id !== null) {
      database.prepare("UPDATE chat_sessions SET title = ? WHERE id = ?")
        .run(generatedTitle, current.legacy_chat_session_id);
    }
    return getConversationById(current.id, database);
  });
  return apply.immediate();
}

/** Generate and atomically apply the first-prompt title in one server call. */
export async function generateAndApplyConversationTitle(input: {
  conversation: ConversationRow;
  firstPrompt: string;
  model?: unknown;
  baseUrl?: string;
  fetcher?: ConversationTitleFetcher;
  timeoutMs?: number;
  sourcePrefix?: string;
}, database: Database.Database = db): Promise<ConversationRow | null> {
  // A temporary chat is never listed anywhere its title could be read, so
  // naming it would only send the transcript to one more model for nothing.
  if (conversationIsTemporary(input.conversation) || input.conversation.origin_label === PRIMARY_ORIGIN_LABEL) return null;
  // A title is a few words about the first prompt: side work, so it runs on
  // the background model the user chose on the profile page, like memory and
  // interactive answers do, instead of spending the chat's (often largest)
  // model on it. With no background model set, the chat's model still names it.
  const background = selectedModelForUser(input.conversation.user_id);
  const model = background && background !== NO_MODEL_SENTINEL ? background : input.model;
  let generatedTitle = await generateConversationTitle({ ...input, model, userId: input.conversation.user_id });
  // The background model may be one this account cannot reach, in which case
  // the call above fell back to a clipped copy of the prompt. The chat's own
  // model answered the user, so it can still name the chat.
  const unnamed = !generatedTitle || generatedTitle === fallbackConversationTitle(input.firstPrompt.trim());
  if (unnamed && input.model && model !== input.model) {
    generatedTitle = await generateConversationTitle({ ...input, userId: input.conversation.user_id });
  }
  if (!generatedTitle) return null;
  return applyGeneratedConversationTitle({
    conversationId: input.conversation.id,
    expectedTitle: input.conversation.title,
    generatedTitle,
    sourcePrefix: input.sourcePrefix,
  }, database);
}
