// Pending answers that nothing will ever finish.
//
// Sending a message reserves its answer as `pending` before the runtime run
// that will write it exists. If the dashboard dies in between (restart, or
// stopped under memory pressure) the reservation is left with no owner. On
// 2026-11-28 a "continue" sent seconds before a restart showed "Thinking" for
// 43 minutes, kept its queued steer waiting for a start that never came, and
// resending it only replayed the stuck reservation.
//
// The run row is the proof of ownership (see run-liveness.ts). A pending
// answer with no active run carrying its id is an orphan once it was last
// touched before this process started (its dispatcher died with the old
// process) or long enough ago that no live dispatcher can still own it.

import type Database from "better-sqlite3";
import db from "../db.ts";
import { failAssistantMessage } from "./store.ts";

/** Same bound as livePendingReplySql: past it a pending row is not live. */
export const ORPHANED_REPLY_AFTER_MS = 30 * 60 * 1_000;
/** Same hand-off window the transcript treats as "still starting". */
export const PRE_DISPATCH_RESUME_WINDOW_MS = 5 * 60 * 1_000;

export const UNSTARTED_REPLY_MESSAGE =
  "Breadboard restarted before this reply could start, so it was never sent to the agent. Regenerate to send it now.";

function processStartedAtMs(): number {
  return Date.now() - Math.round(process.uptime() * 1_000);
}

function sqliteUtcMs(value: string): number {
  return Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
}

interface Candidate {
  conversation_id: number;
  client_message_id: string;
  updated_at: string;
  metadata: string | null;
  run_status: string | null;
}

export interface OrphanedReplyReconcileOptions {
  conversationId?: number;
  now?: number;
  processStartedAt?: number;
}

/**
 * Settle every orphaned pending answer (or one conversation's). Returns how
 * many were settled. An answer that never reached the agent becomes the same
 * recoverable placeholder a first turn uses, so a viewer who comes back
 * within a few minutes sees it sent again automatically and anyone later gets
 * Regenerate in the normal action row. An answer whose run ended without
 * saving anything is failed with the interrupted-turn explanation.
 */
export function reconcileOrphanedPendingReplies(
  options: OrphanedReplyReconcileOptions = {},
  database: Database.Database = db,
): number {
  const now = options.now ?? Date.now();
  const startedAt = options.processStartedAt ?? processStartedAtMs();
  const rows = database.prepare(`
    SELECT m.conversation_id, m.client_message_id, m.updated_at, m.metadata,
      (SELECT r.status FROM hermes_runtime_sessions s
        CROSS JOIN hermes_runs r ON r.runtime_session_id = s.id
        WHERE s.conversation_id = m.conversation_id
          AND json_extract(CASE WHEN json_valid(r.dispatch_json) THEN r.dispatch_json END, '$.clientMessageId') = m.client_message_id
        ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1) AS run_status
    FROM conversation_messages m
    WHERE m.role = 'assistant' AND m.status = 'pending'
      ${options.conversationId == null ? "" : "AND m.conversation_id = ?"}
      AND COALESCE(json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata END, '$.externalAgentOutcome'), '') <> 'running'
      AND COALESCE(json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata END, '$.delegatedAgentRun'), 0) <> 1
      AND COALESCE(json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata END, '$.gardenPreDispatch'), 0) <> 1
  `).all(...(options.conversationId == null ? [] : [options.conversationId])) as Candidate[];

  let settled = 0;
  for (const row of rows) {
    if (row.run_status === "active") continue;
    const touchedAt = sqliteUtcMs(row.updated_at);
    if (!Number.isFinite(touchedAt)) continue;
    const ownerGone = touchedAt < startedAt - 1_000 || now - touchedAt >= ORPHANED_REPLY_AFTER_MS;
    if (!ownerGone) continue;
    let metadata: Record<string, unknown> = {};
    try {
      const parsed: unknown = row.metadata ? JSON.parse(row.metadata) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch { /* settle it anyway */ }
    try {
      if (row.run_status === null) {
        // Never reached the agent: nothing ran, so sending it again is safe.
        const startedMs = typeof metadata.responseStartedAt === "string"
          ? Date.parse(metadata.responseStartedAt) : touchedAt;
        const resumable = Number.isFinite(startedMs) && now - startedMs <= PRE_DISPATCH_RESUME_WINDOW_MS;
        if (resumable) {
          failAssistantMessage({
            conversationId: row.conversation_id,
            clientMessageId: row.client_message_id,
            status: "aborted",
            error: "turn_dispatch_pending",
            metadata: { preDispatchReserved: true, preDispatchRecovery: { agentMode: true } },
          }, database);
        } else {
          failAssistantMessage({
            conversationId: row.conversation_id,
            clientMessageId: row.client_message_id,
            status: "failed",
            error: UNSTARTED_REPLY_MESSAGE,
            metadata: { runtimeStatus: "failed", errorCode: "turn_dispatch_interrupted" },
          }, database);
        }
      } else {
        // Its run ended (another process reclaimed it) without saving.
        failAssistantMessage({
          conversationId: row.conversation_id,
          clientMessageId: row.client_message_id,
          status: "failed",
          error: "runtime_run_abandoned",
          metadata: { runtimeStatus: "failed", errorCode: "runtime_run_abandoned" },
        }, database);
      }
      settled += 1;
    } catch {
      // Finished by its owner between the read and this write.
    }
  }
  return settled;
}
