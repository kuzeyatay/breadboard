import { NextResponse } from "next/server";
import {
  ApiError,
  apiErrorResponse,
  readJsonBody,
  requireEnabled,
} from "@/lib/hermes/route-helpers.ts";
import { capabilityForInternalToolRequest } from "@/lib/hermes/tool-service-auth.ts";
import {
  tokenAllows,
  verifyCapabilityToken,
} from "@/lib/hermes/capability-token.ts";
import {
  getActiveCapabilityDecision,
  getRuntimeSessionById,
  recordAuditEvent,
  runtimeExternalSessionId,
} from "@/lib/hermes/runtime-store.ts";
import { getActiveRuntimeRun, parseRuntimeRunDispatch } from "@/lib/hermes/run-store.ts";
import { getConversationById } from "@/lib/conversations/store.ts";
import { answerPrimaryQuestion, primaryOwnerReply } from "@/lib/conversations/primary-questions.ts";
import { PRIMARY_ORIGIN_LABEL } from "@/lib/conversations/origin-label.ts";
import { FollowupError, handleFollowup } from "@/lib/initiative/followups.ts";
import { getInitiativeStore } from "@/lib/initiative/instance.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The agent's access to Breadboard's follow-up ledger. Every call is tied to
 * the signed-in owner of the chat that made it: there is no user argument, so
 * a turn can only ever read or change its own account's follow-ups.
 */
export async function POST(request: Request) {
  let runtimeSessionId: number | null = null;
  try {
    requireEnabled();
    const rawToken = capabilityForInternalToolRequest(request);
    const verified = verifyCapabilityToken(rawToken);
    if (!verified.ok || !tokenAllows(verified.token, { tool: "followups" })) {
      throw new ApiError(403, "followups_capability_denied", "Follow-ups are not authorized.");
    }
    runtimeSessionId = Number(verified.token.breadboardSessionId);
    const session = getRuntimeSessionById(runtimeSessionId);
    if (
      !session ||
      session.user_id === null ||
      session.conversation_id === null ||
      session.surface !== "dashboard_terminal" ||
      runtimeExternalSessionId(session) !== verified.token.hermesSessionId ||
      verified.token.conversationId !== session.conversation_id
    ) {
      throw new ApiError(403, "followups_session_scope_mismatch", "Follow-up session scope is invalid.");
    }
    const run = getActiveRuntimeRun(session.id);
    if (!run) {
      throw new ApiError(409, "followups_run_required", "Follow-ups require a current chat run.");
    }
    const decision = getActiveCapabilityDecision(session.id);
    if (!decision || !decision.allowedTools.includes("followups")) {
      throw new ApiError(403, "followups_not_allowed", "Follow-ups are not available in this turn.");
    }

    const body = await readJsonBody(request, 32 * 1024);
    const args =
      body.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};
    const conversation = getConversationById(session.conversation_id);
    if (!conversation || conversation.user_id !== session.user_id ||
        ["WhatsApp", "Telegram"].includes(conversation.origin_label || "")) {
      throw new ApiError(403, "owner_chat_required", "Follow-ups belong to the owner's own chat.");
    }
    if (["answer", "inspect", "correct", "revisit"].includes(String(args.action)) && conversation.origin_label !== PRIMARY_ORIGIN_LABEL) {
      throw new ApiError(403, "primary_chat_required", "Use Bread to follow up on a message delivered there.");
    }
    const clientMessageId = parseRuntimeRunDispatch(run).clientMessageId || "";
    if (args.action === "correct" || args.action === "revisit") {
      const owner = primaryOwnerReply(conversation.id, clientMessageId);
      if (args.action === "correct" && (typeof args.quote !== "string" || !owner.content.includes(args.quote.trim()))) {
        throw new FollowupError("owner_quote_required", "Use the owner's exact correction from their current reply.");
      }
    }
    const result = args.action === "answer"
      ? await answerPrimaryQuestion({ userId: session.user_id, conversationId: conversation.id, clientMessageId,
          noticeId: String(args.notice_id ?? ""), quote: typeof args.quote === "string" ? args.quote : undefined })
      : handleFollowup(getInitiativeStore(), session.user_id, args);
    recordAuditEvent({
      eventType: "followups.tool_called",
      runtimeSessionId: session.id,
      userId: session.user_id,
      gardenId: session.garden_id,
      payload: { action: typeof args.action === "string" ? args.action : "" },
    });
    return NextResponse.json({ ok: true, data: result });
  } catch (error) {
    if (error instanceof FollowupError) {
      return apiErrorResponse(new ApiError(400, error.code, error.message));
    }
    return apiErrorResponse(error);
  }
}
