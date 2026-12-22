import { NextResponse } from "next/server";
import { apiErrorResponse, readJsonBody, requireEnabled, ApiError } from "@/lib/hermes/route-helpers.ts";
import { capabilityForInternalToolRequest } from "@/lib/hermes/tool-service-auth.ts";
import { verifyCapabilityToken } from "@/lib/hermes/capability-token.ts";
import { getRuntimeSessionById, runtimeExternalSessionId } from "@/lib/hermes/runtime-store.ts";
import { getActiveRuntimeRun, parseRuntimeRunDispatch } from "@/lib/hermes/run-store.ts";
import { getConversationById } from "@/lib/conversations/store.ts";
import { completionStopDecision } from "@/lib/hermes/completion-audit.ts";
import { markStopHookChecked } from "@/lib/hermes/task-recovery.ts";
import type { RecoveryToolResult } from "@/lib/hermes/task-recovery-policy.ts";

export const dynamic = "force-dynamic";

/**
 * Codex-style Stop hook for the root agent's turn (plugins/breadboard/stop_gate.py).
 * Answers {decision:"block", reason} when the answer stopped before the request
 * was done, so Hermes keeps working inside the same turn; {} lets it finish.
 */
export async function POST(request: Request) {
  try {
    requireEnabled();
    const verified = verifyCapabilityToken(capabilityForInternalToolRequest(request));
    if (!verified.ok) throw new ApiError(403, "completion_check_denied", "Not authorized.");
    const session = getRuntimeSessionById(Number(verified.token.breadboardSessionId));
    const conversation = session?.conversation_id ? getConversationById(session.conversation_id) : null;
    if (!session || !session.user_id || verified.token.userId !== session.user_id ||
      conversation?.user_id !== session.user_id || verified.token.conversationId !== session.conversation_id ||
      runtimeExternalSessionId(session) !== verified.token.hermesSessionId) {
      throw new ApiError(403, "completion_check_session_denied", "Only an authenticated Breadboard conversation can be checked.");
    }
    const run = getActiveRuntimeRun(session.id);
    const dispatch = run ? parseRuntimeRunDispatch(run) : null;
    const body = await readJsonBody(request, 96_000);
    const strings = (value: unknown, limit: number) =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(-limit) : [];
    const tools = (Array.isArray(body.tools) ? body.tools : []).slice(-40).flatMap((tool): RecoveryToolResult[] => {
      if (!tool || typeof tool !== "object") return [];
      const value = tool as Record<string, unknown>;
      const failure = value.failure && typeof value.failure === "object" ? value.failure as { message?: unknown } : undefined;
      return [{ toolName: String(value.toolName ?? "tool").slice(0, 120), success: value.success !== false,
        ...(typeof value.summary === "string" ? { summary: value.summary.slice(0, 440) } : {}),
        ...(typeof value.operation === "string" ? { operation: value.operation.slice(0, 240) } : {}),
        ...(typeof failure?.message === "string" ? { failure: { message: failure.message.slice(0, 300) } } : {}) } as RecoveryToolResult];
    });
    // After a block, only check again if the model did more tool work. A
    // model that answers the block with another sentence and no tools will not
    // be moved by a third or fourth block; those only stacked "I haven't
    // completed it" lines into the reply (2026-12-03, 11:16 turn, 4 blocks).
    const attempt = typeof body.attempt === "number" ? body.attempt : 0;
    const blockedAt = dispatch?.taskRecovery?.stopHookBlockedAt;
    const noNewWork = attempt > 0 && typeof blockedAt === "number" && tools.length <= blockedAt;
    const decision = await completionStopDecision({
      userId: session.user_id,
      turnModel: dispatch?.modelIdentity?.modelID ?? dispatch?.model?.modelID,
      request: typeof body.request === "string" ? body.request : "",
      answer: typeof body.answer === "string" ? body.answer : "",
      earlier: strings(body.earlier, 4),
      tools,
      // Goal mode has its own Codex continuation loop; a voice reply is spoken as is.
      skip: !run || noNewWork || dispatch?.tools?.request_user_input === true || Boolean(dispatch?.goalMode?.enabled) || Boolean(dispatch?.voice),
    });
    if (run) markStopHookChecked(run.id, decision.decision === "block" ? tools.length : undefined);
    return NextResponse.json(decision);
  } catch (error) { return apiErrorResponse(error); }
}
