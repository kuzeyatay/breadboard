import { getServerSession } from "next-auth/next";
import { NextResponse } from "next/server";

import { authOptions } from "@/lib/auth-options";
import db from "@/lib/db";
import { withSqliteWrite } from "@/lib/sqlite-concurrency";
import { normalizeChatMessageAttachments } from "@/lib/chat-attachments";
import { normalizeChatTextSelectionReference } from "@/lib/chat-text-selection";
import {
  normalizeFocusedDocumentNames,
  normalizeFocusedDocumentSlugs,
} from "@/lib/garden-document-focus";
import {
  cancelConversationTurn,
  ensureConversationForLegacyChatSession,
  presentConversationMessage,
  reserveConversationTurn,
  touchGardenPreDispatchTurn,
  type ConversationRow,
} from "@/lib/conversations/store";
import { apiErrorResponse } from "@/lib/hermes/route-helpers";
import { getRuntimeSessionByConversation } from "@/lib/hermes/runtime-store.ts";
import { cancelRuntimeSessionWork } from "@/lib/hermes/session-cancel.ts";

export const dynamic = "force-dynamic";

function writeGardenTurn<T>(sessionId: number, userId: number, write: (conversation: ConversationRow) => T) {
  return withSqliteWrite(db, () => write(ensureConversationForLegacyChatSession(sessionId, userId)));
}

function optionalCreatedAt(value: unknown): string {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? value
    : new Date().toISOString();
}

function attachmentNamesForTurn(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().slice(0, 240))
        .filter(Boolean)
    : [];
}

/**
 * Atomically reserve both halves of a legacy Garden turn before any model,
 * attachment, skill, or runtime preparation begins.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const userId = Number(
      (session?.user as { id?: string } | undefined)?.id,
    );
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { sessionId } = await params;
    const numericSessionId = Number(sessionId);
    if (!Number.isSafeInteger(numericSessionId) || numericSessionId < 1) {
      return NextResponse.json(
        { error: "Invalid session id" },
        { status: 400 },
      );
    }

    const body = (await request.json()) as Record<string, unknown>;
    const clientMessageId =
      typeof body.clientMessageId === "string"
        ? body.clientMessageId.trim()
        : "";
    const content =
      typeof body.content === "string" ? body.content.trim() : "";
    const createdAt = optionalCreatedAt(body.createdAt);
    const attachmentNames = attachmentNamesForTurn(body.attachmentNames);
    const attachments = normalizeChatMessageAttachments(body.attachments);
    const focusedDocumentNames = normalizeFocusedDocumentNames(
      body.focusedDocumentNames,
    );
    const focusedDocumentSlugs = normalizeFocusedDocumentSlugs(
      body.focusedDocumentSlugs,
    );
    const selectedText =
      typeof body.selectedText === "string"
        ? body.selectedText.trim().slice(0, 4_000)
        : "";
    const inlineSelection =
      body.inlineSelection && typeof body.inlineSelection === "object"
        ? body.inlineSelection
        : undefined;
    const textSelection = normalizeChatTextSelectionReference(
      body.textSelection,
    );
    const branchGroupId = typeof body.branchGroupId === "string"
      ? body.branchGroupId.trim().slice(0, 200) : "";

    const turn = await writeGardenTurn(numericSessionId, userId, conversation => reserveConversationTurn({
      conversation,
      clientMessageId,
      surface: "garden_chat",
      content,
      metadata: {
        gardenPreDispatch: true,
        ...(body.decisionTurn === true ? { decisionTurn: true } : {}),
        responseStartedAt: createdAt,
        ...(branchGroupId ? { branchGroupId } : {}),
        ...(body.internalAgentContinuation === true
          ? { internalAgentContinuation: true }
          : {}),
        ...(attachmentNames.length ? { attachmentNames } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(focusedDocumentNames.length ? { focusedDocumentNames } : {}),
        ...(focusedDocumentSlugs.length ? { focusedDocumentSlugs } : {}),
        ...(selectedText ? { selectedText } : {}),
        ...(inlineSelection ? { inlineSelection } : {}),
        ...(textSelection ? { textSelection } : {}),
      },
    }));

    return NextResponse.json({
      conversationId: turn.conversation.public_id,
      userMessage: presentConversationMessage(turn.userMessage),
      assistantMessage: presentConversationMessage(turn.assistantMessage),
      replayed: !turn.isNew,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Keep a live viewer's checkpoint owned until dispatch starts its heartbeat. */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const userId = Number((session?.user as { id?: string } | undefined)?.id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const numericSessionId = Number((await params).sessionId);
    if (!Number.isSafeInteger(numericSessionId) || numericSessionId < 1) {
      return NextResponse.json({ error: "Invalid session id" }, { status: 400 });
    }
    const body = (await request.json()) as Record<string, unknown>;
    const clientMessageId = typeof body.clientMessageId === "string"
      ? body.clientMessageId.trim() : "";
    if (!clientMessageId) {
      return NextResponse.json({ error: "clientMessageId is required" }, { status: 400 });
    }
    const renewed = await writeGardenTurn(numericSessionId, userId, conversation => touchGardenPreDispatchTurn({
      conversationId: conversation.id,
      clientMessageId,
    }));
    return NextResponse.json({ renewed });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/**
 * Stop the exact Garden turn even when runtime preparation has not emitted a
 * runtime session id yet. The aborted row is also a durable tombstone: a late
 * `/api/chat` request cannot revive the turn after the browser pressed Stop.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    const userId = Number(
      (session?.user as { id?: string } | undefined)?.id,
    );
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { sessionId } = await params;
    const numericSessionId = Number(sessionId);
    if (!Number.isSafeInteger(numericSessionId) || numericSessionId < 1) {
      return NextResponse.json({ error: "Invalid session id" }, { status: 400 });
    }
    const body = (await request.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const clientMessageId =
      typeof body.clientMessageId === "string"
        ? body.clientMessageId.trim()
        : "";
    if (!clientMessageId) {
      return NextResponse.json(
        { error: "clientMessageId is required" },
        { status: 400 },
      );
    }

    const { conversation, message } = await writeGardenTurn(numericSessionId, userId, conversation => ({
      conversation, message: cancelConversationTurn({ conversationId: conversation.id, clientMessageId }),
    }));
    if (!message) {
      return NextResponse.json({ error: "Turn not found" }, { status: 404 });
    }
    // Inline questions have their own runtime. Stop only that turn, including
    // a runtime that registered while the checkpoint was being cancelled.
    const inlineRuntime = getRuntimeSessionByConversation(conversation.id, clientMessageId);
    if (inlineRuntime && message.status === "aborted") {
      await cancelRuntimeSessionWork(userId, inlineRuntime);
    }
    return NextResponse.json({
      cancelled: message.status === "aborted",
      alreadyFinished: message.status !== "aborted",
      conversationId: conversation.public_id,
      assistantMessage: presentConversationMessage(message),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
