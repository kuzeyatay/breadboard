import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { notificationMessageKeys } from '../chat-notification-visibility.ts';
import { COMPANION_WAIT_MS } from "../generative-ui/turn-flow.ts";
import { PRIMARY_CHAT_TITLE } from "../conversations/origin-label.ts";
import { botNotificationNames, INITIATIVE_MESSAGE_SQL, PHONE_COPY_SQL } from "./origin.ts";
import type { UnreadChatRecord } from "../conversations/unread.ts";
import type {
  ChatNotificationRecord,
  ChatNotificationTarget,
} from "../chat-notification-inbox.ts";

/**
 * Account-scoped state behind the "Response ready" corner notices.
 *
 * Everything that decides whether a notice is shown lives here, in the
 * database, rather than in a browser: the desktop shell opens the dashboard
 * on a fresh loopback port each launch, and a person routinely has the
 * dashboard and a Garden open side by side. Per-origin storage made every
 * window (and every launch) keep its own copy of what had been dismissed,
 * so a notice closed in one place came back from another. With one record
 * per account, a dismissal made anywhere is a dismissal everywhere.
 */

export const MAX_PENDING_CHAT_NOTIFICATIONS = 24;

interface NotificationRow {
  message_id: number;
  client_message_id: string | null;
  content: string;
  status: "complete" | "failed";
  document_entry_id: string | null;
  inline_request_id: string | null;
  popup_id: string | null;
  external_agent_failed: number | null;
  initiated_by_bread: number;
  updated_at: string;
  conversation_public_id: string;
  conversation_title: string;
  origin_label: string | null;
  prompt: string | null;
  surface: "dashboard_terminal" | "garden_chat";
  legacy_chat_session_id: number | null;
  garden_slug: string | null;
  follow_up?: number | null;
}

interface BaselineRow {
  updated_at: string;
  message_id: number;
}

interface DismissalCandidateRow {
  message_id: number;
  conversation_id: number;
  inline_request_id: string | null;
}

const MESSAGE_METADATA_SQL = `(CASE WHEN json_valid(m.metadata) THEN m.metadata ELSE '{}' END)`;
// The storage projection retains these fields even for compressed messages.
// Extract only the strings the inbox uses, before the row crosses into Node.
function metadataText(path: string): string {
  return `CASE WHEN json_type(m.metadata, '${path}') = 'text' THEN json_extract(m.metadata, '${path}') END`;
}
const INLINE_REQUEST_ID = `CASE WHEN json_valid(m.metadata) THEN
  CASE WHEN COALESCE(json_type(m.metadata, '$.inlineSelection'), 'null') = 'null'
    THEN ${metadataText("$.toolCalls.inlineSelection.requestId")}
    ELSE ${metadataText("$.inlineSelection.requestId")} END END`;
const DOCUMENT_ENTRY_ID = `CASE WHEN json_valid(m.metadata) THEN ${metadataText("$.documentAssistant.entryId")} END`;
const NOTIFICATION_KEYS_SQL = `${INLINE_REQUEST_ID} AS inline_request_id,
  ${DOCUMENT_ENTRY_ID} AS document_entry_id,
  CASE WHEN json_valid(m.metadata) THEN CASE WHEN json_extract(m.metadata, '$.textSelection.mode') = 'inline'
    THEN ${metadataText("$.textSelection.id")} END END AS popup_id`;
const NOTIFICATION_FIELDS_SQL = `${NOTIFICATION_KEYS_SQL},
  ${INITIATIVE_MESSAGE_SQL} AS initiated_by_bread,
  json_extract(${MESSAGE_METADATA_SQL}, '$.externalAgentOutcome') = 'failed' AS external_agent_failed`;
// Reconciled Garden messages can retain their verification under toolCalls.
const EXTERNAL_AGENTS_SQL = `(CASE
  WHEN json_type(${MESSAGE_METADATA_SQL}, '$.verification.externalAgents') = 'array'
    THEN json_extract(${MESSAGE_METADATA_SQL}, '$.verification.externalAgents')
  WHEN json_type(${MESSAGE_METADATA_SQL}, '$.toolCalls.verification.externalAgents') = 'array'
    THEN json_extract(${MESSAGE_METADATA_SQL}, '$.toolCalls.verification.externalAgents')
  ELSE '[]'
END)`;
const MESSAGE_WHITESPACE_SQL = `char(9, 10, 11, 12, 13, 32, 160, 65279)`;
// A response can arrive after another request in a shared chat. Prefer the
// request id and reserve the old positional lookup for unpaired replies.
const TASK_PROMPT_SQL = `COALESCE(
  (SELECT substr(u.content, 1, 400) FROM conversation_messages u
   WHERE u.conversation_id=m.conversation_id AND u.role='user'
     AND u.client_message_id=m.client_message_id AND u.id<m.id ORDER BY u.id DESC LIMIT 1),
  (SELECT substr(u.content, 1, 400) FROM conversation_messages u
   WHERE u.conversation_id=m.conversation_id AND u.role='user' AND u.id<m.id ORDER BY u.id DESC LIMIT 1)
)`;

/**
 * Only assistant turns of a person's own, on-the-record Terminal and Garden
 * chats become notices. Buzz rooms, temporary chats, and turns originating in
 * Telegram or Voice never do. Voice delivers the answer in its own spoken
 * conversation, including when that window has just closed. Telegram already
 * delivers its reply in the originating
 * channel; repeating it as a Breadboard corner notice would make one response
 * look like two separate events. The client message id is durable provenance:
 * unlike Telegram's current-chat binding, it survives `/new` and chat rotation.
 *
 * A complete model turn can still be a hand-off while workers are running.
 * Match assistantHandoffContent's distinction between launch-only provenance
 * and carried results, and wait for directly launched workers to finish too.
 * Apply this before limits, baselines, and dismissals so progress cannot crowd
 * out an answer or mark a worker's eventual result as already seen.
 */
const eligibleAnswers = `c.user_id = @userId
    AND c.temporary = 0
    AND c.buzz_room_id IS NULL
    AND m.role = 'assistant'
    AND m.status IN ('complete', 'failed')`;
// A companion hides the completed text until the worker settles or its
// time limit passes. That timeout can change an inbox without a DB write.
const waitingForCompanion = `m.status = 'complete'
      AND COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.interactiveAnswer.status'), '')
        IN ('routing', 'waiting', 'generating')`;
const withinCompanionWait = `datetime(m.updated_at) > datetime('now', '-${COMPANION_WAIT_MS / 1000} seconds')`;
const readableMessages = (from: string, includeWaiting = false) => `
  FROM ${from}
  JOIN conversations c ON c.id = m.conversation_id
  LEFT JOIN clusters g ON g.id = c.default_garden_id
  WHERE ${eligibleAnswers}
    AND COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.primaryAcknowledgment'), 0) = 0
    AND COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.initiativeCallDelivered'), 0) = 0
    AND NOT ${PHONE_COPY_SQL}
    ${includeWaiting ? "" : `AND NOT (${waitingForCompanion} AND ${withinCompanionWait})`}
    AND NOT COALESCE((
      json_extract(${MESSAGE_METADATA_SQL}, '$.delegatedAgentRun') = 1
      OR json_extract(${MESSAGE_METADATA_SQL}, '$.deliveryChannel') IN ('telegram', 'whatsapp')
    ), 0)
    AND (
      m.status = 'failed'
      OR json_extract(${MESSAGE_METADATA_SQL}, '$.externalAgentOutcome') = 'failed'
      OR (
        trim(m.content, ${MESSAGE_WHITESPACE_SQL}) <> ''
        AND COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.externalAgentOutcome'), '')
          NOT IN ('running', 'aborted')
        AND trim(m.content, ${MESSAGE_WHITESPACE_SQL}) <>
          trim(COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.delegatedAgentPreamble'), ''), ${MESSAGE_WHITESPACE_SQL})
        AND (
          json_array_length(${EXTERNAL_AGENTS_SQL}) = 0
          OR EXISTS (
            SELECT 1 FROM json_each(${EXTERNAL_AGENTS_SQL}) agent
            WHERE CASE WHEN agent.type = 'object'
              THEN json_type(agent.value, '$.carried') = 'true' ELSE 0 END
          )
        )
      )
    )
`;

const READABLE_MESSAGES_SQL = readableMessages("conversation_messages m");
const NOTIFIABLE_SOURCES_SQL = `
    AND COALESCE(c.origin_label, '') <> 'Voice'
    AND c.surface IN ('dashboard_terminal', 'garden_chat')
`;
/**
 * A failed attempt that an automatic retry is already redoing, or has fixed,
 * is not news: the arXiv briefing's failed scheduled run and failed first
 * retry each raised "Response failed" above the answer that followed. The
 * retry's own failure still notifies.
 */
const RETRIED_FAILURE_SQL = `
    AND NOT (m.status = 'failed' AND EXISTS (
      SELECT 1 FROM conversation_messages retry
      WHERE retry.conversation_id = m.conversation_id AND retry.role = 'assistant'
        AND retry.id > m.id AND retry.client_message_id LIKE 'recovery:%'
        AND retry.status IN ('pending', 'complete')
    ))
`;
const NOTIFIABLE_MESSAGES_SQL = `${READABLE_MESSAGES_SQL}${NOTIFIABLE_SOURCES_SQL}${RETRIED_FAILURE_SQL}`;

/**
 * A retry that follows an answer the person already received is a follow-up,
 * not a replacement; its notice says so instead of repeating "Response ready"
 * under the same request heading.
 */
const FOLLOW_UP_SQL = `
      (COALESCE(m.client_message_id, '') LIKE 'recovery:%' AND EXISTS (
        SELECT 1 FROM conversation_messages earlier
        WHERE earlier.conversation_id = m.conversation_id AND earlier.role = 'assistant'
          AND earlier.status = 'complete' AND earlier.id < m.id AND trim(earlier.content) <> ''
          AND earlier.id > COALESCE((SELECT max(asked.id) FROM conversation_messages asked
            WHERE asked.conversation_id = m.conversation_id AND asked.role = 'user' AND asked.id < m.id
              AND COALESCE(CASE WHEN json_valid(asked.metadata)
                THEN json_extract(asked.metadata, '$.internalAgentContinuation') END, 0) <> 1), 0)
      )) AS follow_up`;

// The watchdog found both polls walking old, multi-megabyte replies. Start
// with the account's conversations and use the covering message index for
// status, timestamps and IDs. The subqueries and join order keep SQLite
// from parsing message JSON before the baseline and receipt checks.
const afterBaseline = "(m.updated_at, m.id) > (@afterAt, @afterId)";
// The desktop inbox returns the newest few items. Sort small index entries
// before looking up the replies. LIMIT -1 keeps SQLite from flattening the
// ordered subquery but never cuts off older eligible answers. The outer
// ORDER BY and limit still apply after all delivery and retry exclusions.
function pollCandidates(inbox: "desktop" | "phone" | "unread"): string {
  const newest = inbox === "desktop";
  return `
    WITH candidates AS ${newest ? "NOT MATERIALIZED" : "MATERIALIZED"} (
      SELECT m.id${newest ? ", m.updated_at" : ""} FROM conversations c
      CROSS JOIN conversation_messages m ON m.conversation_id = c.id
      WHERE ${eligibleAnswers}
        AND NOT EXISTS (
          SELECT 1 FROM chat_notification_dismissals d
          WHERE d.user_id = @userId AND d.message_id = m.id
        )
        ${inbox === "unread"
          ? `AND m.updated_at >= min(@afterAt, @notificationAfterAt)
             AND (${afterBaseline} OR ((m.updated_at, m.id) > (@notificationAfterAt, @notificationAfterId)
                 ${NOTIFIABLE_SOURCES_SQL}))`
          : `AND ${afterBaseline} ${NOTIFIABLE_SOURCES_SQL}`}
        ${newest ? "ORDER BY m.updated_at DESC, m.id DESC LIMIT -1" : ""}
    )`;
}
const POLL_SOURCE = "candidates candidate CROSS JOIN conversation_messages m ON m.id = candidate.id";
const POLL_MESSAGES_SQL = readableMessages(POLL_SOURCE);

export function ensureChatNotificationSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_notification_baselines (
      user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      updated_at TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS chat_notification_dismissals (
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message_id   INTEGER NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
      dismissed_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, message_id)
    );

    CREATE TABLE IF NOT EXISTS chat_unread_baselines (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      updated_at TEXT NOT NULL,
      message_id INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conversation_messages_answers
      ON conversation_messages(role, status);
  `);
}

export function chatNotificationMessageId(id: string): number | null {
  const match = /^msg_(\d{1,15})$/.exec(id.trim());
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Garden selected-text turns can temporarily exist twice while their legacy
 * transcript row is reconciled into the canonical conversation. Both copies
 * carry the stable inline request id, although migrated rows nest it under
 * `toolCalls`. Treat that id as the identity of the answer rather than either
 * database row id.
 */
function notificationIdentity(row: Pick<NotificationRow, "inline_request_id" | "conversation_public_id" | "message_id">): string {
  const requestId = row.inline_request_id?.trim();
  return requestId
    ? `${row.conversation_public_id}:inline-selection:${requestId}`
    : `message:${row.message_id}`;
}

/** Stable across the legacy/canonical copies of a selected-text answer. */
export function chatNotificationDeliveryId(database: Database.Database, userId: number, id: string): string {
  const messageId = chatNotificationMessageId(id);
  if (messageId === null) return id;
  const row = database.prepare(`
    SELECT m.id AS message_id, ${INLINE_REQUEST_ID} AS inline_request_id, c.public_id AS conversation_public_id
    FROM conversation_messages m JOIN conversations c ON c.id = m.conversation_id
    WHERE m.id = ? AND c.user_id = ?
  `).get(messageId, userId) as Pick<NotificationRow, "inline_request_id" | "conversation_public_id" | "message_id"> | undefined;
  return row ? notificationIdentity(row) : id;
}

/**
 * The open Ask Here popup that shows this answer. Chat Ask Here saves only
 * `textSelection` (mode "inline"); its id is the popup's notification id.
 * Deliberately not used for the dismissal grouping: one popup holds many turns.
 */
function viewingSelectionId(row: Pick<NotificationRow, "inline_request_id" | "popup_id">): string | undefined {
  return row.inline_request_id?.trim() || row.popup_id?.trim() || undefined;
}

function inlineSelectionRequestIdSql(alias: string): string {
  return `COALESCE(
    CASE WHEN json_valid(${alias}.metadata)
      THEN json_extract(${alias}.metadata, '$.inlineSelection.requestId') END,
    CASE WHEN json_valid(${alias}.metadata)
      THEN json_extract(${alias}.metadata, '$.toolCalls.inlineSelection.requestId') END
  )`;
}

// Test the indexed receipt before opening a message's potentially large
// metadata. A CROSS JOIN alone lets SQLite parse every turn in this chat
// before it looks for the receipt. CASE makes that evaluation conditional.
const UNDISMISSED_EQUIVALENT_SQL = `AND (${inlineSelectionRequestIdSql("m")} IS NULL OR NOT EXISTS (
        SELECT 1 FROM conversation_messages seen
        WHERE seen.conversation_id = m.conversation_id
          AND CASE WHEN EXISTS (
            SELECT 1 FROM chat_notification_dismissals d
            WHERE d.user_id = @userId AND d.message_id = seen.id
          ) THEN ${inlineSelectionRequestIdSql("seen")} = ${inlineSelectionRequestIdSql("m")} ELSE 0 END
      ))`;

function messageKeys(row: Pick<NotificationRow, 'message_id' | 'client_message_id' | 'document_entry_id'>): string[] {
  return notificationMessageKeys({ id: row.message_id, clientMessageId: row.client_message_id,
    entryId: row.document_entry_id });
}

/** Messaging chats say which channel; Breadboard chats show the prompt that was answered. */
function noticeHeading(row: Pick<NotificationRow, "origin_label" | "prompt" | "conversation_title">): string {
  if (row.origin_label === "Telegram" || row.origin_label === "WhatsApp") return row.origin_label;
  const prompt = (row.prompt ?? "").replace(/^\s*\/[a-z0-9:_-]+\s*/i, "").replace(/\s+/g, " ").trim();
  return prompt || row.conversation_title;
}

function notificationFromRow(row: NotificationRow, names: Map<string, string>): ChatNotificationRecord | null {
  const target = row.surface === "garden_chat" && row.legacy_chat_session_id !== null && row.garden_slug
      ? {
          surface: "garden_chat" as const,
          chatId: String(row.legacy_chat_session_id),
          gardenSlug: row.garden_slug,
          conversationId: row.conversation_public_id,
        }
    : {
        surface: "dashboard_terminal" as const,
        chatId: row.conversation_public_id,
      };
  if (!target) return null;

  const failed = row.status === "failed" || row.external_agent_failed === 1;
  const response = row.content.trim() || "The response could not be completed.";
  const inlineSelectionId = viewingSelectionId(row);
  const botName = names.get(row.conversation_public_id);
  return {
    id: `msg_${row.message_id}`,
    messageKeys: messageKeys(row),
    ...(inlineSelectionId ? { inlineSelectionId } : {}),
    title: failed ? "Response failed" : row.follow_up ? "Follow-up ready" : "Response ready",
    type: failed ? "error" : "success",
    response,
    // Bread starts these messages. The last user turn belongs to a different
    // exchange and must not become the heading or task of a new suggestion.
    chatTitle: botName ?? (row.initiated_by_bread ? PRIMARY_CHAT_TITLE : noticeHeading(row)),
    sourceChatTitle: botName ?? row.conversation_title,
    taskPrompt: row.initiated_by_bread ? undefined : row.prompt ?? undefined,
    target,
    updatedAt: row.updated_at,
  };
}

/** Recent eligible answers for the center's initial history, including answers
 * already read. Restrict candidates before loading potentially large metadata. */
export function listRecentChatNotifications(database: Database.Database, userId: number): ChatNotificationRecord[] {
  const rows = database.prepare(`
    SELECT m.id AS message_id,m.client_message_id,m.content,m.status,${NOTIFICATION_FIELDS_SQL},m.updated_at,
      c.public_id AS conversation_public_id,c.title AS conversation_title,c.origin_label,
      ${TASK_PROMPT_SQL} AS prompt,c.surface,
      c.legacy_chat_session_id,g.slug AS garden_slug,${FOLLOW_UP_SQL}
    ${NOTIFIABLE_MESSAGES_SQL}
      AND m.id IN (SELECT recent.id FROM conversation_message_reads recent
        JOIN conversations owner ON owner.id=recent.conversation_id
        WHERE owner.user_id=@userId AND owner.temporary=0 AND owner.buzz_room_id IS NULL
          AND recent.role='assistant' AND recent.status IN ('complete','failed')
        ORDER BY recent.id DESC LIMIT 100)
    ORDER BY m.id DESC LIMIT 50
  `).all({userId}) as NotificationRow[];
  const seen = new Set<string>();
  const names = botNotificationNames(database, userId);
  return rows.flatMap(row => {
    const identity = notificationIdentity(row);
    if (seen.has(identity)) return [];
    seen.add(identity);
    const item = notificationFromRow(row, names);
    return item ? [item] : [];
  });
}

function ensureBaseline(
  database: Database.Database,
  userId: number,
  table: "chat_notification_baselines" | "chat_unread_baselines",
): BaselineRow {
  const read = database.prepare(`SELECT updated_at, message_id FROM ${table} WHERE user_id = ?`);
  const existing = read.get(userId) as BaselineRow | undefined;
  if (existing) return existing;

  const messages = table === "chat_notification_baselines" ? NOTIFIABLE_MESSAGES_SQL : READABLE_MESSAGES_SQL;
  const candidate = database.prepare(`
    SELECT m.id AS message_id, m.updated_at ${messages}
    ORDER BY m.updated_at DESC, m.id DESC LIMIT 1
  `).get({ userId }) as BaselineRow | undefined ?? { updated_at: "", message_id: 0 };
  const inserted = database.prepare(`
    INSERT OR IGNORE INTO ${table} (user_id, updated_at, message_id) VALUES (?, ?, ?)
  `).run(userId, candidate.updated_at, candidate.message_id);
  if (inserted.changes === 1) return candidate;

  // A gateway and a window can initialize the same account concurrently.
  // Read the winning cursor so a newly arrived answer isn't skipped.
  const winner = read.get(userId) as BaselineRow | undefined;
  if (!winner) throw new Error("Chat baseline was not saved.");
  return winner;
}

/**
 * The first read for an account draws a line under everything that already
 * exists: only answers finished after this point are ever announced. Without
 * it, the first launch after an upgrade would replay a whole chat history as
 * notices.
 */
export function ensureChatNotificationBaseline(
  database: Database.Database,
  userId: number,
): BaselineRow {
  return ensureBaseline(database, userId, "chat_notification_baselines");
}

// Each database connection can reuse the two large polling queries. All
// owner IDs and baseline cursors are bound again on every read. No rows,
// read receipts or permission decisions are cached between callers.
function pollQuery(sql: string) {
  const statements = new WeakMap<Database.Database, Database.Statement>();
  return (database: Database.Database) => {
    if (process.env.NEXT_PUBLIC_BREADBOARD_CHAT_POLL_STATEMENTS === "0") return database.prepare(sql);
    const saved = statements.get(database);
    if (saved) return saved.busy ? database.prepare(sql) : saved;
    const statement = database.prepare(sql);
    statements.set(database, statement);
    return statement;
  };
}

// The phone drains a queue, whereas the on-screen inbox shows the newest
// replies. Filter each channel's receipts and settings before applying the
// page size. Otherwise 24 newer messages (even already delivered ones) could
// permanently hide a completed task further down the list.
const PHONE_PENDING_SQL = `
      AND NOT (c.origin_label IS 'Primary' AND m.status = 'complete')
      AND COALESCE(json_extract(${MESSAGE_METADATA_SQL}, '$.externalMessagingChannel'), '') NOT IN ('telegram','whatsapp')
      AND unixepoch(m.updated_at, 'subsec') * 1000 >= @enabledAt
      AND (m.status = 'failed' OR json_extract(${MESSAGE_METADATA_SQL}, '$.externalAgentOutcome') = 'failed'
        OR (c.scheduled_chat_job_id IS NOT NULL AND m.client_message_id LIKE 'schedule-%')
        OR unixepoch(m.updated_at, 'subsec') * 1000 >= @chatCompletionsSince)
      AND NOT EXISTS (
        SELECT 1 FROM messaging_notification_deliveries sent
        WHERE sent.user_id = @userId AND sent.channel = @channel
          AND sent.notification_id = COALESCE(
            c.public_id || ':inline-selection:' || NULLIF(trim(${INLINE_REQUEST_ID}), ''),
            'message:' || m.id)
          AND (sent.state IN ('sent','skipped') OR (sent.state='retry' AND sent.attempts >= 3))
      )`;

const pendingMessages = (phone: boolean) => pollQuery(`
    ${pollCandidates(phone ? "phone" : "desktop")}
    SELECT m.id AS message_id, m.client_message_id, m.content, m.status, ${NOTIFICATION_FIELDS_SQL}, m.updated_at,
           c.public_id AS conversation_public_id,
           c.title AS conversation_title,
           c.origin_label,
           ${TASK_PROMPT_SQL} AS prompt,
           c.surface,
           c.legacy_chat_session_id,
           g.slug AS garden_slug,${FOLLOW_UP_SQL}
    ${POLL_MESSAGES_SQL}${RETRIED_FAILURE_SQL}
      ${UNDISMISSED_EQUIVALENT_SQL}
      ${phone ? PHONE_PENDING_SQL : ""}
    ORDER BY ${phone ? "m.updated_at ASC, m.id ASC" : "candidate.updated_at DESC, candidate.id DESC"}
    LIMIT @candidateLimit
  `);
const pendingQuery = pendingMessages(false);
const phonePendingQuery = pendingMessages(true);

/** Every notice the account has not yet dismissed, oldest first. */
export function listPendingChatNotifications(
  database: Database.Database,
  userId: number,
  phone?: { channel: string; enabledAt: number; chatCompletionsSince: number | null },
): ChatNotificationRecord[] {
  const baseline = ensureChatNotificationBaseline(database, userId);
  const rows = (phone ? phonePendingQuery : pendingQuery)(database).iterate({
    userId,
    ...phone,
    afterAt: baseline.updated_at,
    afterId: baseline.message_id,
    // Reconciliation normally creates at most two copies. Leave extra room so
    // duplicates never crowd real notifications out of the bounded inbox.
    candidateLimit: MAX_PENDING_CHAT_NOTIFICATIONS * 4,
  }) as IterableIterator<NotificationRow>;

  const seen = new Set<string>();
  const notifications: ChatNotificationRecord[] = [];
  let names: Map<string, string> | undefined;
  for (const row of rows) {
    const identity = notificationIdentity(row);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const record = notificationFromRow(row, names ??= botNotificationNames(database, userId));
    if (record) notifications.push(record);
    if (notifications.length === MAX_PENDING_CHAT_NOTIFICATIONS) break;
  }
  return phone ? notifications : notifications.reverse();
}

/** Dismiss specific notices. Ids that do not belong to the account are ignored. */
export function dismissChatNotifications(
  database: Database.Database,
  userId: number,
  messageIds: readonly number[],
): number {
  if (messageIds.length === 0) return 0;
  const selectRequested = database.prepare(`
    SELECT m.id AS message_id, m.conversation_id, ${INLINE_REQUEST_ID} AS inline_request_id
    ${NOTIFIABLE_MESSAGES_SQL}
      AND m.id = @messageId
  `);
  const selectConversationAnswers = database.prepare(`
    SELECT m.id AS message_id, ${INLINE_REQUEST_ID} AS inline_request_id
    FROM conversation_messages m
    WHERE m.conversation_id = ?
      AND m.role = 'assistant'
      AND m.status IN ('complete', 'failed')
  `);
  const insert = database.prepare(`
    INSERT OR IGNORE INTO chat_notification_dismissals (user_id, message_id)
    SELECT @userId, m.id
    ${NOTIFIABLE_MESSAGES_SQL}
      AND m.id = @messageId
  `);
  let dismissed = 0;
  const run = database.transaction(() => {
    for (const messageId of new Set(messageIds)) {
      const requested = selectRequested.get({ userId, messageId }) as
        | DismissalCandidateRow
        | undefined;
      if (!requested) continue;

      const requestId = requested.inline_request_id?.trim();
      const equivalentIds = requestId
        ? (selectConversationAnswers.all(requested.conversation_id) as Pick<DismissalCandidateRow, "message_id" | "inline_request_id">[])
            .filter((candidate) => candidate.inline_request_id?.trim() === requestId)
            .map((candidate) => candidate.message_id)
        : [requested.message_id];
      for (const equivalentId of equivalentIds) {
        dismissed += insert.run({ userId, messageId: equivalentId }).changes;
      }
    }
  });
  run();
  return dismissed;
}

/**
 * Mark every finished answer in one chat as seen. Opening a chat, or watching
 * an answer land in the chat already on screen, both come here: a notice is
 * only an invitation to look at something unseen, and this person has now
 * seen it.
 */
export function dismissChatNotificationsForTarget(
  database: Database.Database,
  userId: number,
  target: ChatNotificationTarget,
): number {
  const baseline = ensureChatNotificationBaseline(database, userId);
  const targetSql = target.surface === "garden_chat"
    ? `AND c.legacy_chat_session_id = @legacyChatId AND g.slug = @gardenSlug`
    : `AND c.public_id = @publicId`;
  const legacyChatId = Number(target.chatId);
  if (target.surface === "garden_chat" && !Number.isSafeInteger(legacyChatId)) {
    return 0;
  }
  return database.prepare(`
    INSERT OR IGNORE INTO chat_notification_dismissals (user_id, message_id)
    SELECT @userId, m.id
    ${NOTIFIABLE_MESSAGES_SQL}
      AND (m.updated_at > @afterAt OR (m.updated_at = @afterAt AND m.id > @afterId))
      ${targetSql}
  `).run({
    userId,
    afterAt: baseline.updated_at,
    afterId: baseline.message_id,
    publicId: target.chatId,
    legacyChatId,
    gardenSlug: target.gardenSlug ?? "",
  }).changes;
}

const unreadQuery = pollQuery(`
    ${pollCandidates("unread")}
    SELECT m.id AS message_id, m.client_message_id, ${NOTIFICATION_KEYS_SQL}, c.public_id, c.legacy_chat_session_id, g.slug AS garden_slug,
           CASE WHEN ${waitingForCompanion} THEN COALESCE(NOT (${withinCompanionWait}), 0) END AS companion_ready
    ${readableMessages(POLL_SOURCE, true)}
      ${UNDISMISSED_EQUIVALENT_SQL}
    ORDER BY m.status, m.id
  `);

/** Unread indicators are not capped by the number of corner notification cards. */
function unreadSnapshot(database: Database.Database, userId: number) {
  const notificationBaseline = ensureChatNotificationBaseline(database, userId);
  // Newly covered surfaces start from their own cursor. The query also
  // retains existing corner-inbox answers from the notification cursor.
  const baseline = ensureBaseline(database, userId, "chat_unread_baselines");
  const rows = unreadQuery(database).all({ userId, afterAt: baseline.updated_at, afterId: baseline.message_id,
    notificationAfterAt: notificationBaseline.updated_at, notificationAfterId: notificationBaseline.message_id }) as Array<
    Pick<NotificationRow, "message_id" | "client_message_id" | "inline_request_id" | "popup_id" | "document_entry_id"> & {
    public_id: string; legacy_chat_session_id: number | null; garden_slug: string | null;
    companion_ready: number | null;
  }>;
  let timed = false;
  const messages: UnreadChatRecord[] = [];
  for (const row of rows) {
    if (row.companion_ready !== null) {
      timed = true;
      if (!row.companion_ready) continue;
    }
    const inlineSelectionId = viewingSelectionId(row);
    messages.push({
      id: `msg_${row.message_id}`,
      messageKeys: messageKeys(row),
      ...(inlineSelectionId ? { inlineSelectionId } : {}),
      target: row.legacy_chat_session_id !== null && row.garden_slug
        ? { surface: "garden_chat", chatId: String(row.legacy_chat_session_id), gardenSlug: row.garden_slug, conversationId: row.public_id }
        : { surface: "dashboard_terminal", chatId: row.public_id },
    });
  }
  return { messages, timed };
}

export function listUnreadChatMessages(database: Database.Database, userId: number): UnreadChatRecord[] {
  return unreadSnapshot(database, userId).messages;
}

// Keep one digest per connection, never the replies. data_version observes
// writes by other connections. total_changes observes writes through this
// connection, including receipt and baseline changes. Sample before scanning
// so a racing commit always forces another validation on the next read.
const unreadRevision = pollQuery("SELECT total_changes() AS own, data_version AS external FROM pragma_data_version");
type Revision = { own: number; external: number };
const lastUnread = new WeakMap<Database.Database, Revision & { userId: number; etag: string }>();

export function readUnreadInbox(database: Database.Database, userId: number, known?: string) {
  const version = database.inTransaction ? undefined : unreadRevision(database).get() as Revision | undefined;
  const last = lastUnread.get(database);
  if (version && known && last?.userId === userId && known === last.etag &&
      last.own === version.own && last.external === version.external) {
    return { kind: "unread" as const, etag: last.etag, rows: null };
  }
  const { messages: rows, timed } = unreadSnapshot(database, userId);
  const digest = createHash("sha256").update(String(userId)).update("\n").update(JSON.stringify(rows)).digest("base64url");
  const etag = `"unread-${digest}"`;
  // A time-dependent row must be re-evaluated even when it is hidden.
  if (version && !timed) lastUnread.set(database, { ...version, userId, etag });
  else lastUnread.delete(database);
  return { kind: "unread" as const, etag, rows: known === etag ? null : rows };
}

/** Reading state also covers chat surfaces that deliberately do not send toasts. */
export function resolveViewedChatMessages(database: Database.Database, userId: number,
  target: ChatNotificationTarget, keys: readonly string[]): { ids: number[]; acknowledged: string[] } {
  if (target.surface === 'garden_learn' || !keys.length) return { ids: [], acknowledged: [] };
  const rows = database.prepare(`
    SELECT m.id AS message_id, m.client_message_id, ${DOCUMENT_ENTRY_ID} AS document_entry_id
    ${READABLE_MESSAGES_SQL}
      AND m.conversation_id IN (
        SELECT tc.id FROM conversations tc LEFT JOIN clusters tg ON tg.id = tc.default_garden_id
        WHERE (@publicId IS NOT NULL AND tc.public_id = @publicId)
          OR (@legacyId IS NOT NULL AND tc.legacy_chat_session_id = @legacyId AND tg.slug = @gardenSlug)
      )
      AND (m.id IN (SELECT value FROM json_each(@messageIds))
        OR m.client_message_id IN (SELECT value FROM json_each(@clientIds))
        OR ${DOCUMENT_ENTRY_ID}
          IN (SELECT value FROM json_each(@entryIds)))
  `).all({ userId, publicId: target.surface === 'dashboard_terminal' ? target.chatId : null,
    legacyId: target.surface === 'garden_chat' ? Number(target.chatId) : null, gardenSlug: target.gardenSlug ?? null,
    messageIds: JSON.stringify(keys.filter(key => /^message:\d+$/.test(key)).map(key => Number(key.slice(8)))),
    clientIds: JSON.stringify(keys.filter(key => key.startsWith('client:')).map(key => key.slice(7))),
    entryIds: JSON.stringify(keys.filter(key => key.startsWith('entry:')).map(key => key.slice(6))),
  }) as Pick<NotificationRow, 'message_id' | 'client_message_id' | 'document_entry_id'>[];
  return { ids: rows.map(row => row.message_id),
    acknowledged: [...new Set(rows.flatMap(messageKeys))].filter(key => keys.includes(key)) };
}

/** Reading state also covers chat surfaces that deliberately do not send toasts. */
export function markUnreadChatMessagesSeen(
  database: Database.Database, userId: number, messageIds: readonly number[], target?: ChatNotificationTarget | null,
): number {
  if (target?.surface === "garden_learn") target = null;
  // Two shapes so each is an index seek. One `id = ? OR target` statement
  // hid both keys inside an OR and ran the JSON readability checks over every
  // message the person has: seconds per id on a large database.
  const insertSelect = `
    INSERT OR IGNORE INTO chat_notification_dismissals (user_id, message_id)
    SELECT @userId, m.id ${READABLE_MESSAGES_SQL}`;
  const insertMessage = database.prepare(`${insertSelect} AND m.id = @messageId`);
  const insertTarget = database.prepare(`${insertSelect}
      AND m.conversation_id IN (
        SELECT tc.id FROM conversations tc
        LEFT JOIN clusters tg ON tg.id = tc.default_garden_id
        WHERE (@publicId IS NOT NULL AND tc.public_id = @publicId)
           OR (@legacyId IS NOT NULL AND tc.legacy_chat_session_id = @legacyId AND tg.slug = @gardenSlug)
      )
  `);
  const params = {
    userId,
    publicId: target?.surface === "dashboard_terminal" ? target.chatId : null,
    legacyId: target?.surface === "garden_chat" ? Number(target.chatId) : null,
    gardenSlug: target?.gardenSlug ?? null,
  };
  return database.transaction(() => {
    let changed = 0;
    if (target) changed += insertTarget.run(params).changes;
    for (const messageId of new Set(messageIds)) changed += insertMessage.run({ userId, messageId }).changes;
    return changed;
  })();
}
