import db from "../db.ts";
import { hydratePdfViewCaptureAttachments } from "../conversations/pdf-view-captures.ts";
import { systemPromptText } from "../system-prompts/service.ts";
import { randomUUID } from "node:crypto";
import { getConversationById, failAssistantMessage } from "../conversations/store.ts";
import { normalizeChatMessageAttachments, reusableChatAttachments } from "../chat-attachments.ts";
import { getRuntimeRun, parseRuntimeRunDispatch } from "./run-store.ts";
import { recordAuditEvent } from "./runtime-store.ts";
import { readGoalModeState } from "../goal-mode.ts";
import { taskRecoveryCheckpoint, taskFailureCanRecover, taskNeedsCompletionAudit, incompleteTaskCheckpoint, readOnlyTaskTool,
  type CompletionVerdict, type RecoveryFailure, type RecoveryToolResult, type TaskRecoveryCheckpoint } from "./task-recovery-policy.ts";
import { auditTurnCompletion, type CompletionAuditCall } from "./completion-audit.ts";
import type { StartConversationTurnInput, StartConversationTurnResult } from "../conversations/turn-service.ts";
import { sourceRepairOutcome, cancelConversationSourceRepairs } from "../source-repair/checkpoint.ts";
import { livePendingReplySql } from "../conversations/live-pending.ts";
import { interruptedTurnNote } from "./interrupted-turn.ts";
import { isUsageLimitFailure, planUsageLimitWait, unknownResetWaitMs, usageLimitNotice,
  USAGE_LIMIT_CONTINUATION_NOTE, usageLimitResumeAt, type UsageLimitWait } from "./usage-limit-wait.ts";
import type { UsageLimitMeter } from "./usage-limit-meter.ts";

export interface TaskRecoveryState {
  request: string;
  rootClientMessageId: string;
  turn: number;
  previousRunIds?: string[];
  context?: StartConversationTurnInput["surfaceContext"];
  superAgent?: boolean;
  personalize?: boolean;
  adhdMode?: boolean;
  yoloMode?: boolean;
  checkpoint?: TaskRecoveryCheckpoint;
  pending?: boolean;
  stopped?: string;
  outcomeRecorded?: boolean;
  sourceRepairId?: string;
  sourceRepairReplay?: boolean;
  claim?: { id: string; expiresAt: number };
  /** One "is the requested result actually done?" check after a finished answer to a working turn. */
  completionAudit?: { state: "pending" | "done"; tools: RecoveryToolResult[]; verdict?: CompletionVerdict };
  /** The Codex-style Stop hook checked this turn from inside it. */
  stopHookChecked?: boolean;
  /** Tool count when the Stop hook last blocked; no new tools = no new block. */
  stopHookBlockedAt?: number;
}

function saveState(runId: string, state: TaskRecoveryState): void {
  // Patch only our field: another worker can be publishing/acknowledging this run.
  db.prepare("UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json, '$.taskRecovery', json(?)) WHERE id=?")
    .run(JSON.stringify(state), runId);
}

/** Record that the in-turn Stop hook judged this run, so no post-turn audit repeats it. */
export function markStopHookChecked(runId: string, blockedAtToolCount?: number): void {
  db.prepare("UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json, '$.taskRecovery.stopHookChecked', json('true')) WHERE id=? AND json_type(dispatch_json, '$.taskRecovery')='object'").run(runId);
  if (blockedAtToolCount !== undefined) {
    db.prepare("UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json, '$.taskRecovery.stopHookBlockedAt', ?) WHERE id=? AND json_type(dispatch_json, '$.taskRecovery')='object'").run(blockedAtToolCount, runId);
  }
}

export function recordTaskRecoveryOutcome(input: {
  runId: string; status: string; failure?: RecoveryFailure;
  tools: readonly RecoveryToolResult[]; artifacts?: unknown[]; now?: number;
  /** Already decided by the pump, which could also read the provider's meter. */
  usageLimitWait?: UsageLimitWait;
}): TaskRecoveryState | null {
  const run = getRuntimeRun(input.runId);
  if (!run) return null;
  const dispatch = parseRuntimeRunDispatch(run);
  const state = dispatch.taskRecovery;
  if (!state || dispatch.goalMode?.enabled || state.stopped === "cancelled" || state.outcomeRecorded) return null;
  const completedAnswer = !input.failure &&
    (input.status === "idle" || input.status === "completed") && Boolean(db.prepare(`
      SELECT 1 FROM conversation_messages m
      JOIN hermes_runtime_sessions s ON s.conversation_id=m.conversation_id
      WHERE s.id=? AND m.client_message_id=? AND m.role='assistant'
        AND m.status='complete' AND length(trim(m.content))>0
    `).get(run.runtime_session_id, dispatch.clientMessageId ?? ''));
  const completedVoiceAnswer = dispatch.voice === true && completedAnswer;
  const completedTextAnswer = dispatch.voice !== true && completedAnswer;
  // Every path that fails a turn lands here, so a spent allowance is waited
  // out wherever it was noticed, not only where the pump saw it.
  const usageLimitWait = input.usageLimitWait ?? (input.failure && isUsageLimitFailure(input.failure)
    ? planUsageLimitWait({ modelId: dispatch.modelIdentity?.modelID ?? dispatch.model?.modelID,
        failureText: input.failure.message, previousWaits: state.checkpoint?.usageLimit?.waits, now: input.now })
    : undefined);
  const decision = taskRecoveryCheckpoint({ ...input, usageLimitWait, completedVoiceAnswer, completedTextAnswer, turn: state.turn, previous: state.checkpoint });
  // The in-turn Stop hook (api/hermes/tools/completion-check) already judged this
  // turn; checking again afterwards would start a second, separate reply.
  const audit = !decision.checkpoint && !decision.stopped && !state.stopHookChecked &&
    taskNeedsCompletionAudit({ status: input.status, failure: input.failure, completedTextAnswer, tools: input.tools });
  const next = sourceRepairOutcome(run.id, { ...state, checkpoint: decision.checkpoint ?? state.checkpoint,
    pending: Boolean(decision.checkpoint), stopped: decision.stopped, outcomeRecorded: true,
    completionAudit: audit ? { state: "pending", tools: input.tools.slice(-40).map(tool => ({
      toolName: tool.toolName, success: tool.success,
      summary: typeof tool.summary === "string" ? tool.summary.slice(0, 200) : undefined })) } : undefined },
    !decision.checkpoint && !decision.stopped && (input.status === "idle" || input.status === "completed"));
  saveState(run.id, next);
  recordAuditEvent({ eventType: decision.checkpoint ? "task.recovery_queued" : "task.recovery_finished",
    runtimeSessionId: run.runtime_session_id,
    payload: { runId: run.id, turn: state.turn, reason: decision.stopped ?? decision.checkpoint?.code ?? "completed" } });
  return next;
}

/** Stop also cancels work queued between turns, before any new runtime exists. */
export function cancelTaskRecovery(conversationId: number): void {
  db.prepare(`UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json,
    '$.taskRecovery.pending', json('false'), '$.taskRecovery.stopped', 'cancelled')
    WHERE runtime_session_id IN (SELECT id FROM hermes_runtime_sessions WHERE conversation_id=?)
      AND json_type(dispatch_json, '$.taskRecovery')='object'`).run(conversationId);
  try { cancelConversationSourceRepairs(conversationId); } catch { /* persisted task Stop still wins */ }
}

export function taskRecoveryCurrent(conversationId: number, sourceRunId: string, ownClientMessageId = ""): boolean {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='swarm_runs'").get() &&
    db.prepare("SELECT 1 FROM swarm_runs WHERE conversation_id=? AND status NOT IN ('completed','cancelled','failed')").get(conversationId)) return false;
  const conversation = getConversationById(conversationId);
  const run = getRuntimeRun(sourceRunId);
  if (!conversation || conversation.archived_at || !run || run.status === "active" || run.status === "cancelled") return false;
  const owner = db.prepare("SELECT conversation_id FROM hermes_runtime_sessions WHERE id=?")
    .get(run.runtime_session_id) as { conversation_id: number } | undefined;
  if (owner?.conversation_id !== conversationId) return false;
  const dispatch = parseRuntimeRunDispatch(run);
  if (!dispatch.taskRecovery?.pending || dispatch.taskRecovery.stopped || dispatch.goalMode?.enabled) return false;
  if (dispatch.taskRecovery.checkpoint && !dispatch.taskRecovery.checkpoint.usageLimit &&
      !taskFailureCanRecover(dispatch.taskRecovery.checkpoint)) return false;
  const goal = readGoalModeState(conversation.public_id);
  if (goal && goal.status !== "complete") return false;
  const latest = db.prepare(`SELECT r.id FROM hermes_runs r JOIN hermes_runtime_sessions s ON s.id=r.runtime_session_id
    WHERE s.conversation_id=? AND json_extract(r.dispatch_json, '$.clientMessageId') IS NOT NULL
    AND (r.status='active' OR json_extract(r.dispatch_json, '$.clientMessageId') NOT LIKE 'chat-message:%')
    ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`).get(conversationId) as { id: string } | undefined;
  if (latest?.id !== sourceRunId) return false;
  const source = db.prepare(`SELECT order_index FROM conversation_messages
    WHERE conversation_id=? AND client_message_id=? AND role='user'`).get(conversationId, dispatch.clientMessageId ?? "") as { order_index: number } | undefined;
  if (!source) return false;
  // A newer human message supersedes recovery even if its own dispatch failed.
  if (db.prepare(`SELECT 1 FROM conversation_messages WHERE conversation_id=? AND role='user'
    AND order_index>? AND client_message_id<>? AND COALESCE(json_extract(metadata, '$.internalAgentContinuation'),0)<>1
    AND json_type(metadata, '$.chatCoordination') IS NULL LIMIT 1`)
    .get(conversationId, source.order_index, ownClientMessageId)) return false;
  if (db.prepare(`SELECT 1 FROM conversation_messages pending WHERE pending.conversation_id=? AND pending.client_message_id<>?
    AND ((${livePendingReplySql("pending")}) OR json_extract(CASE WHEN json_valid(pending.metadata) THEN pending.metadata END, '$.externalAgentOutcome')='running') LIMIT 1`)
    .get(conversationId, ownClientMessageId)) return false;
  return !db.prepare(`SELECT 1 FROM hermes_steer_requests q JOIN hermes_runtime_sessions s ON s.id=q.runtime_session_id
    WHERE s.conversation_id=? AND q.status='pending' LIMIT 1`).get(conversationId);
}

export function taskRecoveryForContinuation(sourceRunId: string): TaskRecoveryState {
  const run = getRuntimeRun(sourceRunId);
  const previous = run && parseRuntimeRunDispatch(run).taskRecovery;
  if (!previous?.pending || !previous.checkpoint) throw new Error("Task recovery is no longer pending.");
  // Waiting out an outage or a spent allowance is not an attempt at the task.
  const waited = previous.checkpoint.providerWaitStartedAt !== undefined || previous.checkpoint.usageLimit !== undefined;
  return { ...previous, turn: previous.turn + (waited ? 0 : 1), pending: false, stopped: undefined,
    outcomeRecorded: false, claim: undefined, previousRunIds: [...(previous.previousRunIds ?? []), sourceRunId] };
}

// The earlier answer stays on screen when it was delivered, so the retry must
// read as a follow-up to it: what was fixed or finished, not the whole answer
// again (a full rewrite under the original reads as a second, competing reply).
function deliveredAnswerNote(conversationId: number, clientMessageId: string | undefined): string {
  if (!clientMessageId) return "";
  const delivered = db.prepare(`SELECT 1 FROM conversation_messages WHERE conversation_id=? AND client_message_id=?
    AND role='assistant' AND status='complete' AND length(trim(content))>0 LIMIT 1`).get(conversationId, clientMessageId);
  return delivered
    ? "Your previous answer to this request was delivered and stays visible to the person. Do not repeat it. Finish only the step that failed, then reply briefly with what is now done or what still could not be done."
    : "";
}

export function prepareTaskRecovery(conversationId: number, sourceRunId: string): StartConversationTurnInput | null {
  const clientMessageId = `recovery:${sourceRunId}`;
  if (!taskRecoveryCurrent(conversationId, sourceRunId, clientMessageId)) return null;
  const conversation = getConversationById(conversationId)!;
  const run = getRuntimeRun(sourceRunId)!;
  const dispatch = parseRuntimeRunDispatch(run);
  const state = dispatch.taskRecovery!;
  const original = db.prepare(`SELECT metadata FROM conversation_message_reads
    WHERE conversation_id=? AND client_message_id=? AND role='user'`)
    .get(conversationId, state.rootClientMessageId) as { metadata: string | null } | undefined;
  const metadata = original?.metadata ? JSON.parse(original.metadata) : {};
  return {
    conversation, clientMessageId, text: state.request, surface: conversation.surface,
    surfaceContext: { ...state.context, authorizedContext: [state.context?.authorizedContext,
      ...(state.checkpoint?.usageLimit
        // Nothing went wrong with the task itself, so there is nothing to diagnose.
        ? [USAGE_LIMIT_CONTINUATION_NOTE]
        : [systemPromptText("task-recovery-instructions", conversation.user_id), JSON.stringify({ error: state.checkpoint, previousRunId: sourceRunId })]),
      deliveredAnswerNote(conversationId, dispatch.clientMessageId), interruptedTurnNote(run, dispatch.clientMessageId, conversationId)].filter(Boolean).join("\n\n") },
    attachments: reusableChatAttachments(normalizeChatMessageAttachments(hydratePdfViewCaptureAttachments(db, metadata.attachments))),
    model: dispatch.modelIdentity?.modelID ?? dispatch.model?.modelID,
    reasoningEffort: dispatch.variant, superAgent: state.superAgent, personalize: state.personalize,
    adhdMode: state.adhdMode, yoloMode: state.yoloMode ?? dispatch.teamApproval,
    internalAgentContinuation: true, taskContinuation: { sourceRunId },
    retry: true,
  };
}

type DispatchTurn = (input: StartConversationTurnInput) => Promise<StartConversationTurnResult>;

function failRecoveryReservation(conversationId: number, clientMessageId: string, error: string): void {
  if (!db.prepare(`SELECT 1 FROM conversation_messages WHERE conversation_id=?
    AND client_message_id=? AND role='assistant' AND status='pending'`).get(conversationId, clientMessageId)) return;
  failAssistantMessage({ conversationId, clientMessageId, status: "failed", error });
}

/** Exported boundary lets integration tests use the real store and a controlled runtime. */
export async function continueTaskRecovery(conversationId: number, sourceRunId: string, dispatchTurn?: DispatchTurn): Promise<boolean> {
  const input = prepareTaskRecovery(conversationId, sourceRunId);
  if (!input) return false;
  const claimId = randomUUID();
  const claim = db.prepare(`UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json, '$.taskRecovery.claim', json(?))
    WHERE id=? AND json_extract(dispatch_json, '$.taskRecovery.pending')=1
    AND json_extract(dispatch_json, '$.taskRecovery.stopped') IS NULL
    AND COALESCE(json_extract(dispatch_json, '$.taskRecovery.claim.expiresAt'),0)<?`)
    .run(JSON.stringify({ id: claimId, expiresAt: Date.now() + 120_000 }), sourceRunId, Date.now());
  if (!claim.changes) return false;
  const heartbeat = setInterval(() => {
    db.prepare(`UPDATE hermes_runs SET dispatch_json=json_set(dispatch_json, '$.taskRecovery.claim.expiresAt', ?)
      WHERE id=? AND json_extract(dispatch_json, '$.taskRecovery.claim.id')=?`).run(Date.now() + 120_000, sourceRunId, claimId);
  }, 30_000);
  heartbeat.unref();
  try {
    // An expired dispatch lease may leave a reservation but no runtime run.
    // Only this claimed, deterministic continuation is ours to reclaim.
    failRecoveryReservation(conversationId, input.clientMessageId, "recovery_dispatch_interrupted");
    const dispatch = dispatchTurn ?? (await import("../conversations/turn-service.ts")).startConversationTurn;
    if (!taskRecoveryCurrent(conversationId, sourceRunId, input.clientMessageId)) return false;
    const result = await dispatch(input);
    // The child now owns the next decision. A permission/question response also
    // consumes this queue entry; it must not be submitted again in the background.
    const source = getRuntimeRun(sourceRunId);
    const state = source && parseRuntimeRunDispatch(source).taskRecovery;
    if (state) saveState(sourceRunId, { ...state, pending: false });
    recordAuditEvent({ eventType: "task.recovery_dispatched", userId: input.conversation.user_id,
      payload: { sourceRunId, accepted: result.accepted } });
    return true;
  } catch (error) {
    // Do not leave a half-reserved automatic message blocking the whole chat.
    failRecoveryReservation(conversationId, input.clientMessageId, error instanceof Error ? error.message : String(error));
    const source = getRuntimeRun(sourceRunId);
    if (source) {
      const state = parseRuntimeRunDispatch(source).taskRecovery;
      if (state?.pending && !state.stopped && taskRecoveryCurrent(conversationId, sourceRunId, input.clientMessageId)) {
        saveState(sourceRunId, { ...state, turn: state.turn + 1, outcomeRecorded: false });
        recordTaskRecoveryOutcome({ runId: sourceRunId, status: "failed", tools: [],
          failure: { code: typeof (error as { code?: unknown })?.code === "string"
            ? (error as { code: string }).code : "recovery_dispatch_failed",
            message: error instanceof Error ? error.message : String(error) } });
      } else if (state?.pending) saveState(sourceRunId, { ...state, pending: false });
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
    db.prepare(`UPDATE hermes_runs SET dispatch_json=json_remove(dispatch_json, '$.taskRecovery.claim')
      WHERE id=? AND json_extract(dispatch_json, '$.taskRecovery.claim.id')=?`).run(sourceRunId, claimId);
  }
}

type RecoveryGlobal = typeof globalThis & { __breadboardTaskRecoveryPromises?: Map<string, Promise<void>> };
const pending = (globalThis as RecoveryGlobal).__breadboardTaskRecoveryPromises ??= new Map<string, Promise<void>>();

/** While a spent allowance is waited out, look at the clock this often. */
const USAGE_LIMIT_TIMER_CAP_MS = 5 * 60_000;

/**
 * May a task waiting on a provider's allowance continue now?
 *
 * Two checks. The reset time must have passed, which is also what makes a
 * launch after the reset continue at once. Then, where the provider has a
 * meter, it must show room: a refusal can name the five-hour window while the
 * weekly one is also spent, and dispatching into that would only fail again
 * and put a second notice in the chat. A still-spent meter moves the wait to
 * its reset and corrects the time the person was told.
 */
export async function usageLimitWaitElapsed(sourceRunId: string, meter?: UsageLimitMeter, now = Date.now()): Promise<boolean> {
  const run = getRuntimeRun(sourceRunId);
  const dispatch = run && parseRuntimeRunDispatch(run);
  const state = dispatch?.taskRecovery;
  const wait = state?.checkpoint?.usageLimit;
  if (!run || !dispatch || !state?.checkpoint || !wait) return true;
  if (now < state.checkpoint.notBefore) return false;
  const read = meter ?? (await import("./usage-limit-meter.ts")).readUsageLimitMeter;
  const reading = await read(wait.providerId, now);
  if (reading.spent !== true) return true;
  const resumeAt = reading.resetAt !== null ? usageLimitResumeAt(reading.resetAt, now) : now + unknownResetWaitMs(wait.waits);
  const notice = usageLimitNotice({ providerLabel: wait.providerLabel, resumeAt: reading.resetAt ?? resumeAt,
    resetKnown: reading.resetAt !== null, now });
  // Re-read: Stop or a newer message may have ended the wait during the meter call.
  const latest = getRuntimeRun(sourceRunId);
  const current = latest && parseRuntimeRunDispatch(latest).taskRecovery;
  if (!current?.pending || current.stopped || !current.checkpoint?.usageLimit) return false;
  saveState(sourceRunId, { ...current, checkpoint: { ...current.checkpoint, message: notice, notBefore: resumeAt,
    usageLimit: { ...current.checkpoint.usageLimit, ...(reading.resetAt !== null ? { resetAt: reading.resetAt } : {}), resumeAt, notice } } });
  if (dispatch.clientMessageId) {
    db.prepare(`UPDATE conversation_messages SET metadata=json_set(metadata, '$.error', ?)
      WHERE conversation_id=(SELECT conversation_id FROM hermes_runtime_sessions WHERE id=?)
        AND client_message_id=? AND role='assistant' AND status='failed' AND json_valid(metadata)`)
      .run(notice, run.runtime_session_id, dispatch.clientMessageId);
  }
  recordAuditEvent({ eventType: "task.usage_limit_wait_extended", runtimeSessionId: run.runtime_session_id,
    payload: { runId: sourceRunId, provider: wait.providerId, resumeAt } });
  return false;
}

/**
 * Run the completion audit for a finished working turn. An "incomplete"
 * verdict queues an ordinary recovery turn (same caps, Stop and newer-message
 * rules); "done", "needs_user" or any audit error leave the turn finished.
 */
export async function runCompletionAudit(conversationId: number, sourceRunId: string,
  call?: CompletionAuditCall): Promise<CompletionVerdict | null> {
  const run = getRuntimeRun(sourceRunId);
  const dispatch = run && parseRuntimeRunDispatch(run);
  const state = dispatch?.taskRecovery;
  if (!run || !dispatch || !state || state.completionAudit?.state !== "pending" || state.pending || state.stopped) return null;
  const conversation = getConversationById(conversationId);
  const answer = db.prepare(`SELECT content FROM conversation_messages WHERE conversation_id=? AND client_message_id=?
    AND role='assistant' AND status='complete'`).get(conversationId, dispatch.clientMessageId ?? "") as { content: string } | undefined;
  // A short follow-up ("try pasting it again") continues the task the person
  // set earlier, so the audit judges it against their earlier messages too.
  const earlier = (db.prepare(`SELECT content FROM conversation_messages WHERE conversation_id=? AND role='user'
    AND COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata END, '$.internalAgentContinuation'),0)<>1
    AND order_index < COALESCE((SELECT order_index FROM conversation_messages WHERE conversation_id=? AND client_message_id=?
      AND role='user' LIMIT 1), 1e18)
    ORDER BY order_index DESC LIMIT 4`).all(conversationId, conversationId, state.rootClientMessageId ?? dispatch.clientMessageId ?? "") as { content: string }[])
    .map(row => row.content).filter(text => text.trim()).reverse();
  const verdict = conversation && answer
    ? await auditTurnCompletion({ userId: conversation.user_id, request: state.request, answer: answer.content,
      turnModel: dispatch.modelIdentity?.modelID ?? dispatch.model?.modelID,
      tools: state.completionAudit.tools, earlier, call })
    : { status: "done" as const };
  // Stop, a newer message or another worker may have changed the run during the call.
  const latest = getRuntimeRun(sourceRunId);
  const current = latest && parseRuntimeRunDispatch(latest).taskRecovery;
  if (!current || current.completionAudit?.state !== "pending" || current.pending || current.stopped) return null;
  const madeProgress = (current.completionAudit.tools ?? []).some(tool => tool.success === true && !readOnlyTaskTool(tool));
  const decision = incompleteTaskCheckpoint({ verdict, turn: current.turn, previous: current.checkpoint, madeProgress });
  saveState(sourceRunId, { ...current, completionAudit: { ...current.completionAudit, state: "done", verdict },
    ...(decision.checkpoint ? { checkpoint: decision.checkpoint, pending: true } : {}),
    ...(decision.stopped ? { stopped: decision.stopped } : {}) });
  recordAuditEvent({ eventType: decision.checkpoint ? "task.recovery_queued" : "task.completion_audit_finished",
    runtimeSessionId: run.runtime_session_id,
    payload: { runId: sourceRunId, turn: current.turn, verdict: verdict.status,
      reason: decision.stopped ?? decision.checkpoint?.code ?? verdict.status } });
  return verdict;
}

/** `seams` replaces the model dispatch, the usage meter and the completion audit, for tests of the real timer. */
export function scheduleTaskRecovery(conversationId: number, sourceRunId: string,
  seams: { dispatchTurn?: DispatchTurn; meter?: UsageLimitMeter; audit?: CompletionAuditCall } = {}): void {
  if (pending.has(sourceRunId)) return;
  const run = getRuntimeRun(sourceRunId);
  const state = run && parseRuntimeRunDispatch(run).taskRecovery;
  if (state && !state.pending && !state.stopped && state.completionAudit?.state === "pending") {
    const work = runCompletionAudit(conversationId, sourceRunId, seams.audit)
      .then(() => undefined)
      .catch(error => { recordAuditEvent({ eventType: "task.completion_audit_failed",
        payload: { sourceRunId, message: error instanceof Error ? error.message : String(error) } }); })
      .finally(() => {
        pending.delete(sourceRunId);
        if (taskRecoveryCurrent(conversationId, sourceRunId, `recovery:${sourceRunId}`)) scheduleTaskRecovery(conversationId, sourceRunId, seams);
      });
    pending.set(sourceRunId, work);
    return;
  }
  if (!state?.pending || state.stopped) return;
  const due = Math.max(state.checkpoint?.notBefore ?? 0, state.claim?.expiresAt ?? 0);
  const waitsOnLimit = state.checkpoint?.usageLimit !== undefined;
  const delay = Math.max(100, Math.min(waitsOnLimit ? USAGE_LIMIT_TIMER_CAP_MS : 30_000, due - Date.now()));
  const work = new Promise<void>(resolve => {
    const timer = setTimeout(resolve, delay);
    // A wait of hours must not keep a finished process (a test, a worker) alive.
    if (waitsOnLimit) timer.unref?.();
  })
    // The timer is capped, so an early wake only looks at the clock and re-arms below.
    .then(async () => {
      if (await usageLimitWaitElapsed(sourceRunId, seams.meter)) await continueTaskRecovery(conversationId, sourceRunId, seams.dispatchTurn);
    })
    .catch(error => { recordAuditEvent({ eventType: "task.recovery_dispatch_failed",
      payload: { sourceRunId, message: error instanceof Error ? error.message : String(error) } }); })
    .finally(() => {
      pending.delete(sourceRunId);
      if (taskRecoveryCurrent(conversationId, sourceRunId, `recovery:${sourceRunId}`)) scheduleTaskRecovery(conversationId, sourceRunId, seams);
    });
  pending.set(sourceRunId, work);
}

/**
 * Restart-safe queue, drained by the existing background recovery worker.
 * The pending test is written exactly as in idx_hermes_runs_task_recovery_pending_safe
 * (db.ts) so SQLite answers from that small index instead of reading every run.
 */
export function listPendingTaskRecoveries(): Array<{ id: string; conversation_id: number }> {
  const rows = db.prepare(`SELECT r.id, s.conversation_id FROM hermes_runs r
    JOIN hermes_runtime_sessions s ON s.id=r.runtime_session_id
    WHERE json_extract(CASE WHEN json_valid(r.dispatch_json) THEN r.dispatch_json END, '$.taskRecovery.pending') = 1
      AND r.status IN ('completed','error') AND s.conversation_id IS NOT NULL`).all() as Array<{ id: string; conversation_id: number }>;
  return rows.filter(row => taskRecoveryCurrent(row.conversation_id, row.id, `recovery:${row.id}`));
}

/** Runs at launch and every minute after: this is what continues a wait that ended while Breadboard was closed. */
export function resumePendingTaskRecoveries(seams: Parameters<typeof scheduleTaskRecovery>[2] = {}): number {
  const rows = listPendingTaskRecoveries();
  for (const row of rows) scheduleTaskRecovery(row.conversation_id, row.id, seams);
  return rows.length;
}
