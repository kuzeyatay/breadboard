import type Database from "better-sqlite3";
import { databaseDir } from "./runtime-paths.ts";
import { externalRuntimePath as path } from "./external-runtime-path.ts";
import { openRuntimeSqliteDatabase } from "./runtime-sqlite-database.ts";
import { listSyncableCalendars, hasPendingRemoteWork } from "./calendar/caldav-poll.ts";
import { configuredInterval, isDue } from "./calendar/caldav-scheduler.ts";
import { agentLaunchContinuationIds } from "./conversations/continuation-marker.ts";

type Operation = "scheduled-chats" | "review-scheduler" | "caldav-sync" | "calendar-reminders";

// The regular sweep considers a conversation for two days after a delegated
// turn. A marker in the same transcript is a durable claim. Even a claimed
// conversation still needs reconciliation if *any* external run is active.
// Only prove the simple, fully readable case here. Larger, archived or
// ambiguous histories go through the ordinary reader and its 500-row tail.
function needsDelegationSweep(db: Database.Database): boolean {
  const conversations = db.prepare(`
    SELECT DISTINCT m.conversation_id AS id FROM conversation_messages m
    WHERE m.role = 'assistant' AND m.updated_at >= datetime('now', '-2 days')
      AND (json_extract(m.metadata, '$.delegatedAgentRun') = 1 OR EXISTS (
        SELECT 1 FROM storage_message_payloads p WHERE p.message_id = m.id AND p.field = 'metadata'
      ))
    LIMIT 17
  `).all() as Array<{ id: number }>;
  if (!conversations.length) return false;
  if (conversations.length > 16) return true;
  const messages = db.prepare(`
    SELECT m.client_message_id AS clientId, m.role,
      CASE WHEN m.role = 'user' AND instr(m.content, 'agent-launch-result:') > 0 THEN m.content END AS marker,
      CASE WHEN m.role = 'assistant' THEN json_extract(m.metadata, '$.delegatedAgentRun') END AS delegated,
      CASE WHEN m.role = 'assistant' THEN json_extract(m.metadata, '$.externalAgentOutcome') END AS outcome,
      EXISTS (SELECT 1 FROM storage_message_payloads p WHERE p.message_id = m.id
              AND p.field = CASE WHEN m.role = 'assistant' THEN 'metadata' ELSE 'content' END) AS packed
    FROM conversation_messages m WHERE m.conversation_id = ?
    ORDER BY m.order_index DESC LIMIT 501
  `);
  for (const { id } of conversations) {
    if (!Number.isSafeInteger(id)) return true;
    const claims = new Set<string>();
    const workers: string[] = [];
    let count = 0;
    for (const row of messages.iterate(id) as Iterable<{
      clientId: string; role: string; marker: string | null; delegated: number; outcome: string | null; packed: number;
    }>) {
      if (++count > 500 || row.packed || row.outcome === "running") return true;
      if (row.role === "assistant" && row.delegated === 1) workers.push(row.clientId);
      if (row.marker) for (const claim of agentLaunchContinuationIds(row.marker)) claims.add(claim);
    }
    if (!workers.length || workers.some(worker => !claims.has(worker))) return true;
  }
  return false;
}

// Return a receipt only for a provably idle tick. Any possible work goes
// through the usual store, including its migrations, claims and leases.
export function idleBackgroundResult(db: Database.Database, operation: Operation, now: Date) {
  switch (operation) {
    case "scheduled-chats": {
      const iso = now.toISOString();
      if (db.prepare(`
        SELECT 1 FROM scheduled_chat_jobs WHERE enabled = 1 AND next_run_at <= ?
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?) LIMIT 1
      `).get(iso, iso) || needsDelegationSweep(db)) return null;
      return { operation, dispatched: 0, handedBack: 0 };
    }
    case "review-scheduler": {
      // runDueReviews counts every eligible account even if its next
      // question is days away. Only check for existence here. The normal
      // worker still chooses the card, target and daily allowance.
      const { considered, due } = db.prepare(`
        SELECT count(*) AS considered, max(typeof(s.send_hour) <> 'integer' OR EXISTS (
          SELECT 1 FROM review_cards c
           WHERE c.user_id = s.user_id AND c.suspended = 0 AND c.due <= @iso
             AND EXISTS (SELECT 1 FROM review_gardens g WHERE g.user_id = c.user_id
               AND g.garden_slug = c.garden_slug AND g.enabled = 1)
        )) AS due
        FROM review_user_settings s WHERE s.channel <> 'off'
          AND (typeof(s.send_hour) <> 'integer' OR s.send_hour <= @hour)
          AND EXISTS (SELECT 1 FROM review_gardens g WHERE g.user_id = s.user_id AND g.enabled = 1)
      `).get({ hour: now.getHours(), iso: now.toISOString() }) as { considered: number; due: number | null };
      return due ? null : { operation, considered, sent: 0 };
    }
    case "caldav-sync": {
      const interval = configuredInterval();
      if (listSyncableCalendars(db).some(calendar => isDue(calendar, {
        now: now.getTime(), interval,
        pending: hasPendingRemoteWork(db, calendar.userId, calendar.calendarId),
      }))) return null;
      return { operation, considered: 0, synced: 0, failed: 0, leased: 0 };
    }
    case "calendar-reminders":
      if (db.prepare(`
        SELECT 1 FROM whatsapp_settings WHERE owner_user_id IS NOT NULL AND linked_number IS NOT NULL
        UNION ALL
        SELECT 1 FROM telegram_settings WHERE owner_user_id IS NOT NULL AND bot_id IS NOT NULL
        LIMIT 1
      `).get()) return null;
      return { operation, recipients: 0, delivered: 0, failed: 0, errors: [] };
    default:
      return null;
  }
}

export function readIdleBackgroundResult(operation: Operation) {
  try {
    const authorityRoot = databaseDir();
    const db = openRuntimeSqliteDatabase({
      authorityRoot, candidate: path.join(authorityRoot, "brain.db"), filename: "brain.db", readOnly: true,
    });
    try {
      return db.transaction(() => idleBackgroundResult(db, operation, new Date())).deferred();
    } finally { db.close(); }
  } catch {
    // First launch, an older schema, a busy writer or an unreadable database:
    // let the normal worker migrate, retry or report the authoritative error.
    return null;
  }
}
