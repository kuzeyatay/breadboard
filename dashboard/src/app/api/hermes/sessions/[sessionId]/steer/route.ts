import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { requireUserId } from "@/lib/server-auth";
import {
  ApiError,
  apiErrorResponse,
  readJsonBody,
  requireEnabled,
  requireString,
} from "@/lib/hermes/route-helpers.ts";
import { authorizeRuntimeReference } from "@/lib/hermes/session-service.ts";
import { getAgentRuntimeByKind } from "@/lib/agent-runtime/runtime.ts";
import { recordAuditEvent } from "@/lib/hermes/runtime-store.ts";
import { parseChatAttachments } from "@/lib/chat-attachments-request.ts";
import { attachmentOnlyMessageText, chatMessageAttachments } from "@/lib/chat-attachments.ts";
import { hydrateDocumentAttachments, stageEditableDocumentAttachments } from "@/lib/document-attachments-server.ts";
import { prepareDocumentContext } from "@/lib/document-skills/turn.ts";
import { hermesMessageId } from "@/lib/hermes/message-id.ts";
import { chatTextSelectionQuestionPrompt, normalizeChatTextSelectionReference } from "@/lib/chat-text-selection.ts";
import {
  appendConversationSteerMessage,
  ConversationStoreError,
} from "@/lib/conversations/store.ts";
import {
  acceptSteerRequest,
  failSteerRequest,
  getActiveRuntimeRun,
  getRuntimeRun,
  getSteerRequest,
  parseRuntimeRunDispatch,
  reopenSteerRequest,
  reserveSteerRequest,
} from "@/lib/hermes/run-store.ts";

export const dynamic = "force-dynamic";

function parseAssistantContentOffset(value: unknown): number {
  if (value === undefined) return 0;
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 2_000_000) {
    throw new ApiError(
      400,
      "invalid_assistant_content_offset",
      "The assistant response boundary is invalid.",
    );
  }
  return Number(value);
}

// POST: redirect the existing active run with a course correction. It deliberately
// does not create a session, run, assistant placeholder, or SSE subscription.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const userId = await requireUserId();
    requireEnabled();
    const { sessionId } = await params;
    const session = authorizeRuntimeReference(userId, sessionId);
    const body = await readJsonBody(request, 16 * 1024 * 1024);
    const runId = requireString(body.runId, "runId", 200);
    const attachments = parseChatAttachments(body.attachments);
    const textSelection = normalizeChatTextSelectionReference(body.textSelection);
    if (body.textSelection != null && !textSelection) {
      throw new ApiError(400, "invalid_text_selection", "The selected-text reference is invalid.");
    }
    // Match the composer's file-only description without exposing generated
    // reader filenames as uploads. Keep the current page in the actual payload.
    const typed = typeof body.text === "string" ? body.text.trim() : body.text;
    const text = requireString(typed || attachmentOnlyMessageText(
      attachments.filter((file) => !file.context),
    ) || attachmentOnlyMessageText(attachments), "text", 100_000);
    // Bind retries to the complete input, without storing base64 image bytes
    // in the deduplication table. Text-only request identities stay compatible.
    const requestContent = attachments.length || textSelection
      ? JSON.stringify({
          text,
          ...(attachments.length ? { attachments: createHash("sha256").update(JSON.stringify(attachments)).digest("hex") } : {}),
          ...(textSelection ? { textSelection } : {}),
        })
      : text;
    const clientRequestId = requireString(
      body.clientRequestId,
      "clientRequestId",
      200,
    );
    // The canonical store prefixes this id with "steer:" and accepts 8–128
    // characters. Reject an unsaveable correction before redirecting the run.
    if (session.row.conversation_id !== null && !/^[A-Za-z0-9._:-]{2,122}$/.test(clientRequestId)) {
      throw new ApiError(400, "invalid_client_message_id", "The steering request id is invalid.");
    }
    const assistantContentOffset = parseAssistantContentOffset(
      body.assistantContentOffset,
    );
    // Optional: older clients omit it, and a malformed value is dropped rather
    // than failing a correction the user is waiting on.
    const progressNoteIndex =
      Number.isSafeInteger(body.progressNoteIndex) && Number(body.progressNoteIndex) >= 0
        && Number(body.progressNoteIndex) <= 100_000
        ? Number(body.progressNoteIndex)
        : undefined;

    const requestedRun = getRuntimeRun(runId);
    if (
      !requestedRun ||
      requestedRun.runtime_session_id !== session.row.id
    ) {
      throw new ApiError(
        409,
        "run_not_active",
        "That run is no longer active. Send this as a follow-up instead.",
      );
    }

    const dispatch = parseRuntimeRunDispatch(requestedRun);
    const courseCorrectionTargetClientMessageId = dispatch.clientMessageId;
    // Resolve acknowledgements before checking liveness: a delivered request
    // remains delivered even if the turn completed while its response travelled.
    const existing = getSteerRequest(session.row.id, clientRequestId);
    if (
      !existing && (
        requestedRun.status !== "active" ||
        getActiveRuntimeRun(session.row.id)?.id !== runId
      )
    ) {
      throw new ApiError(409, "run_not_active", "That run is no longer active.");
    }
    // A steer that was being held when the person's page reloaded comes back
    // under the same request id. The runtime never took it, and its run is
    // still working, so this request takes over its delivery.
    const reopened = Boolean(
      existing &&
        existing.status === "failed" &&
        existing.run_id === runId &&
        existing.content === requestContent &&
        requestedRun.status === "active" &&
        getActiveRuntimeRun(session.row.id)?.id === runId &&
        reopenSteerRequest(existing.id),
    );
    const reserved = existing
      ? { request: existing, created: reopened }
      : reserveSteerRequest({
          runtimeSessionId: session.row.id,
          runId,
          clientRequestId,
          content: requestContent,
        });
    if (!reserved.created) {
      if (
        reserved.request.run_id !== runId ||
        reserved.request.content !== requestContent
      ) {
        throw new ApiError(
          409,
          "client_request_conflict",
          "That steering request id was already used for different content.",
        );
      }
      if (reserved.request.status === "accepted") {
        return NextResponse.json({
          accepted: true,
          runId: reserved.request.result_run_id ?? runId,
          mode: reserved.request.result_mode ?? "steer",
          clientRequestId,
          courseCorrectionTargetClientMessageId,
          courseCorrectionOffset: assistantContentOffset,
          deduplicated: true,
        });
      }
      if (reserved.request.status === "failed") {
        throw new ApiError(
          409,
          reserved.request.error_code ?? "steer_failed",
          "That steering request previously failed.",
        );
      }
      // The first request owns delivery. A concurrent retry must never send
      // the same correction into Hermes a second time.
      throw new ApiError(409, "steer_pending", "The course correction is still being delivered.");
    }

    try {
      const resolvedAttachments = await hydrateDocumentAttachments(userId, attachments, request.signal);
      const staged = stageEditableDocumentAttachments({
        userId,
        attachments: resolvedAttachments,
        workspace: session.activeDirectory,
      });
      const documents = await prepareDocumentContext({
        userId,
        attachments: resolvedAttachments,
        signal: request.signal,
      });
      const correction = textSelection
        ? chatTextSelectionQuestionPrompt(text, textSelection)
        : text;
      const accepted = await getAgentRuntimeByKind(session.runtimeKind).steerRun({
        externalSessionId: session.externalSessionId,
        liveSessionId: session.liveSessionId,
        workspaceKey: session.workspaceKey,
        directory: session.activeDirectory,
        agentName: session.agentName,
        text: [correction, documents.context, staged.context].filter(Boolean).join("\n\n"),
        attachments: documents.inlineAttachments,
        model: dispatch.model,
        variant: dispatch.variant,
        tools: dispatch.tools,
        system: dispatch.system,
        clientRequestId,
        messageId: dispatch.clientMessageId
          ? hermesMessageId(dispatch.clientMessageId)
          : undefined,
        // A working turn has moments it cannot take a steer (its prompt is
        // still being prepared, a tool batch just returned). The runtime holds
        // the correction through those and applies it at the first opening,
        // for as long as this run is the session's active one and the person
        // is still waiting on this request.
        isCurrent: () =>
          !request.signal.aborted &&
          getActiveRuntimeRun(session.row.id)?.id === runId,
      });
      if (!accepted) {
        failSteerRequest(reserved.request.id, "steer_unavailable");
        throw new ApiError(409, "steer_unavailable", "This correction will send as a follow-up when the turn finishes.");
      }
    } catch (error) {
      failSteerRequest(reserved.request.id, "steer_dispatch_failed");
      throw error;
    }

    // A redirect was accepted by this exact turn. Its completion racing this
    // response never means that Hermes submitted a replacement prompt.
    acceptSteerRequest({
      requestId: reserved.request.id,
      runtimeSessionId: session.row.id,
      chatSessionId: session.row.chat_session_id,
      content: text,
      resultRunId: runId,
      resultMode: "steer",
      persistCorrection: () => {
        const clientMessageId = `steer:${clientRequestId}`;
        if (session.row.conversation_id !== null) {
          try {
            return appendConversationSteerMessage({
              conversationId: session.row.conversation_id,
              clientMessageId,
              surface: session.row.surface,
              content: text,
              attachments: chatMessageAttachments(attachments),
              ...(textSelection ? { textSelection } : {}),
              targetClientMessageId: courseCorrectionTargetClientMessageId,
              assistantContentOffset,
              progressNoteIndex,
            });
          } catch (error) {
            if (
              !session.row.chat_session_id ||
              !(error instanceof ConversationStoreError) ||
              error.code !== "turn_not_active"
            ) {
              throw error;
            }
          }
        }
        // A compatibility stream can own its pending answer in legacy history
        // alone. Preserve the same identity there so a poll never sees this
        // correction as the start of another user turn.
        const files = chatMessageAttachments(attachments);
        return { metadata: JSON.stringify({
          clientMessageId,
          courseCorrection: true,
          courseCorrectionTargetClientMessageId,
          courseCorrectionOffset: assistantContentOffset,
          courseCorrectionNoteIndex: progressNoteIndex,
          ...(textSelection ? { textSelection } : {}),
          ...(files.length ? { attachments: files, attachmentNames: files.map((file) => file.name) } : {}),
        }) };
      },
    });
    recordAuditEvent({
      eventType: "run.steered",
      runtimeSessionId: session.row.id,
      userId,
      gardenId: session.row.garden_id,
      payload: {
        runId,
        clientRequestId,
        characterCount: text.length,
      },
    });

    return NextResponse.json({
      accepted: true,
      runId,
      mode: "steer",
      clientRequestId,
      courseCorrectionTargetClientMessageId,
      courseCorrectionOffset: assistantContentOffset,
      deduplicated: !reserved.created,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
