import type Database from "better-sqlite3";
import { isRuntimeRunAbandoned } from "./run-liveness.ts";
import { readPendingClarification, type ClarificationPrompt } from "./clarification.ts";

export interface ChatRuntimeControl {
  sessionId: number;
  runId: string;
  pendingClarification: ClarificationPrompt | null;
}

/** Ask Here shares the chat id but owns its own activity, Stop and questions.
 * Exclude those runs before choosing the newest main turn, even on reload. */
export function readChatRuntimeControl(database: Database.Database, chatSessionId: number): ChatRuntimeControl | null {
  const run = database.prepare(`
    SELECT r.id, r.runtime_session_id, r.dispatch_json, r.started_at, r.heartbeat_at
    FROM hermes_runs r JOIN hermes_runtime_sessions s ON s.id = r.runtime_session_id
    WHERE s.chat_session_id = ? AND r.status = 'active'
      AND json_extract(CASE WHEN json_valid(s.runtime_metadata) THEN s.runtime_metadata END, '$.inlineTurnId') IS NULL
    ORDER BY r.started_at DESC LIMIT 1
  `).get(chatSessionId) as {
    id: string; runtime_session_id: number; dispatch_json: string;
    started_at: string; heartbeat_at: string | null;
  } | undefined;
  if (!run || isRuntimeRunAbandoned(run)) return null;
  let dispatch: Record<string, unknown> = {};
  try { dispatch = JSON.parse(run.dispatch_json) ?? {}; } catch { /* older run */ }
  let pendingClarification = readPendingClarification(dispatch.pendingClarification);
  if (dispatch.pendingClarification === undefined && database.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_question_notifications'",
  ).get()) {
    // Recover questions raised before structured control snapshots existed.
    // A read/dismissed notification is still a question awaiting an answer.
    const question = database.prepare(`SELECT request_id, question FROM chat_question_notifications
      WHERE runtime_session_id = ? AND run_id = ? AND resolved = 0 ORDER BY id DESC LIMIT 1
    `).get(run.runtime_session_id, run.id) as { request_id: string; question: string } | undefined;
    if (question) pendingClarification = { requestId: question.request_id, question: question.question, choices: [] };
  }
  return { sessionId: run.runtime_session_id, runId: run.id, pendingClarification };
}

export function saveRuntimeClarification(database: Database.Database, input: ClarificationPrompt & {
  runtimeSessionId: number; runId: string;
}): void {
  // Patch just this field: progress and other workers update dispatch metadata too.
  database.prepare(`UPDATE hermes_runs SET dispatch_json = json_set(
    CASE WHEN json_valid(dispatch_json) THEN dispatch_json ELSE '{}' END,
    '$.pendingClarification', json(?))
    WHERE id = ? AND runtime_session_id = ? AND status = 'active'
  `).run(JSON.stringify({ requestId: input.requestId, question: input.question, choices: input.choices, expiresAtMs: input.expiresAtMs }), input.runId, input.runtimeSessionId);
}

export function clearRuntimeClarification(database: Database.Database, runtimeSessionId: number, requestId: string): void {
  database.prepare(`UPDATE hermes_runs SET dispatch_json = json_set(dispatch_json, '$.pendingClarification', NULL)
    WHERE runtime_session_id = ? AND status = 'active' AND json_valid(dispatch_json)
      AND json_extract(dispatch_json, '$.pendingClarification.requestId') = ?
  `).run(runtimeSessionId, requestId);
}
