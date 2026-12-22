import type Database from 'better-sqlite3';
import { sameChatNotificationTarget, type ChatNotificationRecord, type ChatNotificationTarget } from '../chat-notification-inbox.ts';
import { notificationTimestamp } from '../notification-center.ts';
import { notificationHistoryItem, type NotificationHistoryItem } from '../notification-history.ts';
import { chatNotificationMessageId, listRecentChatNotifications } from './store.ts';
import { botNotificationNames, DESKTOP_REQUEST_SQL, PHONE_COPY_SQL } from './origin.ts';
import { listPendingQuestionNotifications, questionNotificationId } from './questions.ts';
import { approvalNotificationId, listPendingApprovalNotifications } from './approvals.ts';

export function ensureNotificationHistorySchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS notification_center_history (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id TEXT NOT NULL, payload TEXT, updated_at TEXT NOT NULL,
    read_at TEXT, cleared_at TEXT, PRIMARY KEY(user_id, id)
  );
  CREATE INDEX IF NOT EXISTS idx_notification_center_history ON notification_center_history(user_id, updated_at DESC);
  CREATE TABLE IF NOT EXISTS notification_center_initialized (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE
  );`);
}

export function saveNotificationHistory(db: Database.Database, userId: number, items: readonly NotificationHistoryItem[]): void {
  if (!items.length) return;
  ensureNotificationHistorySchema(db);
  const save = db.prepare(`INSERT INTO notification_center_history(user_id,id,payload,updated_at,read_at)
    VALUES (@userId,@id,@payload,@updatedAt,@readAt)
    ON CONFLICT(user_id,id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at
    WHERE excluded.updated_at >= notification_center_history.updated_at AND notification_center_history.cleared_at IS NULL
      AND (notification_center_history.payload IS NULL OR
        json_remove(notification_center_history.payload,'$.updatedAt','$.read') <> json_remove(excluded.payload,'$.updatedAt','$.read'))`);
  // Every window polls this. When the upsert would leave every row alone (the
  // same condition, read-only), skip the write lock entirely: waiting on it
  // behind a worker's write froze the server ~0.7 s per poll. Otherwise write
  // them all in order, so duplicate ids in one batch behave exactly as before.
  const unchanged = db.prepare(`SELECT 1 FROM notification_center_history
    WHERE user_id=@userId AND id=@id AND NOT (
      @updatedAt >= updated_at AND cleared_at IS NULL
      AND (payload IS NULL OR json_remove(payload,'$.updatedAt','$.read') <> json_remove(@payload,'$.updatedAt','$.read')))`);
  const rows = items.map(item => {
    const updatedAt = new Date(notificationTimestamp(item.updatedAt) || Date.now()).toISOString();
    const payload = JSON.stringify({ ...item, approval: undefined, response: item.response?.slice(0, 16_000), updatedAt });
    return { userId, id: item.id, payload, updatedAt, readAt: item.read ? updatedAt : null };
  });
  if (rows.every(row => unchanged.get(row))) return;
  db.transaction(() => {
    for (const row of rows) save.run(row);
  })();
}

/** One bounded migration restores recent read answers without replaying them as banners. */
export function initializeNotificationHistory(db: Database.Database, userId: number, pending: readonly ChatNotificationRecord[]): void {
  ensureNotificationHistorySchema(db);
  if (db.prepare('SELECT 1 FROM notification_center_initialized WHERE user_id=?').get(userId)) return;
  db.transaction(() => {
    const unread = new Set(pending.map(record => record.id));
    saveNotificationHistory(db, userId, listRecentChatNotifications(db, userId)
      .map(record => notificationHistoryItem(record, !unread.has(record.id))));
    db.prepare('INSERT OR IGNORE INTO notification_center_initialized(user_id) VALUES (?)').run(userId);
  })();
}

// Earlier versions could save a prompt before checking which device started
// the run. Only hide it when the original run confirms the remote origin.
function remoteRequests(db: Database.Database, userId: number, saved: NotificationHistoryItem[], kind: 'approval' | 'question') {
  const parseId = kind === 'approval' ? approvalNotificationId : questionNotificationId;
  const ids = saved.map(item => parseId(item.notificationId ?? '')).filter(id => id !== null);
  if (!ids.length) return new Set<string>();
  const rows = db.prepare(`SELECT n.id FROM chat_${kind}_notifications n
    JOIN hermes_runs r ON r.id=n.run_id AND r.runtime_session_id=n.runtime_session_id
    JOIN hermes_runtime_sessions s ON s.id=n.runtime_session_id
    JOIN conversations c ON c.id=s.conversation_id AND c.user_id=s.user_id
    WHERE c.user_id=? AND n.id IN (SELECT value FROM json_each(?))
      AND NOT (1 ${DESKTOP_REQUEST_SQL})`).pluck().all(userId, JSON.stringify(ids));
  return new Set(rows.map(id => `${kind}_${id}`));
}

export function listNotificationHistory(db: Database.Database, userId: number): NotificationHistoryItem[] {
  ensureNotificationHistorySchema(db);
  const rows = db.prepare(`SELECT payload,read_at FROM notification_center_history
    WHERE user_id=? AND cleared_at IS NULL AND payload IS NOT NULL ORDER BY updated_at DESC LIMIT 200`).all(userId) as {payload:string;read_at:string|null}[];
  const saved = rows.map(row => ({ ...JSON.parse(row.payload) as NotificationHistoryItem, read: row.read_at !== null }));
  // The center also runs in windows that only have local toast history,
  // before the chat schema is installed.
  if (!saved.some(item => item.notificationId) ||
      db.prepare("SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('conversations','conversation_messages')").pluck().get() !== 2) return saved;
  // Old snapshots contain the prompt and duplicate phone summaries. Resolve
  // bot identity on read so renaming a bot also updates its saved headings.
  const names = botNotificationNames(db, userId);
  const ids = saved.flatMap(item => {
    const id = chatNotificationMessageId(item.notificationId ?? '');
    return id === null ? [] : [id];
  });
  const copies = new Set(ids.length ? db.prepare(`SELECT m.id FROM conversation_messages m
    JOIN conversations c ON c.id=m.conversation_id WHERE c.user_id=?
      AND m.id IN (SELECT value FROM json_each(?)) AND ${PHONE_COPY_SQL}`).pluck().all(userId, JSON.stringify(ids)) : []);
  const remoteQuestions = remoteRequests(db, userId, saved, 'question');
  const remoteApprovals = remoteRequests(db, userId, saved, 'approval');
  const items = saved.filter(item => !item.notificationId || (!copies.has(chatNotificationMessageId(item.notificationId))
    && !remoteQuestions.has(item.notificationId) && !remoteApprovals.has(item.notificationId)));
  for (const item of items) {
    if (!item.notificationId || !item.target) continue;
    const name = names.get(item.target.conversationId ?? item.target.chatId);
    if (name) item.message = name;
  }
  // Reading a banner does not answer a request. Only live requests can
  // supply the current controls, including the exact command under review.
  if (items.some(item => item.question)) {
    const pending = new Map(listPendingQuestionNotifications(db, userId, true)
      .map(record => [record.id, record.clarification]));
    for (const item of items) if (item.question) item.clarification = pending.get(item.notificationId ?? '');
  }
  if (items.some(item => approvalNotificationId(item.notificationId ?? '') !== null)) {
    const pending = new Map(listPendingApprovalNotifications(db, userId, true)
      .map(record => [record.id, record.approval]));
    for (const item of items) {
      if (approvalNotificationId(item.notificationId ?? '') === null) continue;
      item.approval = pending.get(item.notificationId!);
      if (item.approval) item.response = item.approval.description;
    }
  }
  return items;
}

export function markNotificationHistoryRead(db: Database.Database, userId: number, ids: readonly string[], target?: ChatNotificationTarget | null): void {
  ensureNotificationHistorySchema(db);
  const allIds = new Set(ids);
  if (target) for (const item of listNotificationHistory(db,userId)) {
    if (item.target && (target.surface === 'garden_learn'
      ? item.target.surface === 'garden_learn' && item.target.gardenSlug === target.gardenSlug && (target.chatId === '*' || target.chatId === item.target.chatId)
      : sameChatNotificationTarget(target,item.target))) allIds.add(item.id);
  }
  const mark=db.prepare("UPDATE notification_center_history SET read_at=COALESCE(read_at,datetime('now')) WHERE user_id=? AND id=?");
  db.transaction(()=>{for(const id of allIds) mark.run(userId,id);})();
}

export function clearNotificationHistory(db: Database.Database, userId: number, ids: readonly string[]): void {
  ensureNotificationHistorySchema(db);
  // A tombstone also covers a delivery POST that was still in flight when cleared.
  const clear=db.prepare(`INSERT INTO notification_center_history(user_id,id,updated_at,cleared_at)
    VALUES (?,?,'',datetime('now')) ON CONFLICT(user_id,id) DO UPDATE SET cleared_at=excluded.cleared_at`);
  db.transaction(()=>{for(const id of ids) clear.run(userId,id);})();
}
