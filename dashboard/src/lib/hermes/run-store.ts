import { randomUUID } from "node:crypto";
import type { UsageLimitProviderId } from "./usage-limit-wait.ts";
import db from "../db.ts";
import { withSqliteWrite } from "../sqlite-concurrency.ts";
import { isRuntimeRunAbandoned } from "./run-liveness.ts";
import { releaseBreadboardRun } from "./breadboard-use.ts";
import type { TurnCapabilitySelection } from "./capability-usage.ts";
import type { ExternalAgentCall } from "./evidence.ts";
import type { ProductSearchTurn } from "../product-search/turn.ts";
import type { UnifiedWorkflowSelection, UnifiedWorkflowCompletedWork } from "../workflows/unified-command.ts";
import type { TaskRecoveryState } from "./task-recovery.ts";

export type RuntimeRunStatus = "active" | "completed" | "cancelled" | "error";

export interface RuntimeRunRow {
  id: string;
  runtime_session_id: number;
  instruction: string;
  status: RuntimeRunStatus;
  dispatch_json: string;
  started_at: string;
  finished_at: string | null;
  /** Last time the pump driving this run proved it was still alive. */
  heartbeat_at: string | null;
  /** The process that stamped heartbeat_at. */
  heartbeat_pid?: number | null;
}

export interface RuntimeArtifactRequirement {
  kind: string;
  rendererId: string;
  sourceSkill: string;
  readyEventType: string;
  previewRequired?: boolean;
}

export interface RuntimeRunDispatch {
  /** Resolved permission for this turn to include personal context in Garden tools. */
  personalize?: boolean;
  /** Server-resolved approval standing for durable assignments. */
  teamApproval?: boolean;
  /** Reversible Markdown edits. Only eligible private chat turns can toggle this. */
  gardenEditApproval?: boolean;
  /** The owner delegated a bounded task whose approval policy is fixed. */
  approvalModeFixed?: boolean;
  /** Someone can answer a card on this run (false for delivery-channel and scheduled turns). */
  interactive?: boolean;
  swarmWorker?: { runId: string; taskKey: string; workflowId?: string };
  /** Durable recovery of this request, also available outside explicit Goal mode. */
  taskRecovery?: TaskRecoveryState;
  /** A goal run that stopped on a spent provider allowance and resumes after it. */
  goalUsageLimitWait?: { pending: boolean; goalId: string; providerId: UsageLimitProviderId; providerLabel: string; resumeAt: number; waits: number };
  /** Authenticated workflow selection, retained for specialist launch checks. */
  workflowSelection?: UnifiedWorkflowSelection;
  /** Server-derived completed jobs in this workflow, never a client grant. */
  workflowCompletedWork?: UnifiedWorkflowCompletedWork[];
  /** Actual pre-answer product search, retained for carousel restoration. */
  productSearch?: ProductSearchTurn;
  /** Read-only recovery of drafts retained by the retired teaching framework. */
  teachingDrafts?: Array<{ target: string; markdown: string; repairCount: number; error?: string }>;
  conversationPublicId?: string;
  clientMessageId?: string;
  /** Enables a separate speech stream without changing stable chat rendering. */
  voice?: boolean;
  runtimeText?: string;
  model?: { providerID: string; modelID: string };
  modelIdentity?: { modelID: string };
  variant?: string;
  system?: string;
  /** References for this run only. Never sent to a provider. */
  inlineReplies?: import("../conversations/inline-replies.ts").InlineReplyReference[];
  thread?: import("../conversations/inline-replies.ts").ThreadReferences;
  tools?: Record<string, boolean>;
  /**
   * A goal governs this run; read by the native Goal MCP bridge. The id is
   * null on the turn that creates the goal, because the model has not called
   * create_goal yet when the run is dispatched.
   */
  goalMode?: {
    goalId: string | null;
    enabled: true;
    /** The goal was stopped when this chat turn began. It can be inspected without charging the turn. */
    readOnly?: boolean;
    automatic?: boolean;
    previousRunIds?: string[];
    context?: { activeGardenSlug?: string; activePageSlug?: string; selectedDocumentIds?: string[] };
    superAgent?: boolean;
    personalize?: boolean;
    adhdMode?: boolean;
    yoloMode?: boolean;
  };
  /** Durable products that must exist before this run may report completion. */
  requiredArtifacts?: RuntimeArtifactRequirement[];
  /** Written only after the runtime acknowledges prompt submission. */
  submittedAt?: string;
  /** Set when a pump adopted this run after its owner went away (run-recovery.ts). */
  takenOverAt?: string;
  gardenGrounding?: {
    attempted: boolean;
    sources: Array<{
      title: string;
      gardenName: string;
      gardenSlug: string;
      pageSlug: string;
      pageRelPath: string;
      location: string;
      heading?: string;
      sourceFile?: string;
      evidenceAnchors: string[];
      locations: string[];
    }>;
    lexicalUsed?: boolean;
    semanticUsed?: boolean;
    warning?: string;
  };
  /**
   * Breadboard's own decision, made before dispatch, that this turn needs
   * verified map data. It is recorded on the run rather than recomputed at
   * finalize so the answer cannot influence whether it was required.
   */
  geographicGrounding?: {
    required: boolean;
    asks: string[];
    reason: string;
  };
  /**
   * This turn owes current web evidence. Proposed by the deterministic task
   * plan and adjudicated by lib/hermes/web-grounding-decider.ts; `decidedBy`
   * records which of the two settled it, so a bad obligation can be traced to
   * its author rather than blamed on the keyword sweep by default.
   */
  webGrounding?: {
    required: boolean;
    reason: string;
    decidedBy?: "planner" | "decider" | "decider_unavailable" | "skipped";
  };
  /**
   * The research classifier read this request as exhaustive enough to owe the
   * tracked pipeline. Recorded here so the turn's honesty gate stays armed even
   * if the turn never opened a session. See lib/research/classify.ts.
   */
  researchPipeline?: {
    required: boolean;
    intent: string;
    completenessRequired: boolean;
  };
  /**
   * Which of the user's capabilities Breadboard put in play for this turn, and
   * how each one got there — typed by the user, selected automatically from the
   * message, or handed over wholesale by super agent. Recorded here for the
   * same reason the grounding blocks are: the selection is a fact about the
   * turn, decided before the model spoke, and the evidence panel reports it
   * rather than reconstructing it from whatever the answer implies.
   */
  capabilities?: TurnCapabilitySelection;
  /**
   * Runtime agents an earlier turn delegated to, whose finished result this
   * turn was dispatched to speak for. Recorded here for the same reason the
   * grounding blocks are: the delegation is a fact about the turn fixed before
   * the model said anything, and the evidence panel reports it rather than
   * inferring it from an answer that never mentions who produced it.
   */
  delegatedAgents?: ExternalAgentCall[];
}

export interface ActiveRuntimeRunSummary {
  id: string;
  conversationId: string;
  conversationTitle: string;
  instruction: string;
  surface: string;
  gardenId: string | null;
  pageSlug: string | null;
  /** Set for a Garden chat, which is addressed by this rather than by public id. */
  chatSessionId: number | null;
  startedAt: string;
}

export interface SteerRequestRow {
  id: number;
  runtime_session_id: number;
  run_id: string;
  client_request_id: string;
  content: string;
  status: "pending" | "accepted" | "failed";
  error_code: string | null;
  result_run_id: string | null;
  result_mode: "steer" | "follow_up" | null;
  created_at: string;
  accepted_at: string | null;
}

export function beginRuntimeRun(input: {
  runtimeSessionId: number;
  instruction: string;
  dispatch: RuntimeRunDispatch;
  now?: Date;
}): RuntimeRunRow {
  const id = randomUUID();
  const startedAt = (input.now ?? new Date()).toISOString();
  db.prepare(
    `INSERT INTO hermes_runs
       (id, runtime_session_id, instruction, status, dispatch_json, started_at)
     VALUES (?, ?, ?, 'active', ?, ?)`,
  ).run(
    id,
    input.runtimeSessionId,
    input.instruction,
    JSON.stringify(input.dispatch),
    startedAt,
  );
  return getRuntimeRun(id)!;
}

export function getRuntimeRun(id: string): RuntimeRunRow | null {
  const row = db
    .prepare("SELECT * FROM hermes_runs WHERE id = ?")
    .get(id) as RuntimeRunRow | undefined;
  return row ?? null;
}

/**
 * External workers own their lifecycle outside the chat runtime. Record their
 * artifact provenance once output is ready without reserving the chat's one
 * active turn (which may be the parent that delegated this work).
 */
export function recordRuntimeArtifactRun(input: {
  id: string;
  runtimeSessionId: number;
  instruction: string;
  dispatch: RuntimeRunDispatch;
}): RuntimeRunRow {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO hermes_runs
       (id, runtime_session_id, instruction, status, dispatch_json, started_at, finished_at)
     VALUES (?, ?, ?, 'completed', ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(input.id, input.runtimeSessionId, input.instruction, JSON.stringify(input.dispatch), now, now);
  const run = getRuntimeRun(input.id)!;
  if (run.runtime_session_id !== input.runtimeSessionId) {
    throw new Error("Artifact run belongs to another runtime session.");
  }
  return run;
}

export function getActiveRuntimeRun(
  runtimeSessionId: number,
): RuntimeRunRow | null {
  const row = db
    .prepare(
      `SELECT * FROM hermes_runs
       WHERE runtime_session_id = ? AND status = 'active'
       ORDER BY started_at DESC LIMIT 1`,
    )
    .get(runtimeSessionId) as RuntimeRunRow | undefined;
  return row ?? null;
}

/**
 * All live chat turns owned by one user, in one bounded query. The Processes
 * overview polls this list, so it must not perform one runtime lookup per chat.
 */
export function listActiveRuntimeRunsForUser(
  userId: number,
  limit = 100,
): ActiveRuntimeRunSummary[] {
  const boundedLimit = Math.max(1, Math.min(250, Math.floor(limit)));
  const rows = db.prepare(`
    SELECT r.id,
           r.instruction,
           r.started_at,
           r.heartbeat_at,
           c.public_id AS conversation_public_id,
           c.title AS conversation_title,
           s.surface,
           s.garden_id,
           s.page_slug,
           s.chat_session_id
      FROM hermes_runs r
      JOIN hermes_runtime_sessions s ON s.id = r.runtime_session_id
      JOIN conversations c ON c.id = s.conversation_id
     WHERE r.status = 'active'
       AND c.user_id = ?
     ORDER BY COALESCE(r.heartbeat_at, r.started_at) DESC, r.id DESC
     LIMIT ?
  `).all(userId, boundedLimit) as Array<{
    id: string;
    instruction: string;
    started_at: string;
    heartbeat_at: string | null;
    conversation_public_id: string;
    conversation_title: string;
    surface: string;
    garden_id: string | null;
    page_slug: string | null;
    chat_session_id: number | null;
  }>;
  const now = Date.now();
  return rows
    .filter((row) => !isRuntimeRunAbandoned(row, now))
    .map((row) => ({
      id: row.id,
      conversationId: row.conversation_public_id,
      conversationTitle: row.conversation_title,
      instruction: row.instruction,
      surface: row.surface,
      gardenId: row.garden_id,
      pageSlug: row.page_slug,
      chatSessionId: row.chat_session_id,
      startedAt: row.started_at,
    }));
}

export function getLatestRuntimeRun(
  runtimeSessionId: number,
): RuntimeRunRow | null {
  const row = db
    .prepare(
      `SELECT * FROM hermes_runs
       WHERE runtime_session_id = ?
       ORDER BY started_at DESC LIMIT 1`,
    )
    .get(runtimeSessionId) as RuntimeRunRow | undefined;
  return row ?? null;
}

/**
 * Refresh the driving pump's claim on a run. Only an active run can be claimed,
 * so a beat that lands after the turn was finalized is a no-op rather than a
 * resurrection.
 */
export function touchRuntimeRunHeartbeat(id: string, now = new Date()): boolean {
  const result = db
    .prepare(
      `UPDATE hermes_runs SET heartbeat_at = ?, heartbeat_pid = ?
       WHERE id = ? AND status = 'active'`,
    )
    .run(now.toISOString(), process.pid, id);
  return result.changes > 0;
}

const pendingHeartbeats = new Map<string, Promise<boolean>>();

/** Multiple timer ticks during the same lock wait need just one fresh stamp. */
export function queueRuntimeRunHeartbeat(id: string): Promise<boolean> {
  const pending = pendingHeartbeats.get(id);
  if (pending) return pending;
  const write = withSqliteWrite(db, () => touchRuntimeRunHeartbeat(id));
  pendingHeartbeats.set(id, write);
  // Timers are fire-and-forget. A later tick can retry a failed write.
  void write.then(() => pendingHeartbeats.delete(id), error => {
    pendingHeartbeats.delete(id);
    console.warn("[hermes] Run heartbeat could not be saved", (error as { code?: string })?.code ?? "database unavailable");
  });
  return write;
}

/**
 * Active runs nobody is driving any more. At most one row per runtime session
 * can be active, so this list is short and the staleness rule stays in one
 * place rather than being duplicated into SQL.
 */
export function listAbandonedRuntimeRuns(now = Date.now()): RuntimeRunRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM hermes_runs WHERE status = 'active' ORDER BY started_at ASC`,
    )
    .all() as RuntimeRunRow[];
  return rows.filter((row) => isRuntimeRunAbandoned(row, now));
}

export function finishRuntimeRun(
  id: string,
  status: Exclude<RuntimeRunStatus, "active">,
  now = new Date(),
): boolean {
  const result = db
    .prepare(
      `UPDATE hermes_runs
       SET status = ?, finished_at = ?
       WHERE id = ? AND status = 'active'`,
    )
    .run(status, now.toISOString(), id);
  if (result.changes > 0) {
    const owner = db.prepare(`SELECT r.runtime_session_id, s.user_id
      FROM hermes_runs r JOIN hermes_runtime_sessions s ON s.id = r.runtime_session_id
      WHERE r.id = ?`).get(id) as { runtime_session_id: number; user_id: number | null } | undefined;
    if (owner?.user_id) {
      void releaseBreadboardRun(id, String(owner.runtime_session_id), owner.user_id)
        .catch(() => console.warn("Could not close this response's temporary browser tabs."));
    }
  }
  return result.changes > 0;
}

export function finishActiveRuntimeRun(
  runtimeSessionId: number,
  status: Exclude<RuntimeRunStatus, "active">,
  now = new Date(),
): RuntimeRunRow | null {
  const active = getActiveRuntimeRun(runtimeSessionId);
  if (!active) return null;
  finishRuntimeRun(active.id, status, now);
  return getRuntimeRun(active.id);
}

export function parseRuntimeRunDispatch(
  run: RuntimeRunRow,
): RuntimeRunDispatch {
  try {
    const parsed = JSON.parse(run.dispatch_json) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as RuntimeRunDispatch)
      : {};
  } catch {
    return {};
  }
}

export function currentRunApprovalBypass(id: string): boolean {
  const run = getRuntimeRun(id);
  return run?.status === "active" && parseRuntimeRunDispatch(run).teamApproval === true;
}

/** Update only the run the user was viewing, including its continuation snapshots. */
export function setRunApprovalBypass(id: string, enabled: boolean, gardenEditApproval = enabled): void {
  db.transaction(() => {
    const run = getRuntimeRun(id);
    if (run?.status !== "active") return;
    const dispatch = parseRuntimeRunDispatch(run);
    dispatch.teamApproval = enabled;
    if (dispatch.gardenEditApproval !== undefined) dispatch.gardenEditApproval = gardenEditApproval;
    if (dispatch.goalMode) dispatch.goalMode.yoloMode = enabled;
    if (dispatch.taskRecovery) dispatch.taskRecovery.yoloMode = enabled;
    db.prepare("UPDATE hermes_runs SET dispatch_json = ? WHERE id = ?").run(JSON.stringify(dispatch), id);
  }).immediate();
}

/**
 * Record the boundary between a reserved run and a prompt Hermes accepted.
 * The event stream is opened before dispatch, so `status = active` alone does
 * not prove that transcript recovery belongs to this run.
 */
export function markRuntimeRunSubmitted(
  id: string,
  now = new Date(),
): boolean {
  const mark = db.transaction(() => {
    const run = getRuntimeRun(id);
    if (!run) return false;
    const dispatch = parseRuntimeRunDispatch(run);
    if (dispatch.submittedAt) return false;
    const result = db.prepare(
      "UPDATE hermes_runs SET dispatch_json = ? WHERE id = ?",
    ).run(
      JSON.stringify({ ...dispatch, submittedAt: now.toISOString() }),
      id,
    );
    return result.changes > 0;
  });
  // Reserve the writer before reading the dispatch snapshot. A worker commit
  // between this SELECT and UPDATE makes a deferred WAL transaction fail with
  // SQLITE_BUSY_SNAPSHOT immediately, even with a busy timeout. At this point
  // Hermes already accepted the prompt, so that failure would incorrectly
  // mark a running answer as failed in the PDF assistant.
  return mark.immediate();
}

export function getSteerRequest(
  runtimeSessionId: number,
  clientRequestId: string,
): SteerRequestRow | null {
  const request = db.prepare(
    `SELECT * FROM hermes_steer_requests
     WHERE runtime_session_id = ? AND client_request_id = ?`,
  ).get(runtimeSessionId, clientRequestId) as SteerRequestRow | undefined;
  return request ?? null;
}

export function reserveSteerRequest(input: {
  runtimeSessionId: number;
  runId: string;
  clientRequestId: string;
  content: string;
  now?: Date;
}): { request: SteerRequestRow; created: boolean } {
  const reserve = db.transaction(() => {
    const existing = db
      .prepare(
        `SELECT * FROM hermes_steer_requests
         WHERE runtime_session_id = ? AND client_request_id = ?`,
      )
      .get(input.runtimeSessionId, input.clientRequestId) as
      | SteerRequestRow
      | undefined;
    if (existing) return { request: existing, created: false };

    const result = db
      .prepare(
        `INSERT INTO hermes_steer_requests
           (runtime_session_id, run_id, client_request_id, content, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        input.runtimeSessionId,
        input.runId,
        input.clientRequestId,
        input.content,
        (input.now ?? new Date()).toISOString(),
      );
    const request = db
      .prepare("SELECT * FROM hermes_steer_requests WHERE id = ?")
      .get(Number(result.lastInsertRowid)) as SteerRequestRow;
    return { request, created: true };
  });
  return reserve();
}

/**
 * Persist the accepted course correction and its visible user-history entry in
 * one transaction. The conditional status update guarantees exactly one
 * transcript append even if an acknowledgement is retried.
 */
export function acceptSteerRequest(input: {
  requestId: number;
  runtimeSessionId: number;
  chatSessionId: number | null;
  content: string;
  resultRunId: string;
  resultMode: "steer" | "follow_up";
  /** Bind the visible history row to this exact accepted correction in the same commit. */
  persistCorrection?: () => { id?: number; metadata: string | null };
  now?: Date;
}): boolean {
  const accept = db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE hermes_steer_requests
         SET status = 'accepted', accepted_at = ?, error_code = NULL,
             result_run_id = ?, result_mode = ?
         WHERE id = ? AND runtime_session_id = ? AND status = 'pending'`,
      )
      .run(
        (input.now ?? new Date()).toISOString(),
        input.resultRunId,
        input.resultMode,
        input.requestId,
        input.runtimeSessionId,
      );
    if (result.changes === 0) return false;

    const correction = input.persistCorrection?.();
    if (input.chatSessionId) {
      const next = db
        .prepare(
          "SELECT COALESCE(MAX(order_index) + 1, 0) AS value FROM chat_messages WHERE session_id = ?",
        )
        .get(input.chatSessionId) as { value: number };
      db.prepare(
        `INSERT INTO chat_messages
           (session_id, role, content, order_index, canonical_message_id, tool_calls)
         VALUES (?, 'user', ?, ?, ?, ?)`,
      ).run(input.chatSessionId, input.content, next.value, correction?.id ?? null, correction?.metadata ?? null);
      db.prepare(
        "UPDATE chat_sessions SET updated_at = datetime('now') WHERE id = ?",
      ).run(input.chatSessionId);
    } else {
      const next = db
        .prepare(
          "SELECT COALESCE(MAX(order_index) + 1, 0) AS value FROM hermes_messages WHERE runtime_session_id = ?",
        )
        .get(input.runtimeSessionId) as { value: number };
      db.prepare(
        `INSERT INTO hermes_messages
           (runtime_session_id, role, content, order_index, canonical_message_id, tool_calls)
         VALUES (?, 'user', ?, ?, ?, ?)`,
      ).run(input.runtimeSessionId, input.content, next.value, correction?.id ?? null, correction?.metadata ?? null);
      db.prepare(
        `UPDATE hermes_runtime_sessions
         SET updated_at = datetime('now') WHERE id = ?`,
      ).run(input.runtimeSessionId);
    }
    return true;
  });
  return accept();
}

/**
 * Let a correction the runtime never took be offered again under the same
 * request id. Only a request that failed as `steer_unavailable` qualifies:
 * that code is recorded when the runtime positively did not take it (the hold
 * ended because the person's page went away, say), so sending it again cannot
 * apply it twice. A dispatch that threw is left failed, its outcome unknown.
 */
export function reopenSteerRequest(requestId: number): boolean {
  return db.prepare(
    `UPDATE hermes_steer_requests
     SET status = 'pending', error_code = NULL
     WHERE id = ? AND status = 'failed' AND error_code = 'steer_unavailable'`,
  ).run(requestId).changes === 1;
}

export function failSteerRequest(
  requestId: number,
  errorCode: string,
): void {
  db.prepare(
    `UPDATE hermes_steer_requests
     SET status = 'failed', error_code = ?
     WHERE id = ? AND status = 'pending'`,
  ).run(errorCode, requestId);
}
