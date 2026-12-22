import { NextResponse } from "next/server";
import db from "@/lib/db.ts";
import { requireUserId, RouteError } from "@/lib/server-auth.ts";
import { ConversationStoreError, getConversationForLegacyChatSession, getConversationForUser, getConversationMessageByClientId, presentConversationMessage } from "@/lib/conversations/store.ts";
import { parseExternalAgentRun } from "@/lib/conversations/external-agent-runs.ts";
import { chatEditUndoRows, chatFilePatch, listChatFileChanges, summarizeChatFileChanges } from "@/lib/agent-edits/chat-edit-store.ts";
import { chatEditUndoTarget, undoChatFileChanges } from "@/lib/agent-edits/chat-edit-undo.ts";
import { listRuntimeSessionsForConversation } from "@/lib/hermes/runtime-store.ts";
import { directoryForWorkspaceKey } from "@/lib/hermes/workspace.ts";
import { readHermesConfig } from "@/lib/hermes/config.ts";

export const dynamic = "force-dynamic";
const options = { headers: { "cache-control": "private, no-store" } };

function conversationFor(request: Request, userId: number) {
  const params = new URL(request.url).searchParams;
  const publicId = params.get("conversationId");
  if (publicId) return getConversationForUser(publicId, userId);
  const legacy = Number(params.get("chatSessionId"));
  if (!Number.isSafeInteger(legacy) || legacy < 1) throw new RouteError(400, "conversation_required");
  return getConversationForLegacyChatSession(legacy, userId);
}

function rootsFor(conversationId: number, userId: number): string[] {
  const config = readHermesConfig();
  const roots = new Set<string>();
  const sessions = listRuntimeSessionsForConversation(conversationId).filter(session => session.user_id === userId);
  for (const session of sessions) {
    if (session.workspace_key) {
      try { roots.add(directoryForWorkspaceKey(config, session.workspace_key)); } catch {}
    }
    if (session.active_directory) roots.add(session.active_directory);
  }
  return [...roots];
}

function failure(error: unknown, fallback: string) {
  if (error instanceof RouteError || error instanceof ConversationStoreError) {
    return NextResponse.json({ error: error.message }, { ...options, status: error.status });
  }
  return NextResponse.json({ error: fallback }, { ...options, status: 500 });
}

async function liveCodeChanges(userId: number, conversationId: number, clientMessageId: string) {
  const message = getConversationMessageByClientId(conversationId, clientMessageId, "assistant");
  if (!message) return null;
  const { metadata } = presentConversationMessage(message);
  const run = parseExternalAgentRun(metadata.externalAgentRun);
  if (run ? metadata.externalAgentOutcome !== "running" : message.status !== "pending") return null;

  if (run?.kind === "codex" || run?.kind === "opencode" || run?.kind === "ruflo") {
    const { readOuterAgentRunView } = await import("@/lib/runtime-v2/outer-agent-run.ts");
    const view = await readOuterAgentRunView(run.kind, userId, run.runId);
    if (view.terminal) return null;
    return view.events.findLast(event => event.payload.liveCodeChanges)?.payload.liveCodeChanges ?? null;
  }
  return summarizeChatFileChanges(db, message.id);
}

export async function GET(request: Request) {
  try {
    const user = await requireUserId();
    const conversation = conversationFor(request, user);
    const params = new URL(request.url).searchParams;
    const live = params.get("live");
    if (live !== null) {
      const summary = await liveCodeChanges(user, conversation.id, live);
      return NextResponse.json({ summary }, options);
    }
    if (!params.has("edit")) {
      const roots = rootsFor(conversation.id, user);
      return NextResponse.json({ files: listChatFileChanges(db, conversation.id, key => !!chatEditUndoTarget(roots, key)) }, options);
    }
    const patch = chatFilePatch(db, conversation.id, Number(params.get("edit")));
    if (patch === undefined) throw new RouteError(404, "edit_not_found");
    return NextResponse.json({ patch }, options);
  } catch (error) {
    return failure(error, "Could not read the file changes.");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireUserId();
    const conversation = conversationFor(request, user);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) {
      throw new RouteError(415, "expected_json");
    }
    const body = await request.json().catch(() => null);
    const ids = body?.editIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 2000 ||
        !ids.every(id => typeof id === "number" && Number.isSafeInteger(id) && id > 0)) {
      throw new RouteError(400, "invalid_edit_ids");
    }
    const rows = chatEditUndoRows(db, conversation.id, ids);
    if (rows.length !== new Set(ids).size) throw new RouteError(404, "edit_not_found");
    return NextResponse.json(undoChatFileChanges(rootsFor(conversation.id, user), rows), options);
  } catch (error) {
    return failure(error, "Could not revert the file changes.");
  }
}
