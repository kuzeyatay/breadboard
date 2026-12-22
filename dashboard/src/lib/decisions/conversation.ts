import type { ChatAttachment } from "../chat-attachments.ts";
import { DECISIONS_MODEL } from "../ai-models.ts";
import { modelVerification } from "../hermes/evidence.ts";
import { ApiError } from "../hermes/route-core.ts";
import {
  completeAssistantMessage,
  conversationTurnWasCancelled,
  listRecentConversationMessages,
  type ConversationRow,
} from "../conversations/store.ts";
import { recallConversationHistory } from "../conversations/history-recall.ts";
import { refersToEarlierConversation } from "../conversations/earlier-chats.ts";
import { permitted } from "../personal-context/resolve.ts";
import { decideChat, decisionEventStream } from "./chat.ts";
import type { DecisionTransport } from "./luna.ts";

export async function answerDecisionTurn(
  input: {
    conversation: ConversationRow;
    clientMessageId: string;
    orderIndex: number;
    text: string;
    attachments: ChatAttachment[];
    selectedText?: string;
    personalize: boolean;
    internal?: boolean;
    metadata?: Record<string, unknown>;
  },
  transport: DecisionTransport,
): Promise<Response> {
  const started = Date.now();
  const { conversation, clientMessageId } = input;
  const conversationId = conversation.id;
  const memory = {
    userId: conversation.user_id,
    conversationId,
    query: input.text,
    surface: conversation.surface,
    temporary: conversation.temporary,
    gardenId: conversation.default_garden_id,
    personalize: input.personalize,
    internal: input.internal,
  };
  const mayRecall =
    permitted(memory) &&
    !conversation.buzz_room_id &&
    (refersToEarlierConversation(input.text) ||
      /\b(?:chat history|my history|past chats?|previous chats?|saved (?:history|memories|chats?)|what you know about me)\b/i.test(
        input.text,
      ));
  // Only free-form decisions can request context. No search is run for a
  // typed batch, even when the profile allows personalization.
  const reply = await decideChat(
    {
      text: input.text,
      attachments: input.attachments,
      selectedText: input.selectedText,
      context:
        input.orderIndex > 1
          ? async (scope) => {
              const prior = listRecentConversationMessages(conversationId, 10).filter(
                (row) => row.order_index < input.orderIndex && row.client_message_id !== clientMessageId,
              );
              if (scope === "lastQuestion")
                return prior.findLast((row) => row.role === "user")?.content.slice(0, 2000) ?? "";
              return prior
                .map((row) => row.role + " " + row.content.slice(0, 2000))
                .join("\n")
                .slice(-7000);
            }
          : undefined,
      history: mayRecall
        ? () => recallConversationHistory(memory, { budgetCharacters: 4500, maxRounds: 3, vectors: false })
        : undefined,
    },
    transport,
  );
  transport.signal.throwIfAborted();
  if (conversationTurnWasCancelled(conversationId, clientMessageId)) {
    throw new ApiError(409, "turn_cancelled", "This turn was stopped.");
  }
  completeAssistantMessage({
    conversationId,
    clientMessageId,
    content: reply.text,
    tokenUsage: reply.usage,
    metadata: {
      ...input.metadata,
      backend: "direct-provider",
      model: DECISIONS_MODEL,
      decisionTurn: true,
      interactiveAnswer: { status: "none", reason: "decision" },
      decisionAction: reply.action,
      decisionAnswers: reply.answers,
      verification: modelVerification(DECISIONS_MODEL),
      responseDurationMs: Date.now() - started,
    },
  });
  return decisionEventStream(reply);
}
