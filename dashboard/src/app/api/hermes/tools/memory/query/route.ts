import { NextResponse } from "next/server";
import {
  apiErrorResponse,
  readJsonBody,
  requireEnabled,
  ApiError,
} from "@/lib/hermes/route-helpers.ts";
import { capabilityForInternalToolRequest } from "@/lib/hermes/tool-service-auth.ts";
import { tokenAllows, verifyCapabilityToken } from "@/lib/hermes/capability-token.ts";
import {
  getRuntimeSessionById,
  getHermesUserSettings,
  recordAuditEvent,
  runtimeExternalSessionId,
} from "@/lib/hermes/runtime-store.ts";
import {
  conversationIsTemporary,
  getConversationById,
} from "@/lib/conversations/store.ts";
import { memoryQuery, type MemoryQueryMode } from "@/lib/memory-tree/query.ts";
import db from "@/lib/db";
import { getActiveRuntimeRun, parseRuntimeRunDispatch } from "@/lib/hermes/run-store.ts";
import { resolvePersonalContext } from "@/lib/personal-context/resolve.ts";
import { secondaryContext } from "@/lib/personal-context/secondary.ts";
import { runMemoryTool } from "@/lib/conversations/memory-tools.ts";
import { readInlineReply, readThread } from "@/lib/conversations/inline-replies.ts";
import { backgroundExpansion } from "@/lib/conversations/history-recall-expansion.ts";

export const dynamic = "force-dynamic";

const MODES = new Set<MemoryQueryMode>(["search", "browse", "topic", "stats"]);

// The read counterpart to save_memory, and the only read the model gets.
//
// One tool over the whole memory surface — the durable rows, the semantic
// index, and the tree that groups them — because a model handed four narrow
// memory tools picks the wrong one. Which store actually answers is decided
// here, and reported in the result so the model knows what it is reading.
//
// Authority mirrors the writer: the capability token identifies the runtime
// session, and the user is resolved from that session row server-side. A model
// argument can never widen the read to another account.
export async function POST(request: Request) {
  try {
    requireEnabled();
    const rawToken = capabilityForInternalToolRequest(request);
    const verified = verifyCapabilityToken(rawToken);
    if (!verified.ok || !tokenAllows(verified.token, { tool: "memory_query" })) {
      throw new ApiError(403, "memory_capability_denied", "Reading memory is not authorized.");
    }
    const runtimeSessionId = Number(verified.token.breadboardSessionId);
    const session = getRuntimeSessionById(runtimeSessionId);
    if (
      !session ||
      session.user_id === null ||
      session.conversation_id === null ||
      !["dashboard_terminal", "garden_chat"].includes(session.surface) ||
      runtimeExternalSessionId(session) !== verified.token.hermesSessionId ||
      verified.token.conversationId !== session.conversation_id
    ) {
      throw new ApiError(403, "memory_session_scope_mismatch", "Memory session scope is invalid.");
    }

    // A temporary chat is sealed in both directions. It never writes memory,
    // and it must not read it either: recalling a stored preference into an
    // off-the-record conversation leaks the record into the place that was
    // promised not to have one.
    if (conversationIsTemporary(getConversationById(session.conversation_id))) {
      return NextResponse.json({
        ok: true,
        data: {
          mode: "search",
          ranking: "none",
          hits: [],
          branches: [],
          stats: null,
          note:
            "This is a temporary chat. Nothing stored is read into one, and " +
            "nothing said here is kept.",
        },
      });
    }

    const body = await readJsonBody(request, 16 * 1024);
    const args =
      body.args && typeof body.args === "object" && !Array.isArray(body.args)
        ? (body.args as Record<string, unknown>)
        : {};

    const requestedMode = typeof args.mode === "string" ? args.mode : "search";
    const run = getActiveRuntimeRun(session.id);
    const dispatch = run ? parseRuntimeRunDispatch(run) : undefined;
    const turn = run && db.prepare("SELECT json_extract(metadata,'$.personalContextAllowed') AS allowed FROM conversation_message_reads WHERE conversation_id=? AND client_message_id=? AND role='user'")
      .get(session.conversation_id,dispatch?.clientMessageId ?? "") as {allowed:number|null}|undefined;
    if (turn?.allowed === 0 || getHermesUserSettings(session.user_id).composerSwitches.personalize === false) {
      return NextResponse.json({ok:true,data:{mode:requestedMode,hits:[],context:[],note:"Personalization is off for this turn."}});
    }
    if (requestedMode === "reply" || requestedMode === "thread") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      let reply;
      if (turn && verified.token.userId === session.user_id && dispatch?.personalize &&
          dispatch.tools?.memory_query && dispatch.clientMessageId) {
        const scope = [db, session.user_id, session.conversation_id, dispatch.clientMessageId] as const;
        if (requestedMode === "thread" && dispatch.thread) reply = readThread(...scope, dispatch.thread, query);
        if (requestedMode === "reply" && dispatch.inlineReplies?.length) reply = readInlineReply(...scope, dispatch.inlineReplies, query);
      }
      recordAuditEvent({
        eventType: "memory.tool.memory_query", runtimeSessionId: session.id,
        userId: session.user_id, gardenId: session.garden_id, payload: { mode: requestedMode,
          chars: reply && "text" in reply ? reply.text.length : 0 },
      });
      return NextResponse.json({ ok: true, data: { mode: requestedMode, ...(reply ?? {
        note: requestedMode === "thread" ? "Unavailable or changed. Use thread query=index for available text."
          : "This earlier reply is unavailable or has changed.",
      }) } });
    }
    // Cross-chat history (memory-tools.ts): passages from earlier chats,
    // dated notes, long-term screen-activity notes; one earlier chat in full;
    // and short-term screen memory. Same scope rules as the recall block.
    const historyInput = {
      userId: session.user_id,
      conversationId: session.conversation_id,
      surface: session.surface,
      gardenId: session.cluster_id ?? null,
      personalize: true,
      query: typeof args.query === "string" ? args.query : "",
    };
    if (requestedMode === "chat" || requestedMode === "screen") {
      const text = await runMemoryTool(requestedMode === "chat" ? "read_chat" : "recent_screen", args, historyInput);
      recordAuditEvent({
        eventType: "memory.tool.memory_query",
        runtimeSessionId: session.id,
        userId: session.user_id,
        gardenId: session.garden_id,
        payload: { mode: requestedMode, chars: text.length },
      });
      return NextResponse.json({ ok: true, data: { mode: requestedMode, history: text } });
    }
    const mode: MemoryQueryMode = MODES.has(requestedMode as MemoryQueryMode)
      ? (requestedMode as MemoryQueryMode)
      : "search";
    const history = mode === "search" && typeof args.query === "string" && args.query.trim()
      ? await runMemoryTool("search_memory", args, historyInput, { expand: backgroundExpansion(session.user_id, 4_000) })
      : undefined;

    const result = await memoryQuery({
      userId: session.user_id,
      mode,
      query: typeof args.query === "string" ? args.query : undefined,
      topic: typeof args.topic === "string" ? args.topic : undefined,
      limit: typeof args.limit === "number" ? args.limit : undefined,
      gardenScopeId: session.cluster_id ? String(session.cluster_id) : null,
      projectScopeId: "breadboard",
      currentConversationId: session.conversation_id,
    });

    recordAuditEvent({
      eventType: "memory.tool.memory_query",
      runtimeSessionId: session.id,
      userId: session.user_id,
      gardenId: session.garden_id,
      payload: { mode, ranking: result.ranking, hits: result.hits.length },
    });

    const context = turn?.allowed === 1 && mode === "search" && typeof args.query === "string"
      ? await resolvePersonalContext({query:args.query,userId:session.user_id,conversationId:session.conversation_id,gardenId:session.cluster_id,surface:session.surface},
        {followup:true,expand:secondaryContext}) : [];
    return NextResponse.json({ ok: true, data: { ...result, context, ...(history ? { history } : {}) } });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
