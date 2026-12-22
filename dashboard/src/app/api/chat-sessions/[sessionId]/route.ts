import { getServerSession } from "next-auth/next";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth-options";
import {
  normalizeChatTokenUsage,
  type ChatTokenUsage,
} from "@/lib/chat-token-usage";
import db from "@/lib/db";
import { ensureGardenResponseBranches, normalizeGardenResponseBranches, writeGardenResponseBranches } from "@/lib/conversations/garden-response-branches";
import { chatMessagesBelongToConversation } from "@/lib/conversations/chat-message-ownership";
import type { VerificationSummary } from "@/lib/hermes/evidence";
import {
  normalizeChatMessageAttachments,
  type ChatMessageAttachment,
} from "@/lib/chat-attachments";
import {
  normalizeChatTextSelectionReference,
  type ChatTextSelectionReference,
} from "@/lib/chat-text-selection";
import {
  normalizeFocusedDocumentNames,
  normalizeFocusedDocumentSlugs,
} from "@/lib/garden-document-focus";
import {
  EXTERNAL_AGENT_RUN_FIELD_BY_KIND,
  EXTERNAL_AGENT_RUN_KINDS,
  parseExternalAgentActivity,
  parseExternalAgentEdits,
  parseExternalAgentState,
  parseExternalAgentOutcome,
  parseExternalAgentRun,
  type ExternalAgentActivityEntry,
  type ExternalAgentEdits,
  type ExternalAgentOutcome,
  type ExternalAgentRun,
} from "@/lib/conversations/external-agent-runs";
import { cancelRunningExternalAgentRuns } from "@/lib/conversations/external-agent-cancel";
import {
  completeAssistantMessage,
  deleteConversation,
  ensureConversationForLegacyChatSession,
  getConversationById,
  renameConversation,
  setConversationHighlight,
  setConversationPinned,
  setConversationArchived,
} from "@/lib/conversations/store";
import { isChatHighlight } from "@/lib/conversations/highlights";
import { cancelRuntimeSessionWork } from "@/lib/hermes/session-cancel";
import { listRuntimeSessionsForChatSession } from "@/lib/hermes/runtime-store";
import { conversationHasActiveSwarm } from "@/lib/swarm/activity.ts";
import { getActiveRuntimeRun } from "@/lib/hermes/run-store";
import {
  normalizeGenerativeUiResources,
  type GenerativeUiResource,
} from "@/lib/generative-ui/contracts.ts";

export const dynamic = "force-dynamic";

type ChatRole = "user" | "assistant";

interface QuartzInlineSelectionReference {
  requestId: string;
  highlightId: string;
  pageSlug?: string;
}

interface ChatMessage {
  planMode?: boolean;
  id?: string;
  clientMessageId?: string;
  branchGroupId?: string;
  role: ChatRole;
  content: string;
  internalAgentContinuation?: boolean;
  clarificationAnswer?: boolean;
  createdAt?: string;
  sources?: string[];
  attachmentNames?: string[];
  attachments?: ChatMessageAttachment[];
  focusedDocumentNames?: string[];
  focusedDocumentSlugs?: string[];
  usage?: ChatTokenUsage;
  responseDurationMs?: number;
  responseCompletedAt?: string;
  progressNotes?: string[];
  thinking?: string;
  verification?: VerificationSummary;
  uiResources?: GenerativeUiResource[];
  selectedText?: string;
  inlineSelection?: QuartzInlineSelectionReference;
  /** Selected-text ("Ask in chat"/"Ask here") anchor for garden-chat turns. */
  textSelection?: ChatTextSelectionReference;
  externalAgentRun?: ExternalAgentRun;
  externalAgentOutcome?: ExternalAgentOutcome;
  externalAgentStartedAt?: string;
  externalAgentActivity?: ExternalAgentActivityEntry[];
  externalAgentEdits?: ExternalAgentEdits;
  externalAgentState?: Record<string, unknown>;
  delegatedAgentRun?: boolean;
  delegatedAgentPreamble?: string;
  externalAgentResult?: string;
  externalAgentName?: string;
  delegatedAgentReason?: string;
}

function normalizeVerification(value: unknown): VerificationSummary | undefined {
  if (!value || typeof value !== "object") return undefined;
  const state = (value as { state?: unknown }).state;
  if (
    ![
      "verified",
      "partially_verified",
      "unverified",
      "contradicted",
      "not_applicable",
    ].includes(String(state))
  ) {
    return undefined;
  }
  return value as VerificationSummary;
}

function mergeRuntimeMetadata(
  previous: string | null,
  message: ChatMessage,
  storedVerification?: unknown,
): string | null {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = previous ? JSON.parse(previous) : null;
    metadata = Array.isArray(parsed)
      ? { calls: parsed }
      : parsed && typeof parsed === "object"
        ? { ...(parsed as Record<string, unknown>) }
        : {};
  } catch {
    metadata = {};
  }
  // Browsers get a copy without raw tool payloads (detailsTrimmed). Saving
  // that copy back must not replace the stored summary it was made from.
  if (message.verification && !message.verification.detailsTrimmed) {
    metadata.verification = message.verification;
  } else if (message.verification && !metadata.verification) {
    metadata.verification = storedVerification ?? message.verification;
  }
  const uiResources = normalizeGenerativeUiResources(message.uiResources);
  if (uiResources.length) metadata.uiResources = uiResources;
  // The optimistic steer only carries the files picked by the user. The
  // accepted one also owns the page reference and stored screenshot pointer.
  // A finishing stream must not replace that list with its earlier preview.
  const acceptedFiles = metadata.courseCorrection === true &&
    Array.isArray(metadata.attachments) && metadata.attachments.length > 0;
  if (!acceptedFiles) {
    if (message.attachmentNames?.length) metadata.attachmentNames = message.attachmentNames;
    if (message.attachments?.length) metadata.attachments = message.attachments;
  }
  if (message.focusedDocumentNames?.length) {
    metadata.focusedDocumentNames = message.focusedDocumentNames;
  }
  if (message.focusedDocumentSlugs?.length) {
    metadata.focusedDocumentSlugs = message.focusedDocumentSlugs;
  }
  if (message.responseDurationMs !== undefined) {
    metadata.responseDurationMs = message.responseDurationMs;
  }
  if (message.responseCompletedAt) {
    metadata.responseCompletedAt = message.responseCompletedAt;
  }
  if (message.progressNotes?.length) {
    metadata.progressNotes = message.progressNotes;
  }
  if (message.thinking?.trim()) metadata.reasoning = message.thinking;
  if (message.internalAgentContinuation === true) {
    metadata.internalAgentContinuation = true;
  }
  if (message.clientMessageId) metadata.clientMessageId = message.clientMessageId;
  if (message.role === "user" && typeof message.planMode === "boolean") metadata.planMode = message.planMode;
  if (message.branchGroupId) metadata.branchGroupId = message.branchGroupId;
  if (message.clarificationAnswer === true) {
    metadata.clarificationAnswer = true;
  }
  if (message.selectedText) metadata.selectedText = message.selectedText;
  if (message.inlineSelection) metadata.inlineSelection = message.inlineSelection;
  if (message.textSelection) metadata.textSelection = message.textSelection;
  if (message.externalAgentRun) {
    metadata.externalAgent = true;
    metadata.externalAgentRun = message.externalAgentRun;
    metadata.externalAgentOutcome =
      message.externalAgentOutcome ?? "running";
  }
  if (
    typeof message.externalAgentStartedAt === "string" &&
    Number.isFinite(Date.parse(message.externalAgentStartedAt))
  ) {
    metadata.externalAgentStartedAt = message.externalAgentStartedAt;
  }
  if (message.delegatedAgentRun === true) {
    metadata.delegatedAgentRun = true;
    if (message.delegatedAgentPreamble?.trim()) {
      metadata.delegatedAgentPreamble = message.delegatedAgentPreamble;
    }
    if (message.externalAgentResult !== undefined) {
      metadata.externalAgentResult = message.externalAgentResult;
    }
    if (message.delegatedAgentReason?.trim()) {
      metadata.delegatedAgentReason = message.delegatedAgentReason
        .trim()
        .replace(/\s+/g, " ")
        .slice(0, 240);
    }
  }
  // Keep whatever the run already stored when the browser has nothing newer,
  // so saving a chat never erases the record of what the agent did.
  const activity = message.externalAgentActivity?.length
    ? message.externalAgentActivity
    : parseExternalAgentActivity(metadata.externalAgentActivity);
  if (activity.length) metadata.externalAgentActivity = activity;
  const edits =
    parseExternalAgentEdits(message.externalAgentEdits) ??
    parseExternalAgentEdits(metadata.externalAgentEdits);
  if (edits) metadata.externalAgentEdits = edits;
  const state =
    parseExternalAgentState(message.externalAgentState) ??
    parseExternalAgentState(metadata.externalAgentState);
  if (state) metadata.externalAgentState = state;
  return Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null;
}

function normalizeExternalAgent(
  record: Record<string, unknown>,
  role: ChatRole,
): Pick<
  ChatMessage,
  | "externalAgentRun"
  | "externalAgentOutcome"
  | "externalAgentStartedAt"
  | "externalAgentActivity"
  | "externalAgentEdits"
  | "externalAgentState"
  | "delegatedAgentRun"
  | "delegatedAgentPreamble"
  | "externalAgentResult"
  | "externalAgentName"
  | "delegatedAgentReason"
> {
  if (role !== "assistant") return {};
  // Every kind is read from the shared field table rather than a list kept by
  // hand here. Agent TARS and Parametric CAD were both missing from that list,
  // so a chat that contained one lost its run card on the next reload.
  const candidates = EXTERNAL_AGENT_RUN_KINDS.map((kind) => {
    const value = record[EXTERNAL_AGENT_RUN_FIELD_BY_KIND[kind]];
    return value ? { kind, ...(value as Record<string, unknown>) } : null;
  });
  const externalAgentRun = candidates
    .map((candidate) => parseExternalAgentRun(candidate))
    .find((candidate) => candidate !== null);
  const activity = parseExternalAgentActivity(record.externalAgentActivity);
  const edits = parseExternalAgentEdits(record.externalAgentEdits);
  const state = parseExternalAgentState(record.externalAgentState);
  const externalAgentStartedAt =
    typeof record.externalAgentStartedAt === "string" &&
    Number.isFinite(Date.parse(record.externalAgentStartedAt))
      ? record.externalAgentStartedAt
      : undefined;
  const runRecord = {
    ...(activity.length ? { externalAgentActivity: activity } : {}),
    ...(edits ? { externalAgentEdits: edits } : {}),
    ...(state ? { externalAgentState: state } : {}),
    ...(externalAgentStartedAt ? { externalAgentStartedAt } : {}),
    ...(record.delegatedAgentRun === true ? { delegatedAgentRun: true } : {}),
    ...(typeof record.delegatedAgentPreamble === "string" &&
    record.delegatedAgentPreamble.trim()
      ? { delegatedAgentPreamble: record.delegatedAgentPreamble }
      : {}),
    ...(typeof record.externalAgentResult === "string"
      ? { externalAgentResult: record.externalAgentResult }
      : {}),
    ...(typeof record.delegatedAgentReason === "string" &&
    record.delegatedAgentReason.trim()
      ? {
          delegatedAgentReason: record.delegatedAgentReason
            .trim()
            .replace(/\s+/g, " ")
            .slice(0, 240),
        }
      : {}),
    ...(typeof record.externalAgentName === "string" && record.externalAgentName.trim()
      ? { externalAgentName: record.externalAgentName }
      : {}),
  };
  if (!externalAgentRun) return runRecord;
  return {
    externalAgentRun,
    externalAgentOutcome:
      parseExternalAgentOutcome(record.externalAgentOutcome) ?? "running",
    ...runRecord,
  };
}

function cleanTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.trim().replace(/\s+/g, " ").slice(0, 200);
  return title || null;
}

function normalizeInlineSelection(
  value: unknown,
): QuartzInlineSelectionReference | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const requestId = typeof record.requestId === "string"
    ? record.requestId.trim().slice(0, 128)
    : "";
  const highlightId = typeof record.highlightId === "string"
    ? record.highlightId.trim().slice(0, 128)
    : "";
  const pageSlug = typeof record.pageSlug === "string"
    ? record.pageSlug.trim().slice(0, 400)
    : "";
  if (!requestId || !highlightId) return undefined;
  return {
    requestId,
    highlightId,
    ...(pageSlug ? { pageSlug } : {}),
  };
}

function normalizeMessages(value: unknown): ChatMessage[] | null {
  if (!Array.isArray(value)) return null;

  const messages: ChatMessage[] = [];
  const savedSteers = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    const role = record.role;
    const content = record.content;
    if (
      (role !== "user" && role !== "assistant") ||
      typeof content !== "string"
    )
      return null;

    // A snapshot can race both the steer acknowledgement and a history
    // refresh. Only the server can commit a pending steer, and its optimistic
    // and saved copies have the same request identity.
    if (role === "user" && typeof record.clientMessageId === "string" && record.clientMessageId.startsWith("steer:")) {
      if (record.courseCorrectionPending === true || record.steerPending === true || savedSteers.has(record.clientMessageId)) continue;
      savedSteers.add(record.clientMessageId);
    }

    const rawSources = record.sources;
    const sources = Array.isArray(rawSources)
      ? rawSources.filter(
          (source): source is string => typeof source === "string",
        )
      : [];

    const usage = role === "assistant"
      ? normalizeChatTokenUsage(record.usage) ?? undefined
      : undefined;
    const rawDuration = Number(record.responseDurationMs);
    const responseDurationMs =
      role === "assistant" && Number.isFinite(rawDuration) && rawDuration >= 0
        ? Math.trunc(rawDuration)
        : undefined;
    const responseCompletedAt =
      role === "assistant" &&
      typeof record.responseCompletedAt === "string" &&
      Number.isFinite(Date.parse(record.responseCompletedAt))
        ? record.responseCompletedAt
        : undefined;
    const thinking = role === "assistant" && typeof record.thinking === "string"
      ? record.thinking
      : undefined;
    const progressNotes = role === "assistant" && Array.isArray(record.progressNotes)
      ? record.progressNotes
          .filter(
            (note): note is string =>
              typeof note === "string" && Boolean(note.trim()),
          )
          .map((note) => note.trim())
      : [];
    const verification =
      role === "assistant" ? normalizeVerification(record.verification) : undefined;
    const externalAgent = normalizeExternalAgent(record, role);
    const attachmentNames = role === "user" && Array.isArray(record.attachmentNames)
      ? record.attachmentNames
          .filter((name): name is string => typeof name === "string" && Boolean(name.trim()))
          .map((name) => name.trim().slice(0, 240))
      : [];
    const attachments = role === "user"
      ? normalizeChatMessageAttachments(record.attachments)
      : [];
    const focusedDocumentNames =
      role === "user"
        ? normalizeFocusedDocumentNames(record.focusedDocumentNames)
        : [];
    const focusedDocumentSlugs =
      role === "user"
        ? normalizeFocusedDocumentSlugs(record.focusedDocumentSlugs)
        : [];
    const selectedText =
      role === "user" && typeof record.selectedText === "string"
        ? record.selectedText.trim().slice(0, 4_000)
        : "";
    const inlineSelection = normalizeInlineSelection(record.inlineSelection);
    const textSelection =
      normalizeChatTextSelectionReference(record.textSelection) ?? undefined;
    const createdAt =
      typeof record.createdAt === "string" &&
      Number.isFinite(Date.parse(record.createdAt))
        ? record.createdAt
        : undefined;
    messages.push({
      ...(typeof record.id === "string" && /^msg_\d+$/u.test(record.id)
        ? { id: record.id }
        : {}),
      ...(typeof record.clientMessageId === "string" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u.test(record.clientMessageId)
        ? { clientMessageId: record.clientMessageId }
        : {}),
      ...(typeof record.branchGroupId === "string" && record.branchGroupId.trim()
        ? { branchGroupId: record.branchGroupId.trim().slice(0, 200) }
        : {}),
      role,
      content,
      ...(role === "user" && record.internalAgentContinuation === true
        ? { internalAgentContinuation: true }
        : {}),
      ...(role === "user" && typeof record.planMode === "boolean" ? { planMode: record.planMode } : {}),
      ...(role === "user" && record.clarificationAnswer === true
        ? { clarificationAnswer: true }
        : {}),
      ...(createdAt ? { createdAt } : {}),
      sources,
      ...(attachmentNames.length ? { attachmentNames } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(focusedDocumentNames.length ? { focusedDocumentNames } : {}),
      ...(focusedDocumentSlugs.length ? { focusedDocumentSlugs } : {}),
      ...(selectedText ? { selectedText } : {}),
      ...(inlineSelection ? { inlineSelection } : {}),
      ...(textSelection ? { textSelection } : {}),
      ...(usage ? { usage } : {}),
      ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
      ...(responseCompletedAt ? { responseCompletedAt } : {}),
      ...(progressNotes.length ? { progressNotes } : {}),
      ...(thinking?.trim() ? { thinking } : {}),
      ...(verification ? { verification } : {}),
      ...externalAgent,
    });
  }

  return messages;
}

async function getUserId(): Promise<number | null> {
  const session = await getServerSession(authOptions);
  const id = Number((session?.user as { id?: string } | undefined)?.id);
  return Number.isFinite(id) ? id : null;
}

interface SessionAccess {
  id: number;
  sessionUserId: number;
  clusterOwnerId: number;
}

function getSessionAccess(sessionId: number): SessionAccess | null {
  const row = db
    .prepare(
      `SELECT s.id, s.user_id AS session_user_id, c.user_id AS cluster_owner_id
       FROM chat_sessions s
       JOIN clusters c ON c.id = s.cluster_id
       WHERE s.id = ?`,
    )
    .get(sessionId) as
    | { id: number; session_user_id: number; cluster_owner_id: number }
    | undefined;

  if (!row) return null;
  return {
    id: row.id,
    sessionUserId: row.session_user_id,
    clusterOwnerId: row.cluster_owner_id,
  };
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const userId = await getUserId();
  if (!userId)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { sessionId } = await params;
  const numericSessionId = Number(sessionId);
  if (!Number.isInteger(numericSessionId)) {
    return NextResponse.json({ error: "Invalid session id" }, { status: 400 });
  }

  const sessionAccess = getSessionAccess(numericSessionId);
  if (!sessionAccess || sessionAccess.sessionUserId !== userId) {
    return NextResponse.json({ error: "Chat not found" }, { status: 404 });
  }

  const body = await request.json();
  const title = body.title === undefined ? undefined : cleanTitle(body.title);
  if (body.title !== undefined && !title) {
    return NextResponse.json(
      { error: "A chat needs a name." },
      { status: 400 },
    );
  }
  const messages =
    body.messages === undefined ? undefined : normalizeMessages(body.messages);
  if (body.messages !== undefined && !messages) {
    return NextResponse.json({ error: "Invalid messages" }, { status: 400 });
  }
  const branchGroups = body.branchGroups === undefined ? undefined
    : normalizeGardenResponseBranches(body.branchGroups, normalizeMessages);
  if (branchGroups === null) {
    return NextResponse.json({ error: "Invalid response branches" }, { status: 400 });
  }
  // A Garden runtime turn is server-owned after dispatch. If its browser SSE
  // viewer disappears, that renderer may still attempt one final compatibility
  // PATCH carrying a transport exception such as "network error". Ignore that
  // transcript snapshot while the durable run is active; the detached pump is
  // the only writer allowed to terminalize its assistant placeholder.
  const runtimeOwnsMessages =
    messages !== undefined &&
    listRuntimeSessionsForChatSession(sessionAccess.id).some(
      (runtimeSession) => getActiveRuntimeRun(runtimeSession.id) !== null,
    );
  const messagesToPersist = runtimeOwnsMessages ? undefined : messages;
  if (body.archived !== undefined && typeof body.archived !== "boolean") {
    return NextResponse.json(
      { error: "Archived must be true or false." },
      { status: 400 },
    );
  }
  if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
    return NextResponse.json(
      { error: "Pinned must be true or false." },
      { status: 400 },
    );
  }
  // null clears the mark. Anything else has to name a color in the shared
  // palette, so the rail can never be handed a slug it cannot paint.
  if (
    body.highlight !== undefined &&
    body.highlight !== null &&
    !isChatHighlight(body.highlight)
  ) {
    return NextResponse.json(
      { error: "A highlight must be one of the palette colors, or null." },
      { status: 400 },
    );
  }

  // Pinning and highlighting are marks on the canonical conversation, the same
  // row the Terminal rail marks — one chat cannot be pinned in one view and
  // loose in the other.
  const needsConversation =
    Boolean(title) || messagesToPersist !== undefined || body.pinned !== undefined ||
    body.highlight !== undefined || body.branchGroups !== undefined || body.archived !== undefined;
  let conversation = needsConversation
    ? ensureConversationForLegacyChatSession(sessionAccess.id, userId)
    : null;
  const assistantCompletions: Array<{
    conversationId: number;
    clientMessageId: string;
    content: string;
  }> = [];
  if (conversation && messagesToPersist && !chatMessagesBelongToConversation(
    db, conversation.id, userId, messagesToPersist,
  )) {
    return NextResponse.json(
      { error: "These messages belong to another chat. Reload this chat before saving." },
      { status: 409 },
    );
  }
  const branchConversationId = conversation?.id;
  if (branchConversationId && branchGroups && Object.values(branchGroups).some(group => group &&
    group.variants.some(variant => !chatMessagesBelongToConversation(db, branchConversationId, userId, variant)))) {
    return NextResponse.json({ error: "These response branches belong to another chat." }, { status: 409 });
  }
  if (branchGroups) ensureGardenResponseBranches(db);
  type CanonicalRow = { id: number; client_message_id: string; content?: string; status?: string };
  const canonicalByClientRole = new Map<string, CanonicalRow>();
  const canonicalById = new Map<number, CanonicalRow>();
  if (conversation) {
    const rows = db.prepare(`
      SELECT id, client_message_id, role, content, status
      FROM conversation_messages
      WHERE conversation_id = ?
    `).all(conversation.id) as Array<{
      id: number;
      client_message_id: string;
      role: ChatRole;
      content: string;
      status: string;
    }>;
    for (const row of rows) {
      canonicalById.set(row.id, row);
      canonicalByClientRole.set(
        `${row.client_message_id}\u0000${row.role}`,
        row,
      );
    }
  }
  const canonicalMessages = messagesToPersist?.map((message) => {
    const publicCanonicalId = message.id?.startsWith("msg_")
      ? Number(message.id.slice(4)) : Number.NaN;
    return (Number.isSafeInteger(publicCanonicalId)
      ? canonicalById.get(publicCanonicalId) : undefined) ??
      (message.clientMessageId
        ? canonicalByClientRole.get(`${message.clientMessageId}\u0000${message.role}`)
        : undefined);
  });
  // Reserve all identified rows before matching older, identity-less messages
  // by text. A repeated prompt can otherwise steal a later message's identity.
  const reservedCanonicalIds = new Set(
    canonicalMessages?.flatMap((message) => message ? [message.id] : []) ?? [],
  );
  const update = db.transaction(() => {
    if (branchGroups) writeGardenResponseBranches(db, sessionAccess.id, branchGroups);
    if (title && conversation) {
      // Garden Chat and Terminal are two views of the same canonical
      // conversation. Use the canonical rename so both stores change together,
      // and so renaming remains a label edit rather than Recent activity.
      renameConversation(conversation, title, db);
    }

    if (messagesToPersist !== undefined) {
      db.prepare(
        "UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?",
      ).run(sessionAccess.id);
    }

    if (messagesToPersist) {
      const runtimeMetadata = db.prepare(
        `SELECT role, content, sources, token_usage, canonical_message_id, tool_calls, permission_decisions, runtime_error, runtime_status, created_at
         FROM chat_messages WHERE session_id = ? ORDER BY order_index`,
      ).all(sessionAccess.id) as Array<{
        role: string;
        content: string;
        sources: string | null;
        token_usage: string | null;
        canonical_message_id: number | null;
        tool_calls: string | null;
        permission_decisions: string | null;
        runtime_error: string | null;
        runtime_status: string | null;
        created_at: string;
      }>;
      const metadataByMessage = new Map<string, typeof runtimeMetadata>();
      const metadataByCanonicalId = new Map<number, (typeof runtimeMetadata)[number]>();
      for (const metadata of runtimeMetadata) {
        const key = `${metadata.role}\u0000${metadata.content}`;
        metadataByMessage.set(key, [...(metadataByMessage.get(key) ?? []), metadata]);
        if (metadata.canonical_message_id !== null) {
          metadataByCanonicalId.set(metadata.canonical_message_id, metadata);
        }
      }
      const matchedMetadata = new Set<(typeof runtimeMetadata)[number]>();
      // Where a trimmed verification finds its full original when the row
      // match below does not: by turn id, then by identical text.
      const storedVerifications = new Map<string, unknown>();
      for (const metadata of runtimeMetadata) {
        let stored: { verification?: unknown; clientMessageId?: unknown } | null = null;
        try { stored = metadata.tool_calls ? JSON.parse(metadata.tool_calls) : null; } catch { stored = null; }
        if (!stored?.verification) continue;
        if (typeof stored.clientMessageId === "string") {
          storedVerifications.set(`${metadata.role}\u0000id:${stored.clientMessageId}`, stored.verification);
        }
        storedVerifications.set(`${metadata.role}\u0000text:${metadata.content}`, stored.verification);
      }
      db.prepare("DELETE FROM chat_messages WHERE session_id = ?").run(
        sessionAccess.id,
      );
      const insert = db.prepare(
        `INSERT INTO chat_messages
           (session_id, role, content, sources, token_usage, tool_calls, permission_decisions, runtime_error, runtime_status, order_index, created_at, canonical_message_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      messagesToPersist.forEach((message, index) => {
        const key = `${message.role}\u0000${message.content}`;
        const canonical = canonicalMessages?.[index];
        const canonicalId = canonical?.id ?? null;
        const prior = canonicalId !== null
          ? metadataByCanonicalId.get(canonicalId)
          : !message.id && !message.clientMessageId
            ? metadataByMessage.get(key)?.find((candidate) =>
                !matchedMetadata.has(candidate) &&
                (candidate.canonical_message_id === null ||
                  !reservedCanonicalIds.has(candidate.canonical_message_id)),
              )
            : undefined;
        // Consume matches from both lookup paths. Identified messages used to
        // leave their row in the text queue, causing UNIQUE violations when a
        // later legacy message had identical content (including empty answers).
        if (prior) matchedMetadata.add(prior);
        // A snapshot taken while the browser still held the answer back carries
        // it empty. Never let that blank a finished answer: the canonical text
        // (or the mirror's own) stays.
        const stoppedAnswer = message.role === "assistant" && canonical?.status === "aborted";
        const content = stoppedAnswer && canonical.content?.trim()
          ? canonical.content
          : message.role === "assistant" && !message.content.trim()
            ? (canonical?.status === "complete" && canonical.content?.trim() ? canonical.content : prior?.content ?? message.content)
            : message.content;
        insert.run(
          sessionAccess.id,
          message.role,
          content,
          message.sources && message.sources.length > 0
            ? JSON.stringify(message.sources)
            : null,
          message.usage ? JSON.stringify(message.usage) : null,
          mergeRuntimeMetadata(
            prior?.tool_calls ?? null,
            message,
            message.verification?.detailsTrimmed
              ? storedVerifications.get(`${message.role}\u0000id:${message.clientMessageId}`) ??
                storedVerifications.get(`${message.role}\u0000text:${message.content}`)
              : undefined,
          ),
          prior?.permission_decisions ?? null,
          prior?.runtime_error ?? null,
          prior?.runtime_status ?? null,
          index,
          message.createdAt ?? prior?.created_at ?? new Date().toISOString(),
          canonicalId ?? prior?.canonical_message_id ?? null,
        );
        if (
          conversation &&
          message.role === "assistant" &&
          !stoppedAnswer &&
          message.content.trim() &&
          canonical?.client_message_id
        ) {
          assistantCompletions.push({
            conversationId: conversation.id,
            clientMessageId: canonical.client_message_id,
            content: message.content,
          });
        }
      });
      // The finishing stream's snapshot can predate an inline question or a
      // correction sent from another tab. Keep accepted corrections only when
      // their answer is still in this snapshot (not after a branch or deletion).
      const savedAnswers = new Set(messagesToPersist.flatMap((message, index) =>
        message.role === "assistant" ? [canonicalMessages?.[index]?.client_message_id ?? message.clientMessageId] : []));
      let nextOrder = messagesToPersist.length;
      for (const prior of runtimeMetadata) {
        if (prior.canonical_message_id === null || matchedMetadata.has(prior)) continue;
        let metadata;
        try { metadata = JSON.parse(prior.tool_calls || "{}"); } catch { continue; }
        const acceptedSteer = prior.role === "user" && metadata?.courseCorrection === true &&
          typeof metadata.courseCorrectionTargetClientMessageId === "string" &&
          savedAnswers.has(metadata.courseCorrectionTargetClientMessageId) &&
          canonicalById.get(prior.canonical_message_id)?.client_message_id.startsWith("steer:");
        if (!acceptedSteer && metadata?.textSelection?.mode !== "inline") continue;
        const present = db.prepare("SELECT 1 FROM chat_messages WHERE session_id = ? AND canonical_message_id = ?")
          .get(sessionAccess.id, prior.canonical_message_id);
        if (present) continue;
        insert.run(sessionAccess.id, prior.role, prior.content, prior.sources, prior.token_usage,
          prior.tool_calls, prior.permission_decisions, prior.runtime_error, prior.runtime_status,
          nextOrder++, prior.created_at, prior.canonical_message_id);
      }
    }
  });

  update();

  // Browser-local branches and the legacy fallback still finish through this
  // compatibility save. Reflect their non-empty answer into the canonical
  // placeholder so those paths obey the same crash/reload contract as Hermes.
  for (const completion of assistantCompletions) {
    try {
      completeAssistantMessage(completion, db);
    } catch {
      // A detached runtime pump may have won the race and finalized it first.
    }
  }

  // Outside the transaction above, which owns the transcript rewrite: a mark is
  // not activity and must not be able to fail a message save, or be undone by
  // one.
  if (conversation && body.pinned !== undefined) {
    conversation = setConversationPinned(conversation, body.pinned);
  }
  if (conversation && body.archived !== undefined) {
    conversation = setConversationArchived(conversation, body.archived);
  }
  if (conversation && body.highlight !== undefined) {
    conversation = setConversationHighlight(conversation, body.highlight);
  }

  const saved = db
    .prepare("SELECT id, title, updated_at FROM chat_sessions WHERE id = ?")
    .get(sessionAccess.id) as
    | { id: number; title: string; updated_at: string }
    | undefined;
  return NextResponse.json({
    success: true,
    ...(runtimeOwnsMessages ? { deferredToRuntime: true } : {}),
    session: saved
      ? {
          ...saved,
          ...(conversation
            ? {
                pinned: conversation.pinned_at !== null,
                archived: conversation.archived_at !== null,
                highlight: isChatHighlight(conversation.highlight)
                  ? conversation.highlight
                  : null,
              }
            : {}),
        }
      : saved,
  });
}

/**
 * DELETE: remove one Garden chat.
 *
 * The runtime sessions cascade from the `chat_sessions` row, so whatever this
 * chat still has running has to be stopped first — after the cascade there is
 * no row left that names the turn, the terminal child process or the agent run,
 * and they would keep going with nothing able to reach them. The canonical
 * delete does the same thing for the same reason.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  const userId = await getUserId();
  if (!userId)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { sessionId } = await params;
  const numericSessionId = Number(sessionId);
  if (!Number.isInteger(numericSessionId)) {
    return NextResponse.json({ error: "Invalid session id" }, { status: 400 });
  }

  const sessionAccess = getSessionAccess(numericSessionId);
  if (
    !sessionAccess ||
    (sessionAccess.sessionUserId !== userId &&
      sessionAccess.clusterOwnerId !== userId)
  ) {
    return NextResponse.json({ error: "Chat not found" }, { status: 404 });
  }

  const linked = db
    .prepare("SELECT conversation_id FROM chat_sessions WHERE id = ?")
    .get(sessionAccess.id) as { conversation_id: number | null } | undefined;
  if (linked?.conversation_id) {
    await cancelRunningExternalAgentRuns(userId, linked.conversation_id);
  }
  for (const runtimeSession of listRuntimeSessionsForChatSession(sessionAccess.id)) {
    await cancelRuntimeSessionWork(userId, runtimeSession);
  }
  if (linked?.conversation_id && conversationHasActiveSwarm(db, linked.conversation_id)) {
    return NextResponse.json({ error: "Team work is stopping. Delete this chat again after its workers have stopped.", code: "swarm_stop_pending" }, { status: 409 });
  }

  // The legacy row and the canonical conversation are two halves of one chat.
  // Removing only the legacy half left the conversation behind, and a stranded
  // conversation still shows up wherever Breadboard reads the canonical store —
  // chat search, Uploads, Processes — as a chat nothing can open.
  const conversation = linked?.conversation_id
    ? getConversationById(linked.conversation_id)
    : null;
  db.transaction(() => {
    db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(sessionAccess.id);
    if (conversation && conversation.user_id === userId) {
      deleteConversation(conversation);
    }
  })();
  return NextResponse.json({ success: true });
}
