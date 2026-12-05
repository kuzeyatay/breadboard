import { NextResponse } from "next/server";

import {
  ApiError,
  apiErrorResponse,
  readJsonBody,
  requireEnabled,
} from "@/lib/hermes/route-helpers.ts";
import { capabilityForInternalToolRequest } from "@/lib/hermes/tool-service-auth.ts";
import { tokenAllows, verifyCapabilityToken } from "@/lib/hermes/capability-token.ts";
import {
  getActiveCapabilityDecision,
  getRuntimeSessionById,
  recordAuditEvent,
  runtimeExternalSessionId,
} from "@/lib/hermes/runtime-store.ts";
import { HUMANIZER_TOOLS } from "@/lib/hermes/tool-scopes.ts";
import {
  HUMANIZER_MAX_TEXT_CHARS,
} from "@/lib/humanizer/config.ts";
import {
  humanizerCheck,
  humanizerToolStatus,
} from "@/lib/humanizer/service.ts";
import { presentHumanizerCheck } from "@/lib/humanizer/check-presentation.ts";
import { SupervisorResourceExhaustedError } from "@/lib/supervisor-control.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Internal server-to-server endpoint for the Hermes `humanize_*` tools. Not a
 * browser API: it authenticates with the same short-lived capability token the
 * gateway mints, which pins the user, the surface and the conversation.
 *
 * Since 2026-12-02 there is no local rewriting model. The agent writes the
 * rewrite itself and `humanize_check` judges it: per-paragraph AI likelihood
 * from the local detector plus every fact, meaning and style flag. The
 * /humanize skill loops on it. Nothing is saved; the tool returns a report.
 */

/** An original and its rewrite, each up to a whole answer. */
const MAX_TOOL_BODY_BYTES = 1024 * 1024;

export async function POST(request: Request) {
  let runtimeSessionId: number | null = null;
  let toolName = "";
  try {
    requireEnabled();
    const rawToken = capabilityForInternalToolRequest(request);
    const body = await readJsonBody(request, MAX_TOOL_BODY_BYTES);
    toolName = typeof body.tool === "string" ? body.tool : "";
    if (!HUMANIZER_TOOLS.includes(toolName as (typeof HUMANIZER_TOOLS)[number])) {
      throw new ApiError(400, "humanizer_unknown_tool", "Unknown humanizer tool.");
    }

    const verified = verifyCapabilityToken(rawToken);
    if (!verified.ok || !tokenAllows(verified.token, { tool: toolName })) {
      throw new ApiError(403, "humanizer_capability_denied", "Humanizer tools are not authorized.");
    }
    runtimeSessionId = Number(verified.token.breadboardSessionId);
    const session = getRuntimeSessionById(runtimeSessionId);
    if (
      !session ||
      session.user_id === null ||
      session.conversation_id === null ||
      !["dashboard_terminal", "garden_chat"].includes(session.surface) ||
      runtimeExternalSessionId(session) !== verified.token.hermesSessionId ||
      verified.token.conversationId !== session.conversation_id
    ) {
      throw new ApiError(
        403,
        "humanizer_session_scope_mismatch",
        "Humanizer session scope is invalid.",
      );
    }
    const decision = getActiveCapabilityDecision(session.id);
    if (decision && !decision.allowedTools.includes(toolName)) {
      throw new ApiError(
        403,
        "humanizer_tool_not_granted",
        "Humanizer tools are not available on this turn.",
      );
    }

    const args =
      body.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};

    let data: unknown;
    if (toolName === "humanize_status") {
      data = await humanizerToolStatus();
    } else {
      const original = typeof args.original === "string" ? args.original : "";
      const rewrite = typeof args.rewrite === "string" ? args.rewrite : "";
      if (!original.trim() || !rewrite.trim()) {
        throw new ApiError(
          400,
          "humanizer_missing_text",
          "Pass the original passage as `original` and your rewrite of it as `rewrite`.",
        );
      }
      const longest = Math.max(original.length, rewrite.length);
      if (longest > HUMANIZER_MAX_TEXT_CHARS) {
        throw new ApiError(
          413,
          "humanizer_text_too_long",
          `That passage is ${longest} characters; humanize_check takes at most ${HUMANIZER_MAX_TEXT_CHARS}. Check it a section at a time.`,
        );
      }
      const result = await humanizerCheck({ original, rewrite });
      if (!result.ok) {
        throw new ApiError(
          result.reason === "unavailable" ? 503 : result.reason === "invalid_input" ? 422 : 409,
          `humanizer_${result.reason}`,
          result.detail,
        );
      }
      data = presentHumanizerCheck(result.report);
    }

    recordAuditEvent({
      eventType: "humanizer.tool_completed",
      runtimeSessionId: session.id,
      userId: session.user_id,
      gardenId: session.garden_id,
      // Counts and codes only. The passage itself is never written down, here
      // or in the sidecar — see humanizer-service/breadboard_humanizer/server.py.
      payload: { tool: toolName },
    });
    return NextResponse.json({ ok: true, data });
  } catch (error) {
    if (runtimeSessionId !== null) {
      recordAuditEvent({
        eventType: "humanizer.tool_failed",
        runtimeSessionId,
        payload: {
          tool: toolName,
          reason: error instanceof ApiError ? error.code : "humanizer_tool_failed",
        },
      });
    }
    if (error instanceof SupervisorResourceExhaustedError) {
      return NextResponse.json(
        { error: error.message, ...error.result },
        { status: 503 },
      );
    }
    return apiErrorResponse(error);
  }
}
