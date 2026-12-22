import { getServerSession } from "next-auth/next";
import { indexedAssistantVersions, plainMetadata, readGardenWindow } from "@/lib/conversations/garden-chat-window-store";
import { NextResponse } from "next/server";
import { chatModelChangeLabels } from "@/lib/chat-model-changes";
import { readMessageVersions, presentMessageVersions } from "@/lib/conversations/message-versions";
import { authOptions } from "@/lib/auth-options";
import { persistedResponseState } from "@/lib/hermes/delegated-response";
import {
  normalizeChatTokenUsage,
  type ChatTokenUsage,
} from "@/lib/chat-token-usage";
import db from "@/lib/db";
import { readChatRuntimeControl } from "@/lib/hermes/chat-runtime-control.ts";
import { ensureGardenResponseBranches, projectGardenResponseBranches, readGardenResponseBranches, trimGardenResponseBranchesForTransport } from "@/lib/conversations/garden-response-branches";
import { modelVerification, trimVerificationForTransport, type VerificationSummary } from "@/lib/hermes/evidence";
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
  delegatedAgentPresentation,
  externalAgentMessageFields,
} from "@/lib/conversations/external-agent-runs";
import {
  ensureConversationForLegacyChatSession,
  failStaleGardenPreDispatchTurns,
  summarizeConversationMessages,
  type ConversationRow,
} from "@/lib/conversations/store";
import { isChatHighlight } from "@/lib/conversations/highlights";
import {
  EXPLORE_ASSISTANT_ORIGIN_LABEL,
  PDF_ASSISTANT_ORIGIN_LABEL,
  gardenChatOriginLabel,
} from "@/lib/conversations/origin-label";
import { presentHermesSessionSummary } from "@/lib/hermes/session-presentation";
import { reconcileMaxResearchConversation } from "@/lib/max-research/conversation-persistence.ts";
import { reconcileVibeTradingConversation } from "@/lib/vibe-trading/conversation-persistence.ts";
import { settleDelegatedWork } from "@/lib/conversations/settle-delegated-work.ts";
import {
  normalizeGenerativeUiResources,
  type GenerativeUiResource,
} from "@/lib/generative-ui/contracts.ts";

export const dynamic = "force-dynamic";

type ChatRole = "user" | "assistant";
type ChatHistorySurface = "garden_chat" | "assistant";

interface QuartzInlineSelectionReference {
  requestId: string;
  highlightId: string;
  pageSlug?: string;
}

type ChatMessage = {
  contentVersions?: ReturnType<typeof presentMessageVersions>;
  id?: string;
  clientMessageId?: string;
  branchGroupId?: string;
  role: ChatRole;
  content: string;
  internalAgentContinuation?: boolean;
  goalContinuation?: boolean;
  activityLabel?: string;
  clarificationAnswer?: boolean;
  courseCorrection?: boolean;
  courseCorrectionTargetClientMessageId?: string;
  courseCorrectionOffset?: number;
  courseCorrectionNoteIndex?: number;
  planMode?: boolean;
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
  pendingPermissions?: Array<Record<string, unknown>>;
  runtimeError?: string;
} & ReturnType<typeof externalAgentMessageFields>;

interface ChatSessionRow {
  id: number;
  user_id: number;
  title: string;
  created_at: string;
  updated_at: string;
  conversation_id?: number | null;
  conversation_public_id?: string | null;
  temporary?: number | null;
  archived_at?: string | null;
  owner_username?: string | null;
}

interface ChatMessageRow {
  plan_mode: number | null;
  session_id: number;
  canonical_message_id: number | null;
  client_message_id: string | null;
  role: ChatRole;
  content: string;
  sources: string | null;
  token_usage: string | null;
  tool_calls: string | null;
  runtime_status: string | null;
  runtime_error: string | null;
  created_at: string;
}

interface LatestAssistantVersionRow {
  session_id: number;
  content_length: number;
  tool_calls_length: number;
  runtime_status: string | null;
  has_runtime_error: number;
  created_at: string;
  order_index: number;
}

const GARDEN_PRE_DISPATCH_STALE_MS = 45_000;

/**
 * A small completion cursor for each Garden transcript. The summary rail can
 * compare it without downloading assistant responses every time it polls.
 */
function readLatestAssistantVersions(
  sessionIds: readonly number[],
): ReadonlyMap<number, string> {
  if (sessionIds.length === 0) return new Map();
  if (process.env.BREADBOARD_GARDEN_INDEXED_REVISIONS !== "0") {
    const versions = indexedAssistantVersions(db, sessionIds);
    if (versions) return versions;
  }
  const placeholders = sessionIds.map(() => "?").join(",");
  const rows = db.prepare(`
    SELECT session_id, content_length, tool_calls_length, runtime_status,
           has_runtime_error,
           created_at, order_index
    FROM (
      SELECT session_id, LENGTH(content) AS content_length,
             LENGTH(COALESCE(tool_calls, '')) AS tool_calls_length,
             runtime_status,
             CASE WHEN runtime_error IS NULL THEN 0 ELSE 1 END AS has_runtime_error,
             created_at, order_index,
             ROW_NUMBER() OVER (
               PARTITION BY session_id ORDER BY order_index DESC
             ) AS response_rank
      FROM chat_messages
      WHERE session_id IN (${placeholders})
        AND role = 'assistant'
        AND TRIM(content) <> ''
    )
    WHERE response_rank = 1
  `).all(...sessionIds) as LatestAssistantVersionRow[];

  return new Map(rows.map((row) => [
    row.session_id,
    [
      row.created_at,
      row.order_index,
      row.content_length,
      row.tool_calls_length,
      row.runtime_status ?? "",
      row.has_runtime_error,
    ].join(":"),
  ]));
}

function reconcilePreDispatchTurns(chatSessionIds: number[]): void {
  failStaleGardenPreDispatchTurns({
    chatSessionIds,
    staleBefore: new Date(
      Date.now() - GARDEN_PRE_DISPATCH_STALE_MS,
    ).toISOString(),
  });
}

function cleanTitle(value: unknown): string {
  const title =
    typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  return title.slice(0, 80) || "New chat";
}

function chatHistorySurface(value: unknown): ChatHistorySurface {
  return value === "assistant" ? "assistant" : "garden_chat";
}

// Each message runs ~17 helpers below over the same tool_calls text, and each
// used to JSON.parse it again. Reuse the last few parses, only for the current
// synchronous read (cleared on the next microtask): results are never shared
// between requests, and a garden's whole tool_calls are never held at once.
const recentJsonParses = new Map<string, unknown>();
function parseJson(value: string): unknown {
  if (recentJsonParses.has(value)) return recentJsonParses.get(value);
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (recentJsonParses.size === 0) queueMicrotask(() => recentJsonParses.clear());
  recentJsonParses.set(value, parsed);
  if (recentJsonParses.size > 4) recentJsonParses.delete(recentJsonParses.keys().next().value as string);
  return parsed;
}

function parseSources(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = parseJson(value);
    return Array.isArray(parsed)
      ? parsed.filter((item) => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseTokenUsage(value: string | null): ChatTokenUsage | undefined {
  if (!value) return undefined;
  try {
    return normalizeChatTokenUsage(parseJson(value)) ?? undefined;
  } catch {
    return undefined;
  }
}

function parseVerification(
  value: string | null,
): VerificationSummary | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseJson(value) as { verification?: unknown };
    const verification = parsed?.verification;
    if (!verification || typeof verification !== "object") return undefined;
    const state = (verification as { state?: unknown }).state;
    if (
      ![
        "verified",
        "partially_verified",
        "unverified",
        "contradicted",
        "not_applicable",
      ].includes(String(state))
    )
      return undefined;
    // This read feeds browsers only; the raw tool payloads stay in the DB.
    return trimVerificationForTransport(verification as VerificationSummary);
  } catch {
    return undefined;
  }
}

function parseResponseDuration(value: string | null): number | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseJson(value) as { responseDurationMs?: unknown };
    const duration = Number(parsed?.responseDurationMs);
    return Number.isFinite(duration) && duration >= 0
      ? Math.trunc(duration)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseThinking(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseJson(value) as { reasoning?: unknown };
    return typeof parsed?.reasoning === "string" && parsed.reasoning.trim()
      ? parsed.reasoning
      : undefined;
  } catch {
    return undefined;
  }
}

function parseProgressNotes(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = parseJson(value) as { progressNotes?: unknown };
    return Array.isArray(parsed?.progressNotes)
      ? parsed.progressNotes
          .filter(
            (note): note is string =>
              typeof note === "string" && Boolean(note.trim()),
          )
          .map((note) => note.trim())
      : [];
  } catch {
    return [];
  }
}

function parseResponseCompletedAt(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseJson(value) as { responseCompletedAt?: unknown };
    return typeof parsed.responseCompletedAt === "string" &&
      Number.isFinite(Date.parse(parsed.responseCompletedAt))
      ? parsed.responseCompletedAt
      : undefined;
  } catch {
    return undefined;
  }
}

function parsePendingPermissions(value: string | null): Array<Record<string, unknown>> {
  if (!value) return [];
  try {
    const parsed = parseJson(value) as { pendingPermissions?: unknown };
    return Array.isArray(parsed?.pendingPermissions)
      ? parsed.pendingPermissions.filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === "object" && !Array.isArray(item),
        )
      : [];
  } catch {
    return [];
  }
}

function parseGenerativeUiResources(value: string | null): GenerativeUiResource[] {
  if (!value) return [];
  try {
    const parsed = parseJson(value) as { uiResources?: unknown };
    return normalizeGenerativeUiResources(parsed?.uiResources);
  } catch {
    return [];
  }
}

function parseInternalAgentContinuation(value: string | null): boolean {
  if (!value) return false;
  try {
    const parsed = parseJson(value) as { internalAgentContinuation?: unknown };
    return parsed?.internalAgentContinuation === true;
  } catch {
    return false;
  }
}

function parseClarificationAnswer(
  value: string | null,
  clientMessageId: string | null,
): boolean {
  if (clientMessageId?.startsWith("clarify:")) return true;
  if (!value) return false;
  try {
    const parsed = parseJson(value) as { clarificationAnswer?: unknown };
    return parsed?.clarificationAnswer === true;
  } catch {
    return false;
  }
}

function correctionFields(message: ChatMessageRow) {
  if (message.role !== "user" || !message.client_message_id?.startsWith("steer:")) return {};
  const saved = message.tool_calls ? parseJson(message.tool_calls) as Partial<ChatMessage> | null : null;
  const target = saved?.courseCorrectionTargetClientMessageId;
  const note = saved?.courseCorrectionNoteIndex;
  const offset = saved?.courseCorrectionOffset;
  return {
    courseCorrection: true,
    ...(typeof target === "string" && target ? { courseCorrectionTargetClientMessageId: target } : {}),
    ...(typeof note === "number" && Number.isSafeInteger(note) && note >= 0 ? { courseCorrectionNoteIndex: note } : {}),
    courseCorrectionOffset: typeof offset === "number" && Number.isSafeInteger(offset) && offset >= 0 ? offset : 0,
  };
}

function parseSelectedText(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseJson(value) as { selectedText?: unknown };
    if (typeof parsed?.selectedText !== "string") return undefined;
    return parsed.selectedText.trim().slice(0, 4_000) || undefined;
  } catch {
    return undefined;
  }
}

function parseBranchGroupId(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseJson(value) as { branchGroupId?: unknown };
    return typeof parsed?.branchGroupId === "string"
      ? parsed.branchGroupId.trim().slice(0, 200) || undefined
      : undefined;
  } catch {
    return undefined;
  }
}

function parseTextSelection(
  value: string | null,
): ChatTextSelectionReference | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseJson(value) as { textSelection?: unknown };
    return normalizeChatTextSelectionReference(parsed?.textSelection) ?? undefined;
  } catch {
    return undefined;
  }
}

function parseInlineSelection(
  value: string | null,
): QuartzInlineSelectionReference | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseJson(value) as { inlineSelection?: unknown };
    const selection = parsed?.inlineSelection;
    if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
      return undefined;
    }
    const record = selection as Record<string, unknown>;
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
  } catch {
    return undefined;
  }
}

function parseExternalAgentFields(
  value: string | null,
  role: ChatRole,
): ReturnType<typeof externalAgentMessageFields> {
  // A launch stores the run descriptor on both halves of the turn so the
  // canonical store can detect a replayed clientMessageId. Only the assistant
  // half may carry it back into a transcript — the writer that finalizes a run
  // matches on the descriptor, and a user message wearing one gets its text
  // replaced by the agent's answer.
  if (!value || role !== "assistant") return {};
  try {
    const parsed = parseJson(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? externalAgentMessageFields(parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseAttachmentFields(
  value: string | null,
): Pick<
  ChatMessage,
  | "attachmentNames"
  | "attachments"
  | "focusedDocumentNames"
  | "focusedDocumentSlugs"
> {
  if (!value) return {};
  try {
    const parsed = parseJson(value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    const attachmentNames = Array.isArray(parsed.attachmentNames)
      ? parsed.attachmentNames
          .filter(
            (name): name is string =>
              typeof name === "string" && Boolean(name.trim()),
          )
          .map((name) => name.trim().slice(0, 240))
      : [];
    const attachments = normalizeChatMessageAttachments(parsed.attachments);
    const focusedDocumentNames = normalizeFocusedDocumentNames(
      parsed.focusedDocumentNames,
    );
    const focusedDocumentSlugs = normalizeFocusedDocumentSlugs(
      parsed.focusedDocumentSlugs,
    );
    return {
      ...(attachmentNames.length ? { attachmentNames } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(focusedDocumentNames.length ? { focusedDocumentNames } : {}),
      ...(focusedDocumentSlugs.length ? { focusedDocumentSlugs } : {}),
    };
  } catch {
    return {};
  }
}

function getUserId(): Promise<number | null> {
  return getServerSession(authOptions).then((session) => {
    const id = Number((session?.user as { id?: string } | undefined)?.id);
    return Number.isFinite(id) ? id : null;
  });
}

interface ClusterAccess {
  id: number;
  ownerId: number;
  chatAccessible: boolean;
  visibility: "private" | "public";
}

function getClusterAccess(clusterSlug: string): ClusterAccess | null {
  const row = db
    .prepare(
      "SELECT id, user_id, chat_accessible, visibility FROM clusters WHERE slug = ?",
    )
    .get(clusterSlug) as
    | {
        id: number;
        user_id: number;
        chat_accessible: number;
        visibility: "private" | "public";
      }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    ownerId: row.user_id,
    chatAccessible: Boolean(row.chat_accessible),
    visibility: row.visibility === "public" ? "public" : "private",
  };
}

async function readSessions(
  clusterId: number,
  currentUserId: number,
  filterUserId: number | null,
  includeUsername: boolean,
  historySurface: ChatHistorySurface,
  sessionId?: number,
  pageKey: string | null = null,
) {
  let rows: ChatSessionRow[];
  const sessionFilter = sessionId === undefined ? "" : " AND cs.id = ?";
  // Temporary conversations can be read by exact id while their originating
  // view is mounted, but they are never part of a history or rail listing.
  const historyFilter =
    sessionId === undefined ? " AND COALESCE(c.temporary, 0) = 0" : "";

  if (includeUsername) {
    rows = db
      .prepare(
        `SELECT cs.id, cs.user_id, cs.title, cs.created_at, cs.updated_at,
                cs.conversation_id, c.public_id AS conversation_public_id,
                c.temporary AS temporary, c.archived_at AS archived_at,
                u.username AS owner_username
         FROM chat_sessions cs
         JOIN users u ON u.id = cs.user_id
         LEFT JOIN conversations c ON c.id = cs.conversation_id
         WHERE cs.cluster_id = ? AND cs.history_surface = ? AND cs.page_key = COALESCE(?, cs.page_key)${sessionFilter}${historyFilter}
         ORDER BY cs.updated_at DESC, cs.id DESC`,
      )
      .all(
        ...(sessionId === undefined
          ? [clusterId, historySurface, pageKey]
          : [clusterId, historySurface, pageKey, sessionId]),
      ) as ChatSessionRow[];
  } else if (filterUserId !== null) {
    rows = db
      .prepare(
        `SELECT cs.id, cs.user_id, cs.title, cs.created_at, cs.updated_at,
                cs.conversation_id, c.public_id AS conversation_public_id,
                c.temporary AS temporary, c.archived_at AS archived_at
         FROM chat_sessions cs
         LEFT JOIN conversations c ON c.id = cs.conversation_id
         WHERE cs.cluster_id = ? AND cs.user_id = ? AND cs.history_surface = ? AND cs.page_key = COALESCE(?, cs.page_key)${sessionFilter}${historyFilter}
         ORDER BY cs.updated_at DESC, cs.id DESC`,
      )
      .all(
        ...(sessionId === undefined
          ? [clusterId, filterUserId, historySurface, pageKey]
          : [clusterId, filterUserId, historySurface, pageKey, sessionId]),
      ) as ChatSessionRow[];
  } else {
    rows = db
      .prepare(
        `SELECT cs.id, cs.user_id, cs.title, cs.created_at, cs.updated_at,
                cs.conversation_id, c.public_id AS conversation_public_id,
                c.temporary AS temporary, c.archived_at AS archived_at
         FROM chat_sessions cs
         LEFT JOIN conversations c ON c.id = cs.conversation_id
         WHERE cs.cluster_id = ? AND cs.history_surface = ? AND cs.page_key = COALESCE(?, cs.page_key)${sessionFilter}${historyFilter}
         ORDER BY cs.updated_at DESC, cs.id DESC`,
      )
      .all(
        ...(sessionId === undefined
          ? [clusterId, historySurface, pageKey]
          : [clusterId, historySurface, pageKey, sessionId]),
      ) as ChatSessionRow[];
  }

  if (rows.length === 0) return [];

  // A restarted dashboard has lost its run observers. Reconcile the selected
  // owner's workers before reading either the transcript or its active flag.
  for (const row of rows) {
    if (row.user_id === currentUserId && row.conversation_id != null) {
      await reconcileMaxResearchConversation(currentUserId, row.conversation_id);
      await reconcileVibeTradingConversation(currentUserId, row.conversation_id);
      await settleDelegatedWork(currentUserId, row.conversation_id, sessionId !== undefined);
    }
  }

  const ids = rows.map((row) => row.id);
  const placeholders = ids.map(() => "?").join(",");
  reconcilePreDispatchTurns(ids);
  const messages = db
    .prepare(
      `SELECT legacy.session_id, legacy.canonical_message_id,
              CASE WHEN legacy.role = 'user' AND ltrim(legacy.content) LIKE '/%' THEN COALESCE(
                (SELECT CASE WHEN json_valid(r.metadata) THEN json_extract(r.metadata, '$.planMode') END
                 FROM conversation_message_reads r WHERE r.id = legacy.canonical_message_id),
                CASE WHEN json_valid(legacy.tool_calls) THEN json_extract(legacy.tool_calls, '$.planMode') END
              ) END AS plan_mode,
              COALESCE(canonical.client_message_id,
                CASE WHEN json_valid(legacy.tool_calls)
                  THEN json_extract(legacy.tool_calls, '$.clientMessageId') END
              ) AS client_message_id, legacy.role,
              -- A browser snapshot saved while the answer was still held back
              -- left some mirrors blank; the finished canonical text wins.
              CASE WHEN legacy.role = 'assistant' AND TRIM(COALESCE(canonical.content, '')) <> ''
                    AND (canonical.status = 'aborted' OR
                      (canonical.status = 'complete' AND TRIM(legacy.content) = ''))
                THEN canonical.content ELSE legacy.content END AS content,
              legacy.sources, CASE WHEN legacy.runtime_status = 'pending' AND canonical.client_message_id LIKE 'goal:%'
                THEN COALESCE(canonical.token_usage, legacy.token_usage) ELSE legacy.token_usage END AS token_usage,
              CASE WHEN legacy.runtime_status = 'pending' AND canonical.client_message_id LIKE 'goal:%'
                THEN COALESCE(
                  (SELECT r.metadata FROM conversation_message_reads r WHERE r.id = legacy.canonical_message_id),
                  legacy.tool_calls)
                ELSE legacy.tool_calls END AS tool_calls,
              legacy.runtime_status, legacy.runtime_error, legacy.created_at
       FROM chat_messages legacy
       -- Never LEFT JOIN the conversation_message_reads view: SQLite cannot
       -- flatten a view that is itself a join on the right of a LEFT JOIN, so
       -- it materializes every conversation message through the storage
       -- decoder on each call (~30 s on a large database, which starved the
       -- event loop until the watchdog restarted the dashboard). The raw
       -- columns come from the table; only the possibly-compressed metadata is
       -- decoded, per row, through a primary-key lookup.
       LEFT JOIN conversation_messages canonical
         ON canonical.id = legacy.canonical_message_id
       WHERE legacy.session_id IN (${placeholders})
       ORDER BY legacy.session_id, legacy.order_index`,
    )
    .all(...ids) as ChatMessageRow[];

  ensureGardenResponseBranches(db);
  return presentSessions(rows, currentUserId, messages, false);
}

// Match the warm transcript budget. Count the stored bytes plus an estimate
// for each row's fixed fields before bringing a speculative history into JS.
const PREPARED_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

// Before a click the rail may still reject this chat. Read only a complete,
// unambiguous owner transcript. The normal route reconciles workers and can
// launch a hand-back. Even the conversation_message_reads view queues a
// storage activity write. Neither belongs in a speculative request.
function prepareTranscript(clusterId: number, userId: number, sessionId: number) {
  return db.transaction(() => {
    const session = db.prepare(`
      SELECT cs.id, cs.user_id, cs.title, cs.created_at, cs.updated_at,
             c.id AS conversation_id, c.public_id AS conversation_public_id,
             (SELECT COUNT(*) FROM conversation_messages WHERE conversation_id = c.id) AS total,
             (SELECT COUNT(*) FROM chat_messages WHERE session_id = cs.id
              HAVING SUM(192 + octet_length(content) + COALESCE(octet_length(tool_calls), 0)
                + COALESCE(octet_length(sources), 0) + COALESCE(octet_length(token_usage), 0)) <= ?) AS mirrored
      FROM chat_sessions cs
      JOIN clusters g ON g.id = cs.cluster_id AND g.user_id = cs.user_id
      JOIN conversations c ON c.id = cs.conversation_id AND c.user_id = cs.user_id
        AND c.legacy_chat_session_id = cs.id AND c.default_garden_id = cs.cluster_id
      WHERE cs.id = ? AND cs.cluster_id = ? AND cs.user_id = ?
        AND g.visibility = 'private' AND cs.history_surface = 'garden_chat' AND cs.page_key = ''
        AND c.surface = 'garden_chat' AND c.temporary = 0 AND c.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM hermes_runtime_sessions rs JOIN hermes_runs r ON r.runtime_session_id = rs.id
          WHERE (rs.chat_session_id = cs.id OR rs.conversation_id = c.id) AND r.status = 'active')
    `).get(PREPARED_TRANSCRIPT_BYTES, sessionId, clusterId, userId) as (ChatSessionRow & {
      conversation_id: number; total: number; mirrored: number | null;
    }) | undefined;
    if (!session) return [];
    const { total, mirrored, ...row } = session;
    if (!total || total !== mirrored) return [];
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'garden_response_branches'").get() &&
        db.prepare("SELECT 1 FROM garden_response_branches WHERE session_id = ? LIMIT 1").get(sessionId)) return [];

    // Both representations must agree on every row. Use the same plain
    // metadata allowlist as the window reader, including on canonical rows.
    const messages = db.prepare(`
      SELECT m.session_id, m.order_index, m.canonical_message_id, c.client_message_id,
             m.role, m.content, m.sources, m.token_usage, m.tool_calls, NULL AS plan_mode,
             m.runtime_status, m.runtime_error, m.created_at
      FROM chat_messages m JOIN conversation_messages c ON c.id = m.canonical_message_id
        AND c.conversation_id = ? AND c.order_index = m.order_index AND c.role = m.role
        AND c.status = 'complete' AND c.surface = 'garden_chat' AND c.content = m.content
      WHERE m.session_id = ? AND m.runtime_error IS NULL AND (m.runtime_status IS NULL OR m.runtime_status = 'complete')
        AND c.client_message_id NOT LIKE 'goal:%' AND c.client_message_id NOT LIKE 'agent-launch-%'
        AND c.client_message_id NOT LIKE 'server-handback-%'
        AND COALESCE(octet_length(m.tool_calls), 0) <= 1024 AND c.metadata IS m.tool_calls
        AND NOT EXISTS (SELECT 1 FROM storage_message_payloads WHERE message_id = c.id)
      ORDER BY m.order_index
    `).all(row.conversation_id, sessionId) as Array<ChatMessageRow & { order_index: number }>;
    if (messages.length !== total || messages.some((message, index) =>
        !plainMetadata(message.tool_calls) || !message.content.trim() ||
        (index > 0 && message.order_index === messages[index - 1].order_index))) return [];
    return presentSessions([row], userId, messages, true);
  })();
}

function presentSessions(rows: ChatSessionRow[], currentUserId: number, messages: ChatMessageRow[], prepared: boolean) {
  const ids = rows.map(row => row.id);
  const placeholders = ids.map(() => "?").join(",");
  const bySession = new Map<number, ChatMessage[]>();
  for (const message of messages) {
    const existing = bySession.get(message.session_id) ?? [];
    const contentVersions = message.role === "assistant" ? readMessageVersions({
      content: message.content, metadata: message.tool_calls, created_at: message.created_at,
    }) : null;
    const usage = parseTokenUsage(message.token_usage);
    const verification = parseVerification(message.tool_calls) ?? (message.role === "assistant" &&
      (message.runtime_status === "failed" || message.runtime_status === "aborted") ? modelVerification(null) : undefined);
    const responseDurationMs = parseResponseDuration(message.tool_calls);
    const responseCompletedAt = parseResponseCompletedAt(message.tool_calls);
    const progressNotes = parseProgressNotes(message.tool_calls);
    const thinking = message.role === "assistant" ? parseThinking(message.tool_calls) : undefined;
    const pendingPermissions = parsePendingPermissions(message.tool_calls);
    const uiResources = parseGenerativeUiResources(message.tool_calls);
    const internalAgentContinuation =
      message.role === "user" &&
      parseInternalAgentContinuation(message.tool_calls);
    const clarificationAnswer =
      message.role === "user" &&
      parseClarificationAnswer(
        message.tool_calls,
        message.client_message_id,
      );
    const selectedText =
      message.role === "user" ? parseSelectedText(message.tool_calls) : undefined;
    const inlineSelection = parseInlineSelection(message.tool_calls);
    const textSelection = parseTextSelection(message.tool_calls);
    const externalAgent = parseExternalAgentFields(
      message.tool_calls,
      message.role,
    );
    const attachmentFields = parseAttachmentFields(message.tool_calls);
    const branchGroupId = parseBranchGroupId(message.tool_calls);
    existing.push({
      ...(message.canonical_message_id !== null
        ? { id: `msg_${message.canonical_message_id}` }
        : {}),
      ...(message.client_message_id
        ? { clientMessageId: message.client_message_id }
        : {}),
      ...(branchGroupId ? { branchGroupId } : {}),
      role: message.role,
      ...(message.role === "assistant" ? { modelChangesAfter: chatModelChangeLabels(message.tool_calls) } : {}),
      ...(contentVersions && contentVersions.versions.length > 1
        ? { contentVersions: presentMessageVersions(contentVersions) } : {}),
      ...delegatedAgentPresentation(message.content, externalAgent),
      ...(internalAgentContinuation ? { internalAgentContinuation: true } : {}),
      ...(message.client_message_id?.startsWith("goal:") ? { goalContinuation: true,
        activityLabel: (parseJson(message.tool_calls || "{}") as { activityLabel?: string } | null)?.activityLabel,
      } : {}),
      ...(clarificationAnswer ? { clarificationAnswer: true } : {}),
      ...correctionFields(message),
      ...(message.plan_mode === 0 || message.plan_mode === 1 ? { planMode: Boolean(message.plan_mode) } : {}),
      ...(selectedText ? { selectedText } : {}),
      ...(inlineSelection ? { inlineSelection } : {}),
      ...(textSelection ? { textSelection } : {}),
      createdAt: message.created_at,
      sources: parseSources(message.sources),
      ...(usage ? { usage } : {}),
      ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
      ...(responseCompletedAt ? { responseCompletedAt } : {}),
      ...(progressNotes.length ? { progressNotes } : {}),
      ...(thinking ? { thinking } : {}),
      ...(message.role === "assistant" && pendingPermissions.length
        ? { pendingPermissions }
        : {}),
      ...(message.role === "assistant" && message.runtime_error
        ? { runtimeError: message.runtime_error }
        : {}),
      ...(message.role === "assistant"
        ? persistedResponseState(message.runtime_status, message.tool_calls) : {}),
      ...(uiResources.length ? { uiResources } : {}),
      ...(verification ? { verification } : {}),
      ...attachmentFields,
    });
    bySession.set(message.session_id, existing);
  }

  const running = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT rs.chat_session_id AS chat_session_id
           FROM hermes_runs r
           JOIN hermes_runtime_sessions rs ON rs.id = r.runtime_session_id
           WHERE r.status = 'active' AND rs.chat_session_id IN (${placeholders})`,
        )
        .all(...ids) as Array<{ chat_session_id: number }>
    ).map((row) => row.chat_session_id),
  );
  for (const pending of db.prepare(`
    SELECT DISTINCT session_id AS chat_session_id
    FROM chat_messages
    WHERE runtime_status = 'pending' AND session_id IN (${placeholders})
  `).all(...ids) as Array<{ chat_session_id: number }>) {
    running.add(pending.chat_session_id);
  }
  const externalActivity = summarizeConversationMessages(
    rows
      .map((row) => row.conversation_id)
      .filter((id): id is number => id !== null && id !== undefined),
  );
  const latestAssistantVersions = readLatestAssistantVersions(ids);

  return rows.map(({ conversation_public_id: conversationId, temporary, archived_at, ...row }) => ({
    ...row,
    conversationId: conversationId ?? null,
    temporary: Number(temporary ?? 0) === 1,
    archived: archived_at != null,
    ownerUsername: row.owner_username ?? undefined,
    isOwn: row.user_id === currentUserId,
    messages: projectGardenResponseBranches(bySession.get(row.id) ?? []),
    runtimeControl: row.user_id === currentUserId ? readChatRuntimeControl(db, row.id) : null,
    branchGroups: prepared ? {} : trimGardenResponseBranchesForTransport(readGardenResponseBranches(db, row.id)),
    latestAssistantVersion: latestAssistantVersions.get(row.id) ?? null,
    active:
      running.has(row.id) ||
      (row.conversation_id !== null &&
        row.conversation_id !== undefined &&
        externalActivity.get(row.conversation_id)?.externalAgentActive === true),
  }));
}

/**
 * The rail's rows: one lightweight record per chat, without any transcript.
 *
 * The Garden rail is the Terminal's rail, so it needs the same three marks the
 * Terminal reads off a conversation — pinned, highlight, and "this chat is
 * still working". Those live on the canonical `conversations` row rather than
 * on the legacy `chat_sessions` row the Garden addresses its chats by, so this
 * joins the two and answers in the legacy id the Garden can actually open.
 */
function readSessionSummaries(
  clusterId: number,
  currentUserId: number,
  filterUserId: number | null,
  historySurface: ChatHistorySurface,
  pageKey: string | null = null,
) {
  const rows = db
    .prepare(
      `SELECT cs.id, cs.user_id, cs.title, cs.created_at, cs.updated_at, cs.page_key,
              u.username AS owner_username,
              c.id AS conversation_row_id, c.public_id AS conversation_public_id,
              c.pinned_at AS pinned_at, c.highlight AS highlight,
              c.temporary AS temporary, c.archived_at AS archived_at,
              c.origin_label AS origin_label, c.surface AS conversation_surface
       FROM chat_sessions cs
       JOIN users u ON u.id = cs.user_id
       LEFT JOIN conversations c ON c.id = cs.conversation_id
       WHERE cs.cluster_id = ? AND cs.history_surface = ? AND cs.page_key = COALESCE(?, cs.page_key)${filterUserId !== null ? " AND cs.user_id = ?" : ""}
         AND COALESCE(c.temporary, 0) = 0
       ORDER BY (c.pinned_at IS NOT NULL) DESC, cs.updated_at DESC, cs.id DESC`,
    )
    .all(
      ...(filterUserId !== null
        ? [clusterId, historySurface, pageKey, filterUserId]
        : [clusterId, historySurface, pageKey]),
    ) as Array<
    ChatSessionRow & {
      conversation_row_id: number | null;
      conversation_public_id: string | null;
      pinned_at: string | null;
      highlight: string | null;
      temporary: number | null;
      page_key: string;
      origin_label: string | null;
      conversation_surface: ConversationRow["surface"] | null;
    }
  >;

  if (rows.length === 0) return [];

  // "Still working" in one query rather than one per row: a rail that polls
  // cannot afford a runtime lookup per chat. A turn in flight is an active run
  // on a runtime session bound to the chat; an agent run in flight is a
  // still-running external-agent turn in the canonical transcript.
  const ids = rows.map((row) => row.id);
  const placeholders = ids.map(() => "?").join(",");
  reconcilePreDispatchTurns(ids);
  const running = new Set(
    (
      db
        .prepare(
          `SELECT DISTINCT rs.chat_session_id AS chat_session_id
           FROM hermes_runs r
           JOIN hermes_runtime_sessions rs ON rs.id = r.runtime_session_id
           WHERE r.status = 'active' AND rs.chat_session_id IN (${placeholders})`,
        )
        .all(...ids) as Array<{ chat_session_id: number }>
    ).map((row) => row.chat_session_id),
  );
  for (const pending of db.prepare(`
    SELECT DISTINCT session_id AS chat_session_id
    FROM chat_messages
    WHERE runtime_status = 'pending' AND session_id IN (${placeholders})
  `).all(...ids) as Array<{ chat_session_id: number }>) {
    running.add(pending.chat_session_id);
  }
  const externalActivity = summarizeConversationMessages(
    rows
      .map((row) => row.conversation_row_id)
      .filter((id): id is number => id !== null),
  );
  const latestAssistantVersions = readLatestAssistantVersions(ids);

  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    created_at: row.created_at,
    updated_at: row.updated_at,
    isOwn: row.user_id === currentUserId,
    ownerUsername: row.owner_username ?? undefined,
    conversationId: row.conversation_public_id,
    pinned: row.pinned_at !== null,
    archived: row.archived_at != null,
    // An unknown slug (an older palette, a hand-edited row) presents as no
    // highlight rather than as a color the rail cannot paint.
    highlight: isChatHighlight(row.highlight) ? row.highlight : null,
    latestAssistantVersion: latestAssistantVersions.get(row.id) ?? null,
    /** The reader page or file this Assistant chat belongs to ('' = garden home). */
    pageKey: row.page_key,
    /** Where the chat came from, as the Terminal names it minus the garden ("Code", "Workspace"). */
    originLabel: gardenChatOriginLabel({
      originLabel: row.origin_label,
      surface: row.conversation_surface ?? "garden_chat",
      historySurface,
    }),
    active:
      running.has(row.id) ||
      (row.conversation_row_id !== null &&
        externalActivity.get(row.conversation_row_id)?.externalAgentActive ===
          true),
  }));
}

/**
 * The garden's chats that live outside its workspace: the Quartz reader's
 * Explore Assistant and the PDF Assistant of this garden's PDFs. The Terminal
 * already lists them as "<Garden>: Explore: ..." and "PDF Assistant:
 * ..."; the garden rail shows the same chats with the same prefixes. They are
 * canonical conversations addressed by their public id, so they open in the
 * Terminal hub that can continue any surface's chat.
 */
function readLinkedGardenChats(clusterId: number, userId: number) {
  const rows = db
    .prepare(
      `SELECT c.*,
              EXISTS (SELECT 1 FROM chat_sessions cs
                      WHERE cs.conversation_id = c.id AND cs.history_surface = 'assistant'
                        AND cs.cluster_id = ?) AS explore_assistant
       FROM conversations c
       WHERE c.user_id = ? AND c.temporary = 0 AND c.archived_at IS NULL AND c.buzz_room_id IS NULL
         AND (
           EXISTS (SELECT 1 FROM chat_sessions cs
                   WHERE cs.conversation_id = c.id AND cs.history_surface = 'assistant'
                     AND cs.cluster_id = ?)
           OR (c.default_garden_id = ? AND c.origin_label IN ('PDF', 'PDF Assistant'))
         )
       ORDER BY (c.pinned_at IS NOT NULL) DESC, c.updated_at DESC, c.id DESC`,
    )
    .all(clusterId, userId, clusterId, clusterId) as Array<
    ConversationRow & { explore_assistant: number }
  >;
  if (rows.length === 0) return [];
  const activity = summarizeConversationMessages(rows.map((row) => row.id));
  return rows.map((row) => {
    const summary = presentHermesSessionSummary(row, activity.get(row.id));
    return {
      id: row.public_id,
      title: row.title,
      updated_at: row.updated_at,
      originLabel: row.explore_assistant
        ? EXPLORE_ASSISTANT_ORIGIN_LABEL
        : PDF_ASSISTANT_ORIGIN_LABEL,
      pinned: row.pinned_at !== null,
      highlight: isChatHighlight(row.highlight) ? row.highlight : null,
      active:
        Boolean(summary.activeRun) ||
        summary.externalAgentActive ||
        summary.pendingMessageCount > 0,
      // Where the chat lives, for the workspace's launch control.
      launch: summary.launch,
    };
  });
}

/** A Quartz page slug or `file:<id>`; anything else (or nothing) means no page filter. */
function chatPageKey(value: unknown): string | null {
  return typeof value === "string" && value.length <= 400 && !/[\x00-\x1f]/.test(value) ? value : null;
}

export async function GET(request: Request) {
  const userId = await getUserId();
  if (!userId)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { searchParams } = new URL(request.url);
  const clusterSlug = searchParams.get("clusterSlug")?.trim();
  const historySurface = chatHistorySurface(searchParams.get("historySurface"));
  // The reader's Assistant asks for one page's chats; without it every chat in the garden is listed.
  const pageKey = chatPageKey(searchParams.get("pageKey"));
  if (!clusterSlug) {
    return NextResponse.json(
      { error: "clusterSlug is required" },
      { status: 400 },
    );
  }

  const access = getClusterAccess(clusterSlug);
  if (!access)
    return NextResponse.json({ error: "Garden not found" }, { status: 404 });

  const isOwner = access.ownerId === userId;
  const includePublicChats =
    historySurface === "garden_chat" &&
    isOwner &&
    searchParams.get("includePublicChats") === "1" &&
    access.visibility === "public" &&
    access.chatAccessible;
  const requestedSessionId = searchParams.get("sessionId");
  const sessionId = requestedSessionId === null
    ? undefined
    : Number(requestedSessionId);
  if (
    requestedSessionId !== null &&
    (!Number.isInteger(sessionId) || Number(sessionId) <= 0)
  ) {
    return NextResponse.json({ error: "Invalid session id" }, { status: 400 });
  }

  if (!isOwner && !access.chatAccessible) {
    return NextResponse.json({ error: "Garden not found" }, { status: 404 });
  }

  // Always consume the marker, even if malformed. Falling through to the
  // ordinary GET here could start work for a chat nobody actually opened.
  if (searchParams.has("prepareTranscript")) {
    const sessions = isOwner && sessionId && Number.isSafeInteger(sessionId) &&
      searchParams.get("prepareTranscript") === "1" &&
      [...searchParams.keys()].every(key => ["clusterSlug", "sessionId", "prepareTranscript"].includes(key)
        && searchParams.getAll(key).length === 1)
      ? prepareTranscript(access.id, userId, sessionId) : [];
    return NextResponse.json({ sessions }, { headers: { "Cache-Control": "private, no-store" } });
  }

  // Keep the partial response structurally separate from full, writable
  // sessions. Unsupported requests never fall through to a full history read.
  if (searchParams.has("windowAt")) {
    const window = process.env.NEXT_PUBLIC_BREADBOARD_CHAT_WINDOW === "1" &&
      isOwner && sessionId && historySurface === "garden_chat" && !pageKey &&
      !searchParams.has("includePublicChats") && !searchParams.has("summary")
      ? readGardenWindow(db, userId, access.id, sessionId, searchParams.get("windowAt")!,
        request.headers.get("x-breadboard-chat-revision") ?? "")
      : null;
    return NextResponse.json({ window }, { headers: { "Cache-Control": "private, no-store" } });
  }

  // `summary=1` is the sidebar's request: rows only, no transcripts. The full
  // read below loads every message of every chat, which is affordable once when
  // a garden opens and not at all on a rail that polls every few seconds.
  if (searchParams.get("summary") === "1") {
    return NextResponse.json({
      sessions: readSessionSummaries(
        access.id,
        userId,
        includePublicChats ? null : userId,
        historySurface,
        pageKey,
      ),
      // Only the workspace rail lists the garden's other assistants, and only
      // the reader's own: they are private conversations, never public chats.
      ...(historySurface === "garden_chat" && pageKey === null
        ? { linkedChats: readLinkedGardenChats(access.id, userId) }
        : {}),
    });
  }

  const sessions = await readSessions(
    access.id,
    userId,
    includePublicChats ? null : userId,
    includePublicChats,
    historySurface,
    sessionId,
    pageKey,
  );
  return NextResponse.json({ sessions });
}

export async function POST(request: Request) {
  const userId = await getUserId();
  if (!userId)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = await request.json();
  const historySurface = chatHistorySurface(body.historySurface);
  const temporary = body.temporary === true;
  const clusterSlug =
    typeof body.clusterSlug === "string" ? body.clusterSlug.trim() : "";
  if (!clusterSlug) {
    return NextResponse.json(
      { error: "clusterSlug is required" },
      { status: 400 },
    );
  }

  const access = getClusterAccess(clusterSlug);
  if (!access)
    return NextResponse.json({ error: "Garden not found" }, { status: 404 });

  const isOwner = access.ownerId === userId;
  if (!isOwner && !access.chatAccessible) {
    return NextResponse.json({ error: "Garden not found" }, { status: 404 });
  }

  const result = db
    .prepare(
      "INSERT INTO chat_sessions (cluster_id, user_id, title, history_surface, page_key) VALUES (?, ?, ?, ?, ?)",
    )
    .run(access.id, userId, cleanTitle(body.title), historySurface, chatPageKey(body.pageKey) ?? "");

  ensureConversationForLegacyChatSession(
    Number(result.lastInsertRowid),
    userId,
    db,
    { temporary },
  );
  const session = db
    .prepare(
      `SELECT cs.id, cs.user_id, cs.title, cs.created_at, cs.updated_at,
              cs.conversation_id, c.public_id AS conversation_public_id,
              c.temporary AS temporary, c.archived_at AS archived_at
       FROM chat_sessions cs
       LEFT JOIN conversations c ON c.id = cs.conversation_id
       WHERE cs.id = ?`,
    )
    .get(result.lastInsertRowid) as ChatSessionRow;

  const {
    conversation_public_id: conversationId,
    temporary: storedTemporary,
    ...legacySession
  } = session;

  return NextResponse.json({
    session: {
      ...legacySession,
      conversationId: conversationId ?? null,
      temporary: Number(storedTemporary ?? 0) === 1,
      isOwn: true,
      messages: [],
    },
  });
}
