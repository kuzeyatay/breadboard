// Turning an inbound WhatsApp message into a real Breadboard chat.
//
// This is the reason Breadboard drives the Baileys bridge directly instead of
// running `hermes gateway`: the gateway would answer from its own private
// session store, so nothing would ever appear in the app. Here the message goes
// through exactly the pipeline the browser uses — `createConversation` +
// `resolveConversationRuntime` + `startConversationTurn` — so the chat shows up
// in the Terminal's Recents, carries the same memory, capabilities and audit
// trail, and can be reopened and continued by hand.
//
// A WhatsApp thread maps to one conversation per local calendar day.
// An explicit /new can still start a fresh chat within the day.

import { wakeAgentRuntime } from "../agent-runtime/wake.ts";
import { acknowledgePrimaryPhoneWork } from "../conversations/primary-acknowledgment.ts";
import { primaryPhoneTarget } from "../messaging/primary-target.ts";
import { ensurePrimaryConversation } from "../conversations/primary.ts";
import { PRIMARY_ORIGIN_LABEL } from "../conversations/origin-label.ts";
import {
  deliverLateAssistantReply,
  LATE_REPLY_MAX_WAIT_MS,
} from "../conversations/late-reply.ts";
import db from "../db.ts";
import { prepareWhatsAppAttachments } from "../messaging-attachments/prepare.ts";
import {
  createConversation,
  appendConversationAssistantMessage,
  getConversationMessageByClientId,
  deleteConversation,
  getConversationById,
  listConversationMessages,
  presentConversationMessage,
  type ConversationRow,
} from "../conversations/store.ts";
import { startConversationTurn } from "../conversations/turn-service.ts";
import { startSessionEventPump } from "../hermes/event-stream.ts";
import { requireEnabled } from "../hermes/route-core.ts";
import { getHermesUserSettings } from "../hermes/runtime-store.ts";
import { resolveConversationRuntime } from "../hermes/session-service.ts";
import { whatsAppReplyPrefix, whatsAppTimings } from "./config.ts";
import {
  contactLabel,
  conversationTitleFor,
  isGroupChat,
  normalizeWhatsAppIdentifier,
  senderIsAllowed,
} from "./identity.ts";
import {
  conversationIsSameDay,
  messageText,
  HELP_TEXT,
  MAX_REPLY_CHARS,
} from "./inbound-policy.ts";
import { handleInboundReview } from "../review/delivery.ts";
import type { WhatsAppInboundMessage } from "./bridge.ts";
import type { WhatsAppStore } from "./store.ts";

export type WhatsAppRouteOutcome =
  | { status: "replied"; reply: string; conversationId: string }
  | { status: "ignored"; reason: string }
  | { status: "failed"; reply: string; reason: string; lateReply?: WhatsAppLateReply };

export interface WhatsAppLateReply {
  conversationId: number;
  clientMessageId: string;
}

export interface RouteDependencies {
  store: WhatsAppStore;
  acknowledge?: (text: string) => Promise<void>;
  now?: () => Date;
}

/**
 * Wait for the turn the pump is persisting. Polling the durable transcript (as
 * opposed to subscribing to the stream) means a reply is still delivered if this
 * process restarts mid-answer and another poll picks the conversation up.
 */
async function awaitAssistantReply(
  conversationId: number,
  clientMessageId: string,
  timeoutMs: number,
): Promise<{ status: "complete" | "failed" | "aborted" | "timeout"; content: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const message = getConversationMessageByClientId(conversationId, clientMessageId, "assistant");
    if (message && message.status !== "pending") {
      return { status: message.status, content: message.content };
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return { status: "timeout", content: "" };
}

/**
 * Route one inbound WhatsApp message. Returns the text to send back, or an
 * `ignored` outcome when the message must not produce a reply at all.
 */
export async function routeWhatsAppMessage(
  message: WhatsAppInboundMessage,
  deps: RouteDependencies,
): Promise<WhatsAppRouteOutcome> {
  const { store } = deps;
  const settings = store.settings();

  if (settings.ownerUserId === null) {
    return { status: "ignored", reason: "no_owner" };
  }
  const ownerUserId = settings.ownerUserId;
  if (!senderIsAllowed(message.senderId, settings.allowedNumbers, settings.mode)) {
    return { status: "ignored", reason: "not_allowed" };
  }

  const prefix = whatsAppReplyPrefix();
  if (prefix && message.body.startsWith(prefix)) {
    // Our own reply came back as an inbound self-chat message.
    return { status: "ignored", reason: "own_reply" };
  }

  const text = messageText(message);
  if (!text) return { status: "ignored", reason: "empty" };

  const command = message.hasMedia ? "" : text.trim().toLowerCase();
  if (command === "/help") {
    return { status: "replied", reply: HELP_TEXT, conversationId: "" };
  }

  // A message arriving while a review question is open in this thread is an
  // answer to that question, not the start of a chat. Grading it here — before
  // any conversation is created — is what stops "3" from being routed to the
  // assistant as an inscrutable one-word prompt.
  const review = message.hasMedia ? null : await handleInboundReview({ chatId: message.chatId, text });
  if (review) {
    return { status: "replied", reply: review.reply, conversationId: "" };
  }

  const label = contactLabel(message);
  store.upsertChat({
    chatId: message.chatId,
    userId: ownerUserId,
    contactLabel: label,
    contactNumber: normalizeWhatsAppIdentifier(message.senderId || message.chatId),
    isGroup: message.isGroup || isGroupChat(message.chatId),
  });

  const forceNew = command === "/new";
  let createdConversation: ConversationRow | null = null;

  try {
    // Fail before creating anything when the runtime is off, so a stopped runtime
    // answers WhatsApp with a reason instead of leaving an empty chat behind.
    requireEnabled();
    const ownerThread = !message.isGroup && !isGroupChat(message.chatId) && primaryPhoneTarget(ownerUserId, "whatsapp") === message.chatId;
    await acknowledgePrimaryPhoneWork(ownerThread && !forceNew, text, `whatsapp-${message.messageId}`, deps.acknowledge);
    const attachments = await prepareWhatsAppAttachments(ownerUserId, message);

    // Hermes is an on-demand service: after a few quiet minutes the supervisor
    // stops it, and only a lease can start it again — which this gateway
    // process cannot take itself. Wake it (via the dashboard) before anything
    // is created, so the turn below finds a live runtime. `/new` skips the
    // wait: it only names a fresh chat, no turn runs.
    if (!forceNew) await wakeAgentRuntime("whatsapp-inbound");

    const { conversation, created } = db.transaction(() => {
      // A reminder may have opened today's chat while the runtime was waking.
      // Read the current binding and claim it atomically with outbound sends.
      const now = deps.now?.() ?? new Date();
      const chat = store.getChat(message.chatId)!;
      if (!chat.is_group && primaryPhoneTarget(ownerUserId, "whatsapp") === message.chatId) {
        const conversation = ensurePrimaryConversation(ownerUserId);
        store.bindConversation(message.chatId, conversation.id);
        return { conversation, created: false };
      }
      const existing =
        !forceNew && chat.conversation_id !== null
          ? getConversationById(chat.conversation_id)
          : null;
      const dailyConversation =
        existing !== null &&
        existing.user_id === ownerUserId &&
        existing.origin_label !== PRIMARY_ORIGIN_LABEL &&
        existing.surface === "dashboard_terminal" &&
        conversationIsSameDay(existing.created_at, now)
          ? existing
          : null;

      const conversation =
        dailyConversation ??
        createConversation({
          userId: ownerUserId,
          title: conversationTitleFor(label, forceNew ? "" : text),
          surface: "dashboard_terminal",
          originLabel: "WhatsApp",
          scopeKind: "global",
        });
      store.bindConversation(message.chatId, conversation.id);
      return { conversation, created: !dailyConversation };
    }).immediate();
    if (created) createdConversation = conversation;

    if (forceNew) {
      if (conversation.origin_label === PRIMARY_ORIGIN_LABEL) {
        const reply = "Sure, new subject. What's on your mind?";
        appendConversationAssistantMessage({
          conversation, clientMessageId: `whatsapp-new-subject-${message.messageId || Date.now()}`,
          surface: "dashboard_terminal", content: reply,
          metadata: { externalMessaging: true, externalMessagingChannel: "whatsapp", telegramNewSubject: true },
        });
        return { status: "replied", reply, conversationId: conversation.public_id };
      }
      return {
        status: "replied",
        reply: "Started a fresh chat. Send your first message.",
        conversationId: conversation.public_id,
      };
    }

    // Mirror the browser's ordering: attach the pump that persists the assistant
    // turn before the prompt is dispatched, so no early output can be missed.
    const runtime = await resolveConversationRuntime({
      conversation,
      surface: "dashboard_terminal",
      activeGardenSlug: null,
      activePageSlug: null,
    });
    startSessionEventPump(runtime);

    // WhatsApp has no model picker, so the owner's saved Intelligence choice is
    // the selection. Without this the turn falls through to the hardcoded
    // DEFAULT_MODEL, which answers from a different model than every other
    // surface — and fails outright when that model is the one the user moved
    // away from. `getHermesUserSettings` returns DEFAULT_MODEL when nothing is
    // stored, so an owner who never chose keeps the old behaviour.
    const preference = getHermesUserSettings(ownerUserId);

    const clientMessageId = `whatsapp-${message.messageId || `${message.chatId}-${Date.now()}`}`;
    const result = await startConversationTurn({
      conversation,
      clientMessageId,
      text,
      attachments,
      surface: "dashboard_terminal",
      // The chat is a Terminal chat like any other, so the surface alone would
      // have the agent answering as if the reader were looking at the app.
      surfaceContext: { deliveryChannel: "whatsapp" },
      model: preference.fallbackModel,
      reasoningEffort: preference.reasoningEffort,
      // Messaging has no composer switch, so every inbound phone turn uses
      // Breadboard's full inventory-aware router by default.
      superAgent: true,
    });

    if (!result.accepted) {
      if ("blocked" in result) {
        return {
          status: "failed",
          reason: "awaiting_permission",
          reply:
            "That needs a permission decision I can only take in the Breadboard app. Open the chat there to approve it.",
        };
      }
      if ("clarified" in result) {
        return {
          status: "replied",
          reply: result.message,
          conversationId: conversation.public_id,
        };
      }
      return {
        status: "failed",
        reason: "not_accepted",
        reply: "Breadboard could not start that turn. Try again in a moment.",
      };
    }

    const reply = await awaitAssistantReply(
      conversation.id,
      clientMessageId,
      whatsAppTimings().turnTimeoutMs,
    );

    if (reply.status === "complete" && reply.content.trim()) {
      return {
        status: "replied",
        reply: reply.content.trim().slice(0, MAX_REPLY_CHARS),
        conversationId: conversation.public_id,
      };
    }
    if (reply.status === "timeout") {
      return {
        status: "failed",
        reason: "timeout",
        reply:
          "That is taking a while. I will send the answer here when it finishes; it is also in the Breadboard app.",
        lateReply: { conversationId: conversation.id, clientMessageId },
      };
    }
    return {
      status: "failed",
      reason: reply.status,
      reply:
        reply.content.trim().slice(0, MAX_REPLY_CHARS) ||
        "That turn did not finish. Open the chat in Breadboard to see what happened.",
    };
  } catch (cause) {
    // A turn that failed before producing anything must not strand an empty
    // chat in Recents; the failure still reaches the sender as the reply below.
    // The dangling chat binding is fine — the next message finds no
    // conversation behind it and opens a fresh one.
    if (
      createdConversation &&
      listConversationMessages(createdConversation.id, {
        limit: 1,
        includePending: true,
      }).length === 0
    ) {
      try {
        deleteConversation(createdConversation);
      } catch {
        // Keeping the empty chat is better than losing the error reply.
      }
    }
    return {
      status: "failed",
      reason: "error",
      reply:
        cause instanceof Error
          ? `Breadboard could not answer: ${cause.message}`
          : "Breadboard could not answer that message.",
    };
  }
}

/**
 * Deliver the answer a timed-out inbound turn eventually produced. Runs
 * detached from the inbound drain so a slow turn never blocks the chat's
 * queue of later messages.
 */
export async function deliverWhatsAppLateReply(
  late: WhatsAppLateReply,
  onReply: (content: string) => Promise<void>,
): Promise<void> {
  const conversation = getConversationById(late.conversationId);
  if (!conversation || conversation.surface !== "dashboard_terminal") return;
  await deliverLateAssistantReply({
    clientMessageId: late.clientMessageId,
    listMessages: () =>
      listConversationMessages(conversation.id, { limit: 500 }).map(
        presentConversationMessage,
      ),
    onReply: (content) => onReply(content.slice(0, MAX_REPLY_CHARS)),
    maxWaitMs: LATE_REPLY_MAX_WAIT_MS,
  });
}
