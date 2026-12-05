import { NextResponse } from "next/server";

import {
  AgentSessionError,
  agentSessionProviderOf,
  agentSessionStartOptions,
  awaitAgentSessionReply,
  listAgentSessions,
  sendAgentSessionMessage,
  startAgentSession,
  type AgentSessionProvider,
} from "@/lib/agent-sessions";
import { CODING_SESSION_SKILLS } from "@/lib/hermes/coding-session-intent.ts";
import { tokenAllows, verifyCapabilityToken } from "@/lib/hermes/capability-token.ts";
import { ApiError, apiErrorResponse, readJsonBody, requireEnabled } from "@/lib/hermes/route-helpers.ts";
import { getActiveRuntimeRun } from "@/lib/hermes/run-store.ts";
import {
  getActiveCapabilityDecision,
  getRuntimeSessionById,
  recordAuditEvent,
  runtimeExternalSessionId,
} from "@/lib/hermes/runtime-store.ts";
import { capabilityForInternalToolRequest } from "@/lib/hermes/tool-service-auth.ts";
import { CODING_SESSION_TOOLS } from "@/lib/hermes/tool-scopes.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Tool = (typeof CODING_SESSION_TOOLS)[number];
const STATUS: Record<AgentSessionError["code"], number> = {
  invalid: 400, gone: 404, busy: 503, unsupported: 409, untrusted: 409, unavailable: 503, failed: 502,
};
const MAX_WAIT_SECONDS = 120;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function waitMs(value: unknown, fallback: number): number {
  const seconds = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(Math.max(seconds, 0), MAX_WAIT_SECONDS) * 1000;
}

function provider(value: unknown): AgentSessionProvider {
  const product = text(value).toLowerCase().replace(/[\s-]+/g, "_");
  if (product === "codex") return "chatgpt";
  if (product === "claude_code" || product === "claude") return "anthropic";
  throw new ApiError(400, "coding_session_product", 'product must be "codex" or "claude_code".');
}

/** What the model gets back about an answer: enough to report it, and to know whether to look again. */
function answer(reply: Awaited<ReturnType<typeof awaitAgentSessionReply>>, waited: boolean) {
  const fresh = reply.answered && reply.reply !== null;
  return {
    session_running: reply.running,
    still_working: reply.working,
    ...(fresh ? { reply: reply.reply!.text.slice(0, 12_000), reply_at: reply.reply!.at } : { reply: null }),
    ...(fresh && !reply.working ? {} : {
      next: waited
        ? "No finished answer yet. Tell the user it is still working, or call coding_session_read with the same after value to keep waiting."
        : "Call coding_session_read with this session_id and after to collect the answer.",
    }),
  };
}

async function run(tool: Tool, args: Record<string, unknown>) {
  if (tool === "coding_sessions_list") {
    const [sessions, codex, claude] = await Promise.all([
      listAgentSessions(),
      agentSessionStartOptions("chatgpt"),
      agentSessionStartOptions("anthropic"),
    ]);
    const start = (options: typeof codex) => options.available
      ? { available: true, folders: options.folders, folder_required: !options.folder_optional }
      : { available: false, reason: options.reason };
    return {
      sessions: sessions.map((session) => ({
        session_id: session.id,
        product: session.product,
        name: session.name,
        state: session.state,
        detail: session.detail,
        since: session.since,
        can_message: session.can_message,
      })),
      start: { codex: start(codex), claude_code: start(claude) },
    };
  }
  if (tool === "coding_session_start") {
    const started = await startAgentSession(provider(args.product), { prompt: text(args.prompt), cwd: text(args.folder) || undefined });
    const sentAt = new Date().toISOString();
    const wait = waitMs(args.wait_seconds, 0);
    return {
      session_id: started.id,
      name: started.name,
      started: true,
      after: sentAt,
      ...(wait > 0 ? answer(await awaitAgentSessionReply(started.id, { after: sentAt, waitMs: wait }), true) : {
        next: "The session is working on the prompt. Call coding_session_read with this session_id and after to collect its answer.",
      }),
    };
  }
  const id = text(args.session_id);
  if (!agentSessionProviderOf(id)) {
    throw new ApiError(400, "coding_session_id", "Use a session_id returned by coding_sessions_list.");
  }
  if (tool === "coding_session_send") {
    const sent = await sendAgentSessionMessage(id, text(args.message));
    const wait = waitMs(args.wait_seconds, 45);
    return {
      session_id: id,
      delivery: sent.delivery,
      delivery_meaning: sent.delivery === "steered"
        ? "The session was mid-turn; it reads the message at its next step and carries on."
        : sent.delivery === "queued"
          ? "The session is busy; it reads the message when its current turn ends."
          : "The session was idle; it started working on the message.",
      after: sent.sent_at,
      ...answer(await awaitAgentSessionReply(id, { after: sent.sent_at, waitMs: wait }), wait > 0),
    };
  }
  const after = text(args.after) || undefined;
  return { session_id: id, ...answer(await awaitAgentSessionReply(id, { after, waitMs: waitMs(args.wait_seconds, after ? 45 : 0) }), Boolean(after)) };
}

export async function POST(request: Request) {
  let runtimeSessionId: number | null = null;
  let tool = "";
  try {
    requireEnabled();
    const rawToken = capabilityForInternalToolRequest(request);
    const body = await readJsonBody(request, 96 * 1024);
    tool = typeof body.action === "string" ? body.action : typeof body.tool === "string" ? body.tool : "";
    if (!(CODING_SESSION_TOOLS as readonly string[]).includes(tool)) {
      throw new ApiError(400, "coding_session_unknown_tool", "Unknown coding session tool.");
    }
    const verified = verifyCapabilityToken(rawToken);
    if (!verified.ok || !tokenAllows(verified.token, { tool })) {
      throw new ApiError(403, "coding_session_capability_denied", "Reaching coding sessions is not authorized.");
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
      throw new ApiError(403, "coding_session_scope_mismatch", "Coding session scope is invalid.");
    }
    const active = getActiveRuntimeRun(session.id);
    if (!active) {
      throw new ApiError(409, "coding_session_run_required", "Reaching a coding session requires a current chat run.");
    }
    const decision = getActiveCapabilityDecision(session.id);
    if (
      !decision ||
      !decision.allowedTools.includes(tool) ||
      !CODING_SESSION_SKILLS.some((skill) => decision.selectedConditionalSkills.includes(skill))
    ) {
      throw new ApiError(403, "coding_session_skill_not_selected", "Select the Codex or Claude Code skill for this turn.");
    }
    const args = body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? body.args as Record<string, unknown>
      : {};
    const writes = tool === "coding_session_send" || tool === "coding_session_start";
    if (writes) {
      recordAuditEvent({
        eventType: `coding_session.${tool === "coding_session_send" ? "send" : "start"}_started`,
        runtimeSessionId: session.id,
        userId: session.user_id,
        gardenId: session.garden_id,
        payload: {
          runId: active.id,
          target: tool === "coding_session_send" ? text(args.session_id) : text(args.product),
          characters: text(tool === "coding_session_send" ? args.message : args.prompt).length,
        },
      });
    }
    const data = await run(tool as Tool, args);
    if (writes) {
      recordAuditEvent({
        eventType: `coding_session.${tool === "coding_session_send" ? "send" : "start"}_completed`,
        runtimeSessionId: session.id,
        userId: session.user_id,
        gardenId: session.garden_id,
        payload: { runId: active.id, sessionId: (data as { session_id?: string }).session_id ?? null },
      });
    }
    return NextResponse.json({ ok: true, data });
  } catch (error) {
    if (runtimeSessionId !== null && (tool === "coding_session_send" || tool === "coding_session_start")) {
      recordAuditEvent({
        eventType: "coding_session.failed",
        runtimeSessionId,
        payload: { tool, reason: error instanceof AgentSessionError ? error.code : error instanceof ApiError ? error.code : "failed" },
      });
    }
    if (error instanceof AgentSessionError) {
      return apiErrorResponse(new ApiError(STATUS[error.code], `coding_session_${error.code}`, error.message));
    }
    return apiErrorResponse(error);
  }
}
