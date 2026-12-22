import { isBareProviderError } from "../provider-error.ts";
import { DECISIONS_MODEL } from "../ai-models.ts";
import { prepareReaderAttachments } from "../pdf-garden-reading.ts";
import { directReaderAttachments } from "../reader-markdown.ts";
import { studyContinuity } from "./study-context.ts";
import { withSelectionPair } from "./ask-here-thread.ts";
import { isUsageLimitFailure, usageLimitNotice, usageLimitProvider, usageLimitResetFromText } from "../hermes/usage-limit-wait.ts";
// The turn pipeline used when Agent mode is off: the message goes straight to
// the provider.
//
// `turn-service.ts` is the agent pipeline — planner, capability broker, runtime
// session, tools, memory, artifacts. None of that applies here. This path exists
// so a user who has switched Agent mode off gets what that promises: their
// message and this conversation's transcript sent to the chosen model, and the
// answer streamed back. No tools are offered, no filesystem or Garden is
// reached, no capability decision is made or persisted, and the Hermes runtime
// is not called at all.
//
// What it still does, because those are Breadboard's own responsibilities rather
// than the runtime's: reserve the turn in the canonical conversation store so the
// transcript survives a reload, and finish that turn with the answer, its token
// usage, and a marker saying which backend produced it.

import "server-only";
import { botTurnPersona } from "../bots/team.ts";
import { persistAssistantProgress } from "./live-progress.ts";
import { deliverCompletedHyperframes } from "./deliver-completed-hyperframes.ts";

import OpenAI from "openai";
import type {
  EasyInputMessage,
  ResponseCreateParamsStreaming,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import { modelVerification, providerReplyVerification, type VerificationSummary } from "../hermes/evidence.ts";
import { selectedModelForUser } from "../selected-model.ts";
import type { BrowserTerminalAccess } from "../browser-terminal.ts";
import { chatSelectionText, chatTextSelectionQuestionPrompt, type ChatTextSelectionReference } from "../chat-text-selection.ts";
import { inlineQuestionTrail } from "./inline-questions.ts";
import { browserTerminalPrompt } from "../hermes/browser-terminal-context.ts";
import {
  normalizeAssistantReasoningEffort,
  toOpenAiReasoningEffort,
} from "../assistant-reasoning.ts";
import {
  attachmentOrderManifest,
  chatMessageAttachments,
  productAttachmentPromptText,
  type ChatAttachment,
} from "../chat-attachments.ts";
import {
  chatTokenUsageFromResponse,
  type ChatTokenUsage,
} from "../chat-token-usage.ts";
import { resolveChatmockBaseUrl } from "../chatmock-server.ts";
import { modelAttachmentPromptText } from "../model-attachments.ts";
import { createEmDashFilter } from "../prose-punctuation.ts";
import {
  assistantTextFromOutputItem,
  createResponseTextRecovery,
  reasoningTextFromOutputItem,
} from "../responses-stream-text.ts";
import type { HermesSurface } from "../hermes/config.ts";
import { personalTurnPrompt } from "../personal-context/resolve.ts";
import { earlierChatContext, looksPersonal } from "./history-recall.ts";
import { MEMORY_TOOLS_GUIDE, memoryToolsForResponses, runMemoryTool } from "./memory-tools.ts";
import { screenMemoryForTurn } from "../recall/activity-memory.ts";
import { permitted as personalContextPermitted } from "../personal-context/resolve.ts";
import { answerFeedbackContext } from "../hermes/answer-signals.ts";
import { interruptedReplyContext } from "./interrupted-reply.ts";
import { ApiError } from "../hermes/route-core.ts";
import {
  getRuntimeSessionByConversation,
  recordAuditEvent,
} from "../hermes/runtime-store.ts";
import { getActiveRuntimeRun } from "../hermes/run-store.ts";
import { preservesLiteralTeachingText } from "../teaching-plan.ts";
import { systemPromptText } from "../system-prompts/service.ts";
import { capsEmphasisSection } from "../hermes/caps-emphasis.ts";
import { chatPlotGuide, replyDepthPolicy } from "../hermes/explanation-turn.ts";
import {
  chatCorePrompt,
} from "../hermes/system-prompts.ts";
import {
  completeAssistantMessage,
  conversationTurnWasCancelled,
  failAssistantMessage,
  listRecentConversationMessages,
  reserveConversationTurn,
  retryAssistantMessage,
  isPreDispatchReservedAssistant,
  conversationIsTemporary,
  ConversationStoreError,
  type ConversationMessageRow,
  type ConversationRow,
} from "./store.ts";
import {
  composeExplicitCrossConversationContext,
  retrieveExplicitCrossConversationContext,
} from "./memory.ts";
import { parseChatReferenceCommand } from "./chat-reference.ts";
import { conversationMessageText } from "./message-context.ts";
import { imageAnnotationPrompt } from "../image-annotation-prompt.ts";
import {
  generateAndApplyConversationTitle,
  shouldGenerateConversationTitleForTurn,
} from "./title-service.ts";
import { scheduleMemoryProfileSynthesisForConversation } from "./memory-profile.ts";
import type { CurrentLocationSnapshot } from "../current-location.ts";
import { renderCurrentLocationContext } from "../hermes/current-location-context.ts";
import db from "../db.ts";
import { retrieveTerminalGardenGrounding, withGardenConnections } from "../hermes/terminal-garden-grounding.ts";
import { planTask } from "../hermes/task-plan.ts";
import { fetchWeatherForecast } from "../weather/forecast.ts";
import {
  parseWeatherChatIntent,
  weatherResultsMessage,
} from "../weather/chat-intent.ts";
import {
  scheduledChatConfirmationText,
  type ScheduledChatReceipt,
} from "../schedules/types.ts";

export const DIRECT_BACKEND = "direct-provider";

interface ActiveDirectProviderTurn {
  clientMessageId: string;
  controller: AbortController;
  stopRequested: boolean;
}

const directProviderGlobal = globalThis as typeof globalThis & {
  __breadboardActiveDirectProviderTurns?: Map<number | string, ActiveDirectProviderTurn>;
};
const activeDirectProviderTurns =
  directProviderGlobal.__breadboardActiveDirectProviderTurns ??=
    new Map<number | string, ActiveDirectProviderTurn>();

/**
 * Stop is the one operation that owns provider cancellation. Closing a page or
 * its response stream only removes a viewer; the server keeps consuming and
 * persisting the turn so another view can observe it later.
 */
export function abortDirectProviderTurn(
  conversationId: number,
  inlineTurnId?: string,
): { clientMessageId: string } | null {
  const active = activeDirectProviderTurns.get(inlineTurnId ? `${conversationId}:${inlineTurnId}` : conversationId);
  if (!active) return null;
  active.stopRequested = true;
  active.controller.abort(new DOMException("Stopped by the user.", "AbortError"));
  return { clientMessageId: active.clientMessageId };
}

/** History depth sent to the provider. The store caps this at 30. */
const HISTORY_MESSAGES = 20;
/** Most model responses in one turn that may ask for a memory lookup. */
const MEMORY_TOOL_ROUNDS = 3;

/** The thinking line shown while a memory lookup runs: ` for "dog vet visits"`. */
function memoryLookupLabel(call: { name: string; arguments: string }): string {
  try {
    const args = JSON.parse(call.arguments) as { query?: unknown };
    if (call.name === "read_chat") return " (reading an earlier chat)";
    return typeof args.query === "string" && args.query.trim() ? ` for "${args.query.trim().slice(0, 80)}"` : "";
  } catch {
    return "";
  }
}

export interface StartDirectTurnInput {
  request: Request;
  conversation: ConversationRow;
  clientMessageId: string;
  text: string;
  surface: HermesSurface;
  model?: unknown;
  reasoningEffort?: unknown;
  attachments?: ChatAttachment[];
  textSelection?: ChatTextSelectionReference;
  concurrentInline?: boolean;
  retry?: boolean;
  /** Groups a regenerated answer with the one it was regenerated from. */
  branchGroupId?: string;
  /** Internal result hand-back from a delegated agent, not a person's message. */
  internalAgentContinuation?: boolean;
  /** Schedule the app already created for this user-authored turn. */
  scheduledChatReceipt?: ScheduledChatReceipt;
  /** Client-observed beginning of the response, persisted for restored clocks. */
  responseStartedAt?: string;
  /**
   * The user had Concise on for this message. The legacy transport field
   * keeps older clients compatible while the product name changes.
   * so it has to reach the runtime-less pipeline too: a style that only applied
   * with Agent mode on would silently stop working when they switched it off.
   */
  adhdMode?: boolean;
  personalize?: boolean;
  pageTitle?: string;
  currentLocation?: CurrentLocationSnapshot;
  browserAccess?: BrowserTerminalAccess;
}

type DirectStreamEvent =
  | { type: "runtime"; backend: typeof DIRECT_BACKEND; model: string }
  | { type: "delta"; text: string }
  | { type: "verification"; verification: VerificationSummary }
  | { type: "thinking"; text: string }
  | { type: "usage"; usage: ChatTokenUsage }
  | { type: "error"; message: string };

function completedDirectResponse(message: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: "delta", text: message })}\n\n`,
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
      },
    },
  );
}

/**
 * The system prompt for a runtime-less turn.
 *
 * It states the shape of this turn rather than describing capability the model
 * does not have here. Without that, a plain provider turn answers as though it
 * still had the agent's tools — offering to read a folder, save a note, or
 * remember something — and the user is told an action happened that nothing
 * carried out.
 */
function directSystemPrompt(
  directMode: boolean,
  currentLocationContext = "",
  userText = "",
  referencedChatContext = "",
  persona = "",
  userId?: number,
): string {
  return [
    chatCorePrompt(userId),
    directMode ? systemPromptText("concise-mode", userId) : "",
    chatPlotGuide(directMode),
    systemPromptText("direct-provider", userId),
    currentLocationContext,
    referencedChatContext,
    persona,
    capsEmphasisSection({ userText }),
  ].filter(Boolean).join("\n\n");
}

function historyInput(
  messages: ConversationMessageRow[],
): EasyInputMessage[] {
  return messages
    .map((message) => ({ ...message, content: conversationMessageText(message) }))
    .filter(
      (message) =>
        message.content.trim().length > 0 &&
        (message.role === "user" || message.status === "complete"),
    )
    .map((message) =>
      message.role === "assistant"
        ? {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: message.content,
          }
        : { type: "message", role: "user", content: message.content },
    );
}

/** The newest user message, carrying whatever was attached to it. */
function currentUserInput(
  text: string,
  attachments: readonly ChatAttachment[],
): EasyInputMessage {
  // "The third screenshot" or "the second pdf" must resolve to the file in
  // that position; the blocks and image parts below keep the user's order but
  // nothing else says which came first, and image parts carry no filename.
  const manifest = attachmentOrderManifest(attachments);
  const attachedBlocks = attachments
    .flatMap((attachment) =>
      attachment.type === "text" || attachment.type === "document"
        ? [`--- ${attachment.context ? "Reader context" : "Attached file"}: ${attachment.name} ---\n${attachment.text}`]
        : attachment.type === "product"
          ? [
              `--- Selected product: ${attachment.name} ---\n${productAttachmentPromptText(attachment)}`,
            ]
        : attachment.type === "model"
          ? [
              `--- Attached file: ${attachment.name} ---\n${modelAttachmentPromptText(attachment)}`,
            ]
          : // Agent mode off has no tools, so the analyzer cannot run here. Said
            // plainly rather than left out: a song that reaches the model as
            // nothing at all is a song the model answers about from its title.
            attachment.type === "audio"
            ? [
                `--- Attached audio: ${attachment.name} ---\nYou cannot hear this file, and no ` +
                  `analysis of it is available in this mode. Say so rather than describing how it ` +
                  `sounds; turning agent mode on lets Breadboard measure it.`,
              ]
            : [],
    );
  const attachedText = [...(manifest ? [manifest] : []), ...attachedBlocks].join(
    "\n\n",
  );
  const images = attachments.filter(
    (attachment): attachment is Extract<ChatAttachment, { type: "image" }> =>
      attachment.type === "image",
  );
  if (!images.length) {
    return {
      type: "message",
      role: "user",
      content: attachedText ? `${attachedText}\n\n---\n\n${text}` : text,
    };
  }
  return {
    type: "message",
    role: "user",
    content: [
      {
        type: "input_text",
        text: attachedText ? `${attachedText}\n\n---\n\n${text}` : text,
      },
      ...images.map((image) => ({
        type: "input_image" as const,
        image_url: image.dataUrl,
        detail: "auto" as const,
      })),
    ],
  };
}

function selectedModel(value: unknown, userId: number): string {
  return typeof value === "string" && value.trim() ? value.trim() : selectedModelForUser(userId);
}

/**
 * Reserve the turn, stream the provider's answer, and finish the turn with what
 * actually arrived. The returned stream is the response body; the conversation
 * store is written by the stream itself, so an aborted read still persists the
 * partial answer rather than leaving a pending assistant message behind.
 */
/** The Garden a direct conversation belongs to, when the user still owns it. */
function directGardenSlug(conversation: ConversationRow): string | null {
  if (conversation.default_garden_id === null) return null;
  const row = db
    .prepare("SELECT slug FROM clusters WHERE id = ? AND user_id = ?")
    .get(conversation.default_garden_id, conversation.user_id) as { slug: string } | undefined;
  return row?.slug ?? null;
}

export async function startDirectProviderTurn(
  input: StartDirectTurnInput,
): Promise<Response> {
  if (input.surface !== input.conversation.surface) {
    throw new ApiError(
      403,
      "surface_scope_mismatch",
      "This conversation is bound to a different assistant surface.",
    );
  }
  const model = selectedModel(input.model, input.conversation.user_id);
  const deciding = model === DECISIONS_MODEL;
  const referenceCommand = parseChatReferenceCommand(input.text);
  if (referenceCommand.keys.length > 1) {
    throw new ApiError(
      400,
      "multiple_chat_references",
      "Attach one referenced chat per message.",
    );
  }
  const explicitChatReference = referenceCommand.keys.length === 1
    ? retrieveExplicitCrossConversationContext({
        userId: input.conversation.user_id,
        currentConversationId: input.conversation.id,
        query: input.text,
      })
    : null;
  if (referenceCommand.keys.length === 1 && conversationIsTemporary(input.conversation)) {
    throw new ApiError(
      409,
      "temporary_chat_reference_unavailable",
      "A temporary chat cannot read another chat. Start or open a saved chat to use Reference.",
    );
  }
  if (referenceCommand.keys.length === 1 && !explicitChatReference) {
    throw new ApiError(
      404,
      "chat_reference_not_found",
      "That referenced chat could not be found. Choose it again from the Reference tab.",
    );
  }
  const questionText = referenceCommand.userText || (
    referenceCommand.keys.length === 1
      ? "Summarize the referenced chat."
      : input.text
  );
  const selectedQuote = chatSelectionText(input.textSelection);
  const requestText = input.textSelection
    ? chatTextSelectionQuestionPrompt(questionText, input.textSelection)
    : questionText;
  // A live agent run owns the assistant slot and its own event stream. Sending a
  // provider turn into the same conversation would interleave two answers.
  const inlineTurnId = input.concurrentInline && input.textSelection?.mode === "inline" ? input.clientMessageId : undefined;
  const runtimeSession = getRuntimeSessionByConversation(input.conversation.id, inlineTurnId);
  if (runtimeSession && getActiveRuntimeRun(runtimeSession.id)) {
    throw new ApiError(
      409,
      "run_already_active",
      "This chat is still working on the previous message. Stop it or wait for it to finish.",
    );
  }

  const attachments = input.attachments ?? [];
  let reservation;
  try {
    reservation = reserveConversationTurn({
      conversation: input.conversation,
      clientMessageId: input.clientMessageId,
      surface: input.surface,
      content: input.text,
      metadata: {
        backend: DIRECT_BACKEND,
        ...(deciding ? { decisionTurn: true } : {}),
        ...(input.textSelection ? { textSelection: input.textSelection } : {}),
        attachmentNames: attachments.map((attachment) => attachment.name),
        attachments: chatMessageAttachments(attachments),
        ...(input.responseStartedAt
          ? { responseStartedAt: input.responseStartedAt }
          : {}),
        ...(input.branchGroupId ? { branchGroupId: input.branchGroupId } : {}),
        ...(input.internalAgentContinuation
          ? { internalAgentContinuation: true }
          : {}),
        ...(input.scheduledChatReceipt
          ? { scheduledChatReceipt: input.scheduledChatReceipt }
          : {}),
        ...(explicitChatReference
          ? { referencedConversationId: explicitChatReference.publicId }
          : {}),
      },
    });
  } catch (error) {
    throw error instanceof ConversationStoreError
      ? new ApiError(error.status, error.code, error.message)
      : error;
  }
  const preDispatchReserved =
    !reservation.isNew &&
    isPreDispatchReservedAssistant(reservation.assistantMessage);
  if (!deciding && shouldGenerateConversationTitleForTurn({
    currentTitle: reservation.conversation.title,
    userOrderIndex: reservation.userMessage.order_index,
    reservationIsNew: reservation.isNew,
    preDispatchReserved,
    isInlineQuestion: input.textSelection?.mode === "inline",
  })) {
    const { baseURL } = resolveChatmockBaseUrl(input.request);
    const titledConversation = await generateAndApplyConversationTitle({
      conversation: reservation.conversation,
      firstPrompt: questionText,
      model: input.model,
      baseUrl: baseURL,
    });
    if (titledConversation) {
      reservation = { ...reservation, conversation: titledConversation };
      input = { ...input, conversation: titledConversation };
    }
  }
  if (
    conversationTurnWasCancelled(
      input.conversation.id,
      input.clientMessageId,
    )
  ) {
    throw new ApiError(409, "turn_cancelled", "This turn was stopped.");
  }
  if (!reservation.isNew) {
    const assistant = reservation.assistantMessage;
    if (assistant.status === "pending") {
      throw new ApiError(
        409,
        "turn_already_pending",
        "That message is already being answered.",
      );
    }
    if (assistant.status === "complete") {
      throw new ApiError(
        409,
        "turn_already_complete",
        "That message was already answered.",
      );
    }
    if (!input.retry) {
      throw new ApiError(
        409,
        "turn_requires_retry",
        "This failed turn requires an explicit retry.",
      );
    }
    retryAssistantMessage(
      input.conversation.id,
      input.clientMessageId,
      undefined,
      {
        ...(input.responseStartedAt
          ? { responseStartedAt: input.responseStartedAt }
          : {}),
        ...(input.branchGroupId ? { branchGroupId: input.branchGroupId } : {}),
        ...(input.scheduledChatReceipt
          ? { scheduledChatReceipt: input.scheduledChatReceipt }
          : {}),
        ...(explicitChatReference
          ? { referencedConversationId: explicitChatReference.publicId }
          : {}),
      },
    );
  }

  const hyperframesDelivery = !deciding && await deliverCompletedHyperframes({
    userId: input.conversation.user_id, conversationId: input.conversation.id,
    clientMessageId: input.clientMessageId, continuationText: input.text,
    internalAgentContinuation: input.internalAgentContinuation,
  });
  if (hyperframesDelivery) return completedDirectResponse(hyperframesDelivery.content);

  // Scheduling is a Breadboard action that has already succeeded by the time
  // this turn arrives. Even with Agent mode off, acknowledge that app-owned
  // action directly instead of asking a tool-less provider to perform it.
  if (input.scheduledChatReceipt) {
    const message = scheduledChatConfirmationText(input.scheduledChatReceipt);
    completeAssistantMessage({
      conversationId: input.conversation.id,
      clientMessageId: input.clientMessageId,
      content: message,
      metadata: {
        backend: DIRECT_BACKEND,
        scheduledChatReceipt: input.scheduledChatReceipt,
        responseDurationMs: 0,
      },
    });
    return completedDirectResponse(message);
  }

  const weatherIntent =
    !deciding &&
    !input.internalAgentContinuation &&
    !explicitChatReference &&
    attachments.length === 0
      ? parseWeatherChatIntent(requestText)
      : null;
  if (weatherIntent) {
    try {
      const forecast = await fetchWeatherForecast(weatherIntent);
      const message = weatherResultsMessage(forecast.display);
      completeAssistantMessage({
        conversationId: input.conversation.id,
        clientMessageId: input.clientMessageId,
        content: message,
        metadata: {
          backend: DIRECT_BACKEND,
          responseDurationMs: 0,
          weatherForecast: {
            source: forecast.source,
            location: forecast.display.location,
            dates: forecast.display.days.map((day) => day.date),
          },
        },
      });
      scheduleMemoryProfileSynthesisForConversation({
        conversationId: input.conversation.id,
        outcome: "completed",
      });
      return completedDirectResponse(message);
    } catch {
      // Direct mode still has its ordinary provider fallback when the forecast
      // endpoint cannot satisfy the request.
    }
  }

  const effort = normalizeAssistantReasoningEffort(input.reasoningEffort);
  const startedAtMs = Date.now();
  let reasoning = "";
  let answerModel: string | undefined;
  let responseHeaders: Headers | undefined;

  const replyVerification = (complete: boolean) =>
    complete && responseHeaders ? providerReplyVerification(responseHeaders, answerModel) : modelVerification(null);

  const finish = (
    status: "complete" | "failed" | "aborted",
    content: string,
    usage: ChatTokenUsage | null,
    error?: string,
  ) => {
    const metadata = {
      backend: DIRECT_BACKEND,
      ...(input.textSelection ? { textSelection: input.textSelection } : {}),
      model,
      verification: replyVerification(status === "complete"),
      literalTeachingText: preservesLiteralTeachingText(requestText),
      ...(reasoning ? { reasoning } : {}),
      responseDurationMs: Math.max(0, Date.now() - startedAtMs),
      ...(input.branchGroupId ? { branchGroupId: input.branchGroupId } : {}),
    };
    try {
      if (status === "complete") {
        completeAssistantMessage({
          conversationId: input.conversation.id,
          clientMessageId: input.clientMessageId,
          content,
          metadata,
          ...(usage ? { tokenUsage: usage } : {}),
        });
        scheduleMemoryProfileSynthesisForConversation({
          conversationId: input.conversation.id,
          outcome: "completed",
        });
      } else {
        failAssistantMessage({
          conversationId: input.conversation.id,
          clientMessageId: input.clientMessageId,
          status,
          content,
          ...(error ? { error } : {}),
          metadata,
        });
      }
    } catch {
      // The turn may already be terminal (a racing abort). The stored answer is
      // the one that was written first either way.
    }
  };

  // This controller is server-owned. A browser response is merely one viewer;
  // only the explicit session abort route is allowed to stop the provider.
  if (
    conversationTurnWasCancelled(
      input.conversation.id,
      input.clientMessageId,
    )
  ) {
    throw new ApiError(409, "turn_cancelled", "This turn was stopped.");
  }
  const providerAbort = new AbortController();
  const activeDirectTurn: ActiveDirectProviderTurn = {
    clientMessageId: input.clientMessageId,
    controller: providerAbort,
    stopRequested: false,
  };
  const directTurnKey = inlineTurnId ? `${input.conversation.id}:${inlineTurnId}` : input.conversation.id;
  activeDirectProviderTurns.set(directTurnKey, activeDirectTurn);
  const releaseDirectTurn = () => {
    if (activeDirectProviderTurns.get(directTurnKey) === activeDirectTurn) {
      activeDirectProviderTurns.delete(directTurnKey);
    }
  };

  let stream: AsyncIterable<ResponseStreamEvent>;
  // Set when this turn may search memory again (memory-tools.ts): what the
  // stream loop needs to answer the model's memory calls and continue.
  let memoryFollowUp: null | {
    client: OpenAI;
    body: ResponseCreateParamsStreaming;
    query: Parameters<typeof runMemoryTool>[2];
  } = null;
  try {
    if (deciding) {
      const { answerDecisionTurn } = await import("../decisions/conversation.ts");
      const result = await answerDecisionTurn({
        conversation: input.conversation, clientMessageId: input.clientMessageId,
        orderIndex: reservation.userMessage.order_index, text: questionText, attachments,
        selectedText: [selectedQuote, explicitChatReference
          ? composeExplicitCrossConversationContext(explicitChatReference) : ""].filter(Boolean).join("\n\n"),
        personalize: input.personalize === true, internal: input.internalAgentContinuation,
        metadata: { branchGroupId: input.branchGroupId, textSelection: input.textSelection },
      }, { baseURL: resolveChatmockBaseUrl(input.request).baseURL, signal: providerAbort.signal });
      releaseDirectTurn();
      return result;
    }
    const previousMessages = listRecentConversationMessages(input.conversation.id, HISTORY_MESSAGES)
      .filter(message => message.client_message_id !== input.clientMessageId);
    const history = historyInput(previousMessages);
    const feedback = input.internalAgentContinuation ? "" :
      answerFeedbackContext(input.conversation, previousMessages.filter(message => message.order_index < reservation.userMessage.order_index), input.textSelection?.sourceMessageId);
    const { baseURL } = resolveChatmockBaseUrl(input.request);
    const client = new OpenAI({
      baseURL,
      apiKey: process.env.OPENAI_API_KEY || "local",
    });
    // What the user told Breadboard in other chats (history-recall.ts). Agent
    // mode off is the default for many people, and this path had no memory of
    // other chats at all. Started first so its model call overlaps the lookups
    // below.
    const earlierChats = input.internalAgentContinuation ? Promise.resolve("") : earlierChatContext({
      userId: input.conversation.user_id, conversationId: input.conversation.id, surface: input.surface,
      gardenId: input.conversation.default_garden_id, query: questionText, personalize: input.personalize === true,
      temporary: input.conversation.temporary, internal: input.internalAgentContinuation,
      suppliedSubject: Boolean(attachments.length || input.textSelection || input.pageTitle),
      selectedQuote,
      hasConversation: previousMessages.some(message => message.role === "user"),
    }).catch(() => "");
    const personalContext = personalTurnPrompt({
      userId:input.conversation.user_id, conversationId:input.conversation.id, surface:input.surface,
      gardenId:input.conversation.default_garden_id, query:questionText, personalize:input.personalize === true,
      focus:input.pageTitle || input.textSelection?.sourceTitle,
      temporary:input.conversation.temporary, internal:input.internalAgentContinuation,
    });
    // The same Garden evidence an agent turn gets: the open Garden searched in
    // full, the user's other Gardens for passages naming what was asked, and
    // the bridge to pages on other subjects resting on the same idea. Without
    // it, switching Agent mode off cut every answer off from the Gardens.
    const studyMessages = input.textSelection?.mode === "inline"
      ? withSelectionPair(previousMessages, input.conversation.id, reservation.userMessage.order_index, input.textSelection.sourceMessageId)
      : previousMessages;
    const inlineBranch = input.textSelection?.mode === "inline"
      ? inlineQuestionTrail(studyMessages, input.conversation.id, reservation.userMessage.order_index, input.textSelection.sourceMessageId)
      : undefined;
    const priorRequests = inlineBranch?.questions ?? previousMessages.filter(message => message.role === "user").slice(-5).map(message => message.content);
    const activeGardenSlug = directGardenSlug(input.conversation);
    const resume = input.internalAgentContinuation || input.textSelection || attachments.length
      ? "" : interruptedReplyContext(questionText, input.conversation, reservation.userMessage.order_index);
    const gardenGrounding = input.internalAgentContinuation || resume
      ? null
      : await retrieveTerminalGardenGrounding({
          userId: input.conversation.user_id,
          request: questionText,
          plan: planTask({ request: questionText, authenticated: true }),
          hasAttachments: attachments.length > 0,
          activeGardenSlug,
          personalize: input.personalize === true && !input.conversation.temporary,
          bridge: input.personalize === true && !input.conversation.temporary,
          priorRequests: inlineBranch?.recall ?? priorRequests,
          selection: selectedQuote,
        }).catch(() => null);
    const [earlierContext, personalEvidence] = await Promise.all([earlierChats, personalContext]);
    // A request about the user's own past may search memory again before it
    // answers (memory-tools.ts): the recall block above is one search, made
    // before the model has thought about the question.
    const memoryQuery = {
      userId: input.conversation.user_id, conversationId: input.conversation.id, surface: input.surface,
      gardenId: input.conversation.default_garden_id, query: questionText, personalize: input.personalize === true,
      temporary: input.conversation.temporary, internal: input.internalAgentContinuation,
    };
    const memoryTools = !input.internalAgentContinuation && personalContextPermitted(memoryQuery)
      && (Boolean(earlierContext) || looksPersonal(questionText))
      ? memoryToolsForResponses(screenMemoryForTurn(memoryQuery))
      : null;
    const continuity = input.adhdMode || input.internalAgentContinuation ? "" : studyContinuity(questionText, {
      messages: studyMessages, conversationId: input.conversation.id,
      before: reservation.userMessage.order_index, selection: input.textSelection,
    });
    const replyStyle = input.adhdMode || input.internalAgentContinuation ? "" : replyDepthPolicy(questionText, priorRequests,
      Boolean(activeGardenSlug || input.textSelection || continuity || attachments.some(a => a.context === "pdf")),
      input.textSelection);
    const focusedRequest = inlineBranch?.anchor && input.textSelection
      ? chatTextSelectionQuestionPrompt(questionText, input.textSelection, undefined, [], inlineBranch.anchor)
      : requestText;
    const modelAttachments = directReaderAttachments(await prepareReaderAttachments({
      attachments, question: questionText, clusterSlug: activeGardenSlug,
    }));
    const requestBody = {
      model,
      instructions: directSystemPrompt(
        input.adhdMode === true,
        input.internalAgentContinuation
          ? ""
          : renderCurrentLocationContext({
              request: requestText,
              location: input.currentLocation,
            }),
        questionText,
        explicitChatReference
          ? composeExplicitCrossConversationContext(explicitChatReference)
          : "",
        botTurnPersona({ userId: input.conversation.user_id, conversationPublicId: input.conversation.public_id, text: requestText, tools: false, inRoom: Boolean(input.conversation.buzz_room_id) }),
        input.conversation.user_id,
      )
        + (resume ? "\n\n" + resume : "")
        + (feedback ? "\n\n" + feedback : "")
        + (gardenGrounding?.context ? "\n\n" + gardenGrounding.context : "")
        + (earlierContext ? "\n\n" + earlierContext : "")
        + (memoryTools ? "\n\n" + MEMORY_TOOLS_GUIDE : "")
        + (personalEvidence ? "\n\n" + personalEvidence : "")
        + (attachments.some(item => item.type === "image") ? "\n\n" + imageAnnotationPrompt(attachments, reservation.userMessage) : "")
        + "\n\n" + await browserTerminalPrompt(input.surface !== "quartz_ai" ? input.browserAccess : undefined, false, { userId: input.conversation.user_id })
        + (continuity ? "\n\n" + continuity : "")
        + (replyStyle ? "\n\n" + replyStyle : ""),
      input: [
        ...history,
        currentUserInput(withGardenConnections(focusedRequest, gardenGrounding?.connections), modelAttachments),
      ],
      stream: true,
      store: false,
      ...(memoryTools ? { tools: memoryTools } : {}),
      ...(effort !== "none"
        ? {
            reasoning: {
              effort: toOpenAiReasoningEffort(effort),
              summary: "auto" as const,
            },
          }
        : {}),
    } satisfies ResponseCreateParamsStreaming;
    if (memoryTools) memoryFollowUp = { client, body: requestBody, query: memoryQuery };
    const result = await client.responses.create(requestBody, {
      signal: providerAbort.signal,
    }).withResponse().catch(async (error: unknown) => {
      // A provider that rejects the memory tools (HTTP 400) still answers
      // from the recall block above; the lookups are an extra, not the turn.
      if (!memoryFollowUp || providerAbort.signal.aborted || (error as { status?: number })?.status !== 400) throw error;
      memoryFollowUp = null;
      return client.responses.create({ ...requestBody, tools: undefined }, { signal: providerAbort.signal }).withResponse();
    });
    stream = result.data;
    responseHeaders = result.response.headers;
  } catch (error) {
    const stopped = activeDirectTurn.stopRequested;
    const message =
      error instanceof Error
        ? error.message
        : "The model provider could not be reached.";
    finish(stopped ? "aborted" : "failed", "", null, stopped ? "cancelled_by_user" : message);
    releaseDirectTurn();
    if (!stopped && error instanceof ApiError) throw error;
    recordAuditEvent({
      eventType: "direct_provider.failed",
      userId: input.conversation.user_id,
      payload: {
        conversationPublicId: input.conversation.public_id,
        surface: input.surface,
        model,
      },
    });
    throw new ApiError(
      stopped ? 409 : 502,
      stopped ? "direct_provider_stopped" : "direct_provider_unavailable",
      stopped ? "The answer was stopped." : message,
    );
  }

  recordAuditEvent({
    eventType: "direct_provider.message_submitted",
    userId: input.conversation.user_id,
    payload: {
      conversationPublicId: input.conversation.public_id,
      clientMessageId: input.clientMessageId,
      surface: input.surface,
      model,
      reasoningEffort: effort,
    },
  });

  const encoder = new TextEncoder();
  let settled = false;
  let writable = true;
  // Outside the stream so a cancelled turn stores the text that did arrive rather
  // than an empty message — the same thing the agent pipeline does on abort.
  let answer = "";
  let usage: ChatTokenUsage | null = null;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emDash = createEmDashFilter();
      let failure: string | null = null;
      // A reader that went away closes the stream under us. The answer still has
      // to be accumulated and stored, so a failed write only stops writing.
      const emit = (event: DirectStreamEvent) => {
        if (!writable) return;
        try {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
          );
        } catch {
          writable = false;
        }
      };
      const emitAnswer = (text: string) => {
        const filtered = emDash.push(text);
        if (!filtered) return;
        answer += filtered;
        emit({ type: "delta", text: filtered });
      };

      emit({ type: "runtime", backend: DIRECT_BACKEND, model });
      // Providers that deliver a message only as a finished item rather than as
      // deltas would otherwise store an empty answer. See responses-stream-text.
      const answerRecovery = createResponseTextRecovery();
      const thinkingRecovery = createResponseTextRecovery();
      try {
        // Memory lookups (memory-tools.ts): when the model asks for one, run
        // it, then continue the same answer with the result. Bounded rounds;
        // the last round offers no tools, so it has to answer.
        let current: AsyncIterable<ResponseStreamEvent> = stream;
        let continued: ResponseCreateParamsStreaming["input"] = memoryFollowUp
          ? [...(memoryFollowUp.body.input as unknown as unknown[])] as ResponseCreateParamsStreaming["input"]
          : [];
        for (let round = 0; ; round += 1) {
        const calls: Array<{ call_id: string; name: string; arguments: string }> = [];
        for await (const event of current) {
          if (event.type === "response.output_item.done" && event.item.type === "function_call") {
            calls.push({ call_id: event.item.call_id, name: event.item.name, arguments: event.item.arguments });
            continue;
          }
          if ("response" in event && typeof event.response?.model === "string" && event.response.model.trim()) {
            answerModel = event.response.model;
          }
          if (event.type === "response.output_text.delta") {
            answerRecovery.recordStreamed(event.output_index, event.delta);
            emitAnswer(event.delta);
          } else if (
            event.type === "response.reasoning_summary_text.delta" ||
            event.type === "response.reasoning_text.delta"
          ) {
            thinkingRecovery.recordStreamed(event.output_index, event.delta);
            reasoning += event.delta;
            persistAssistantProgress({
              conversationId: input.conversation.id,
              clientMessageId: input.clientMessageId, reasoning,
            });
            emit({ type: "thinking", text: event.delta });
          } else if (event.type === "response.output_item.done") {
            const missingThinking = thinkingRecovery.missingFrom(
              event.output_index,
              reasoningTextFromOutputItem(event.item),
            );
            if (missingThinking) {
              reasoning += missingThinking;
              persistAssistantProgress({
                conversationId: input.conversation.id,
                clientMessageId: input.clientMessageId, reasoning,
              });
              emit({ type: "thinking", text: missingThinking });
            }
            const missingAnswer = answerRecovery.missingFrom(
              event.output_index,
              assistantTextFromOutputItem(event.item),
            );
            if (missingAnswer) emitAnswer(missingAnswer);
          } else if (
            event.type === "response.completed" ||
            event.type === "response.incomplete"
          ) {
            usage = chatTokenUsageFromResponse(event.response) ?? usage;
          } else if (event.type === "response.failed") {
            usage = chatTokenUsageFromResponse(event.response) ?? usage;
            const response = event.response as unknown as {
              error?: { message?: unknown };
            };
            failure =
              typeof response.error?.message === "string"
                ? response.error.message
                : "The model provider ended the response with an error.";
          }
        }
        if (!calls.length || !memoryFollowUp || failure || activeDirectTurn.stopRequested) break;
        const outputs: unknown[] = [];
        for (const call of calls) {
          const note = `\n\nLooking through memory${memoryLookupLabel(call)}…\n`;
          reasoning += note;
          emit({ type: "thinking", text: note });
          const output = await runMemoryTool(call.name, call.arguments, memoryFollowUp.query);
          outputs.push(
            { type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments },
            { type: "function_call_output", call_id: call.call_id, output },
          );
        }
        persistAssistantProgress({ conversationId: input.conversation.id, clientMessageId: input.clientMessageId, reasoning });
        continued = [...(continued as unknown as unknown[]), ...outputs] as ResponseCreateParamsStreaming["input"];
        const last = round + 1 >= MEMORY_TOOL_ROUNDS;
        const followUp = memoryFollowUp;
        current = await followUp.client.responses.create(
          { ...followUp.body, ...(last ? { tools: undefined } : {}), input: continued },
          { signal: providerAbort.signal },
        ).catch((error: unknown) => {
          if (last || providerAbort.signal.aborted || (error as { status?: number })?.status !== 400) throw error;
          // Rejected with tools attached: finish the answer without them.
          return followUp.client.responses.create(
            { ...followUp.body, tools: undefined, input: continued },
            { signal: providerAbort.signal },
          );
        });
        }
      } catch (error) {
        if (!activeDirectTurn.stopRequested) {
          failure =
            error instanceof Error
              ? error.message
              : "The response stream ended unexpectedly.";
        }
      }

      const held = emDash.flush();
      if (held) {
        answer += held;
        emit({ type: "delta", text: held });
      }
      if (!failure && isBareProviderError(answer)) failure = answer.trim();
      // A direct reply has no task to continue later, so a spent allowance is
      // named the same way as elsewhere without promising an automatic retry.
      if (failure && isUsageLimitFailure(failure)) {
        const resetAt = usageLimitResetFromText(failure) ?? undefined;
        failure = usageLimitNotice({ providerLabel: usageLimitProvider(model, failure).label, resumeAt: resetAt, resetKnown: resetAt !== undefined, automatic: false });
      }
      if (usage) {
        emit({
          type: "usage",
          usage: {
            ...usage,
            responseDurationMs: Math.max(0, Date.now() - startedAtMs),
          },
        });
      }
      emit({ type: "verification", verification: replyVerification(!failure && !activeDirectTurn.stopRequested) });
      if (failure) emit({ type: "error", message: failure });
      if (!settled) {
        settled = true;
        // A stream that failed with text already on screen is a partial answer,
        // not a lost turn: it is stored as what arrived so a reload shows the
        // same transcript the user just read.
        finish(
          activeDirectTurn.stopRequested
            ? "aborted"
            : failure
              ? "failed"
              : "complete",
          answer,
          usage,
          activeDirectTurn.stopRequested
            ? "cancelled_by_user"
            : failure ?? undefined,
        );
      }
      releaseDirectTurn();
      if (!writable) return;
      try {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch {
        writable = false;
      }
    },
    cancel() {
      // The browser stopped reading because its viewer navigated or reloaded.
      // `start()` keeps draining the provider and writing the durable answer.
      // Explicit Stop reaches `abortDirectProviderTurn` through the abort API.
      writable = false;
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Breadboard-AI-Backend": DIRECT_BACKEND,
    },
  });
}
