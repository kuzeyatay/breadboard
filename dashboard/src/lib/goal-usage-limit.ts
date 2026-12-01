// A goal stopped by a spent provider allowance resumes by itself.
//
// The stop is recorded twice on purpose. The goal's own state carries the
// status and the notice the card shows; the run carries a small indexed marker
// so the recovery sweep finds waiting goals without opening every goal file.
// The sweep runs every minute and at launch, which is what makes a goal whose
// reset passed while Breadboard was closed start again as soon as it opens.

import db from "./db.ts";
import { getConversationById } from "./conversations/store.ts";
import { deferUsageLimitedGoal, readGoalModeState, setGoalModeStatus } from "./goal-mode.ts";
import { scheduleGoalContinuation } from "./goal-continuation.ts";
import { getRuntimeRun, parseRuntimeRunDispatch } from "./hermes/run-store.ts";
import { recordAuditEvent } from "./hermes/runtime-store.ts";
import type { UsageLimitMeter } from "./hermes/usage-limit-meter.ts";
import { unknownResetWaitMs, usageLimitNotice, usageLimitResumeAt, type UsageLimitWait } from "./hermes/usage-limit-wait.ts";

type GoalWait = NonNullable<ReturnType<typeof parseRuntimeRunDispatch>["goalUsageLimitWait"]>;

function saveWait(runId: string, wait: GoalWait): void {
  db.prepare("UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json, '$.goalUsageLimitWait', json(?)) WHERE id=?")
    .run(JSON.stringify(wait), runId);
}

/** Called by the pump when a goal turn ends on a usage limit. */
export function recordGoalUsageLimitWait(runId: string, goalId: string, wait: UsageLimitWait): void {
  saveWait(runId, { pending: true, goalId, providerId: wait.providerId, providerLabel: wait.providerLabel,
    resumeAt: wait.resumeAt, waits: wait.waits });
}

type Continue = (conversationId: number, sourceRunId?: string) => void;

// db.ts creates this index at startup. A dashboard that was already running
// when this code arrived has not, and without it the query below reads every
// run's dispatch_json once a minute; creating it here is a no-op afterwards.
let indexEnsured = false;
function ensureWaitIndex(): void {
  if (indexEnsured) return;
  db.exec(`CREATE INDEX IF NOT EXISTS idx_hermes_runs_goal_usage_limit_wait ON hermes_runs(id)
    WHERE json_extract(CASE WHEN json_valid(dispatch_json) THEN dispatch_json END, '$.goalUsageLimitWait.pending') = 1`);
  indexEnsured = true;
}

/** Resume every goal whose provider allowance has returned. */
export async function resumeUsageLimitedGoals(options: { meter?: UsageLimitMeter; now?: number; continueGoal?: Continue } = {}): Promise<number> {
  const now = options.now ?? Date.now();
  ensureWaitIndex();
  const rows = db.prepare(`SELECT r.id, s.conversation_id FROM hermes_runs r
    JOIN hermes_runtime_sessions s ON s.id=r.runtime_session_id
    WHERE json_extract(CASE WHEN json_valid(r.dispatch_json) THEN r.dispatch_json END, '$.goalUsageLimitWait.pending') = 1
      AND s.conversation_id IS NOT NULL`).all() as Array<{ id: string; conversation_id: number }>;
  let resumed = 0;
  for (const row of rows) {
    const run = getRuntimeRun(row.id);
    const wait = run && parseRuntimeRunDispatch(run).goalUsageLimitWait;
    if (!run || !wait?.pending) continue;
    const conversation = getConversationById(row.conversation_id);
    const goal = conversation && !conversation.archived_at ? readGoalModeState(conversation.public_id) : null;
    // Resumed, paused, cleared or replaced by the person: the wait is over.
    if (!conversation || !goal || goal.goal_id !== wait.goalId || goal.status !== "usage_limited") {
      saveWait(row.id, { ...wait, pending: false });
      continue;
    }
    if (run.status === "active" || now < wait.resumeAt) continue;
    const read = options.meter ?? (await import("./hermes/usage-limit-meter.ts")).readUsageLimitMeter;
    const reading = await read(wait.providerId, now);
    if (reading.spent === true) {
      const resumeAt = reading.resetAt !== null ? usageLimitResumeAt(reading.resetAt, now) : now + unknownResetWaitMs(wait.waits);
      saveWait(row.id, { ...wait, resumeAt });
      deferUsageLimitedGoal({ conversationPublicId: conversation.public_id, goalId: goal.goal_id, resumeAt,
        reason: usageLimitNotice({ providerLabel: wait.providerLabel, resumeAt: reading.resetAt ?? resumeAt, resetKnown: reading.resetAt !== null, now }) });
      continue;
    }
    saveWait(row.id, { ...wait, pending: false });
    const active = setGoalModeStatus({ conversationPublicId: conversation.public_id, status: "active" });
    recordAuditEvent({ eventType: "goal_mode.usage_limit_resumed", userId: conversation.user_id,
      payload: { conversationId: conversation.id, runId: row.id, provider: wait.providerId, status: active?.status } });
    if (active?.status !== "active") continue;
    // The latest goal run continues, which is this one unless the person chatted meanwhile.
    (options.continueGoal ?? scheduleGoalContinuation)(conversation.id);
    resumed += 1;
  }
  return resumed;
}
