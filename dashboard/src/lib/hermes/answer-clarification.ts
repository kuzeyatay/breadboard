import db from "../db.ts";
import { resolveQuestionNotification } from "../chat-notifications/questions.ts";
import { ApiError } from "./route-core.ts";
import { authorizeRuntimeReference } from "./session-service.ts";
import { getAgentRuntimeByKind } from "../agent-runtime/runtime.ts";
import { recordAuditEvent } from "./runtime-store.ts";
import {
  appendConversationSteerMessage,
  ConversationStoreError,
} from "../conversations/store.ts";
import {
  getActiveRuntimeRun,
  parseRuntimeRunDispatch,
} from "./run-store.ts";
import { publishToEventPump } from "./detached-event-pump.ts";
import { encodeSseEvent } from "./events.ts";

/** Relay an owner's answer to the waiting task, then update its card and transcript. */
export async function answerClarification(userId: number, sessionId: unknown, requestId: string, answer: string, assistantContentOffset?: number) {
  const session = authorizeRuntimeReference(userId, sessionId);
  const originalRun = getActiveRuntimeRun(session.row.id);
  const courseCorrectionTargetClientMessageId = originalRun
    ? parseRuntimeRunDispatch(originalRun).clientMessageId : undefined;
  const outcome = await getAgentRuntimeByKind(session.runtimeKind).resolveClarification({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.activeDirectory,
    requestId,
    answer,
  });

  resolveQuestionNotification(db, session.row.id, requestId);
  // Close the card in every view of this chat, including ones reopened later
  // from the stream's replay buffer, which still holds the original question.
  publishToEventPump(`hermes:${session.row.id}`, new TextEncoder().encode(encodeSseEvent({
    type: outcome === "expired" ? "clarify.expired" : "clarify.answered",
    sessionId: session.hermesSessionId,
    timestamp: new Date().toISOString(),
    payload: { requestId },
  })));
  if (outcome === "expired") {
    throw new ApiError(410, "clarification_expired", "The agent is no longer waiting for this answer.");
  }
  let persisted = false;
  if (session.row.conversation_id !== null && getActiveRuntimeRun(session.row.id)?.id === originalRun?.id) {
    try {
      appendConversationSteerMessage({
        conversationId: session.row.conversation_id,
        clientMessageId: `clarify:${requestId}`,
        surface: session.row.surface,
        content: answer,
        clarificationAnswer: true,
        targetClientMessageId: courseCorrectionTargetClientMessageId,
        assistantContentOffset,
      });
      persisted = true;
    } catch (error) {
      // The answer already reached the runtime; a transcript without a
      // pending assistant row (compatibility garden streams, or a turn that
      // finished between relay and write) must not turn that into a failure.
      if (
        !(error instanceof ConversationStoreError) ||
        error.code !== "turn_not_active"
      ) {
        throw error;
      }
    }
  }
  recordAuditEvent({
    eventType: "clarify.answered",
    runtimeSessionId: session.row.id,
    userId,
    gardenId: session.row.garden_id,
    payload: { requestId, characterCount: answer.length, persisted },
  });

  return {
    ok: true,
    courseCorrectionTargetClientMessageId,
    courseCorrectionOffset: assistantContentOffset,
    persisted,
  };
}
