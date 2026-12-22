import { explainFailure } from "../failure-explanations.ts";
import { appendWeatherToolDisplays } from "../weather/tool-display.ts";
import { toolResultNotices, withToolNotices } from "./tool-notices.ts";
import { readerClarityTurn, reviseForReader } from "../conversations/reader-clarity.ts";
import { tidyAnswerOpening } from "../conversations/answer-opening.ts";
import { isBareProviderError } from "../provider-error.ts";
// Shared SSE relay: turns an authorized runtime session's Hermes event
// subscription into a browser SSE stream of normalized events, and persists the
// finalized assistant turn exactly once (idempotent across reconnects). Used by
// both the dashboard terminal/garden events route and the Quartz AI events
// route so the streaming + persistence policy lives in one place.

import { leastPrivilegeDecision } from "./dispatch-core.ts";
import { productSearchTurnEvent } from "../product-search/turn.ts";
import db from "../db.ts";
import { withSqliteWrite } from "../sqlite-concurrency.ts";
import {
  persistAssistantProgress,
  readSavedAssistantProgress,
  type SavedAssistantProgress,
} from "../conversations/live-progress.ts";
import { intermediateResponsesEnabled } from "./intermediate-responses.ts";
import { isQuestionResolved, recordQuestionNotification, resolveQuestionNotification } from "../chat-notifications/questions.ts";
import { recordApprovalNotification } from "../chat-notifications/approvals.ts";
import { getAgentRuntimeByKind } from "../agent-runtime/runtime.ts";
import { runtimeStartupResourceFailure } from "../agent-runtime/startup-error.ts";
import { encodeSseEvent, type NormalizedAgentEvent } from "./events.ts";
import {
  appendRuntimeMessage,
  appendChatMessage,
  listRuntimeMessages,
  setRuntimeStatus,
  recordAuditEvent,
  revokeCapabilityDecision,
} from "./runtime-store.ts";
import { currentRuntimeIdentity } from "./session-service.ts";
import type { AuthorizedRuntimeSession } from "./session-service.ts";
import {
  PRE_DISPATCH_STREAM_TIMEOUT_MS,
  runtimeIdentityKey,
  streamSupervisorDecision,
  streamSupervisorTiming,
  STREAM_SUPERVISOR_POLL_MS,
} from "./stream-supervisor.ts";
import { RUN_HEARTBEAT_INTERVAL_MS } from "./run-liveness.ts";
import { compactVerificationForTranscript } from "./transcript-evidence.ts";
import {
  isConnectionAbort,
  STREAM_CONNECTION_LOST_MESSAGE,
  streamReattachDecision,
} from "./stream-reattach.ts";

/** Most often a running turn rewrites its saved inline tool rows. */
const TOOL_CHECKPOINT_INTERVAL_MS = 3_000;
import {
  assessVerification,
  reportWebGrounding,
  evidenceKindForTool,
  evidenceTitleForTool,
  type EvidenceRecord,
  type ExternalAgentCall,
  type ResearchExhaustion,
  type VerificationSummary,
} from "./evidence.ts";
import {
  exhaustedFieldLabels,
  researchCoverageSummary,
} from "../research/session.ts";
import { getResearchState } from "../research/store.ts";
import { finishActiveRuntimeRun } from "./run-store.ts";
import { scheduleLoopxTickForConversation } from "../loopx/conversation-tick.ts";
import { accountGoalModeTurn, goalCanContinue, readGoalModeState, goalModeSection, goalTokensForUsage } from "../goal-mode.ts";
import { scheduleGoalContinuation } from "../goal-continuation.ts";
import { recordTaskRecoveryOutcome, scheduleTaskRecovery } from "./task-recovery.ts";
import { isUsageLimitFailure, isUsageLimitNotice, planUsageLimitWait, usageLimitNotice, usageLimitProvider,
  type UsageLimitWait } from "./usage-limit-wait.ts";
import { readUsageLimitMeter } from "./usage-limit-meter.ts";
import { recordGoalUsageLimitWait } from "../goal-usage-limit.ts";
import { recoveryToolFailure, recoveryOperation } from "./task-recovery-policy.ts";
import { missingRunArtifact } from "./artifact-completion.ts";
import { scheduleDurableExtractionForConversation } from "../mem0/conversation-extraction.ts";
import { scheduleMemoryProfileSynthesisForConversation } from "../conversations/memory-profile.ts";
import {
  getActiveRuntimeRun,
  getRuntimeRun,
  parseRuntimeRunDispatch,
  queueRuntimeRunHeartbeat,
} from "./run-store.ts";
import {
  completeAssistantMessage,
  failAssistantMessage,
} from "../conversations/store.ts";
import { hermesMessageId } from "./message-id.ts";
import {
  associateArtifactToolCall,
  listArtifactEventsAfter,
} from "./artifact-store.ts";
import {
  externalAgentCallsForRun,
  listAgentLaunchRequestsAfter,
} from "./agent-launch-store.ts";
import { listSuccessfulMemorySavesForRun } from "./memory-evidence.ts";
import { capabilitySummaryForRun } from "./capability-evidence.ts";
import { listCompletedTerminalCommandsForRun } from "./terminal-evidence.ts";
import { publishProducedFilesForTurn } from "./produced-artifacts-turn.ts";
import {
  acquireDetachedEventPump,
  type DetachedEventPumpSink,
} from "./detached-event-pump.ts";
import { normalizeChatTokenUsage } from "../chat-token-usage.ts";
import {
  gardenNavigationResourceFromSources,
  type GenerativeUiResource,
} from "../generative-ui/contracts.ts";
import { uiResourcesForUserRequest } from "../generative-ui/request-policy.ts";

type CompletedToolEvent = Extract<
  NormalizedAgentEvent,
  { type: "tool.completed" }
>;

function persistAssistantOnce(
  session: AuthorizedRuntimeSession,
  content: string,
  sources: string[],
  toolCalls: unknown[],
  progressNotes: string[],
  verification: VerificationSummary,
  runtimeStatus: string,
  uiResources: GenerativeUiResource[],
  tokenUsage?: unknown,
  reasoning?: string,
  failure?: { code: string; message: string },
  readerClarity?: Record<string, unknown>,
): void {
  let persistedTokenUsage = normalizeChatTokenUsage(tokenUsage) ?? undefined;
  if (session.row.conversation_id !== null) {
    const activeRun = getActiveRuntimeRun(session.row.id);
    const clientMessageId = activeRun
      ? parseRuntimeRunDispatch(activeRun).clientMessageId
      : undefined;
    if (!clientMessageId) {
      throw new Error("Canonical runtime run is missing clientMessageId.");
    }
    const startedAt = activeRun ? Date.parse(activeRun.started_at) : Number.NaN;
    const responseDurationMs = Number.isFinite(startedAt)
      ? Math.max(0, Date.now() - startedAt)
      : undefined;
    // Preserve the dispatched model for older providers that omit response identity.
    // Only the completion receipt is used for the answering model in View evidence.
    const dispatchedModel = activeRun
      ? (() => {
          const dispatch = parseRuntimeRunDispatch(activeRun);
          return dispatch.modelIdentity?.modelID ?? dispatch.model?.modelID;
        })()
      : undefined;
    const metadata = {
      toolCalls,
      ...(progressNotes.length ? { progressNotes } : {}),
      ...(reasoning ? { reasoning } : {}),
      verification,
      runtimeStatus,
      ...(failure?.code ? { errorCode: failure.code } : {}),
      ...(uiResources.length ? { uiResources } : {}),
      ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
      ...((verification.answerModel || dispatchedModel) ? { model: verification.answerModel || dispatchedModel } : {}),
      ...(readerClarity ? { readerClarity } : {}),
    };
    persistedTokenUsage = persistedTokenUsage
      ? {
          ...persistedTokenUsage,
          ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
        }
      : undefined;
    if (runtimeStatus === "idle") {
      completeAssistantMessage({
        conversationId: session.row.conversation_id,
        clientMessageId,
        content,
        metadata,
        sources,
        tokenUsage: persistedTokenUsage,
      });
    } else {
      failAssistantMessage({
        conversationId: session.row.conversation_id,
        clientMessageId,
        status: runtimeStatus === "aborted" ? "aborted" : "failed",
        content,
        metadata,
        error: (failure?.message ? explainFailure(failure.message) : undefined) ?? (runtimeStatus === "aborted"
          ? "Response stopped."
          : "The agent stopped before delivering a complete response. Retry this response with its saved attachments."),
        // The turn burned these tokens whether or not it ended well, and the
        // response meta reads them back off the row after a reload.
        tokenUsage: persistedTokenUsage,
      });
    }
    return;
  }
  if (!content.trim() && toolCalls.length === 0) return;
  if (session.row.chat_session_id) {
    const last = db
      .prepare(
        "SELECT role, content FROM chat_messages WHERE session_id = ? ORDER BY order_index DESC LIMIT 1",
      )
      .get(session.row.chat_session_id) as
      { role: string; content: string } | undefined;
    if (last && last.role === "assistant" && last.content === content) return;
    appendChatMessage({
      chatSessionId: session.row.chat_session_id,
      role: "assistant",
      content,
      sources,
      tokenUsage: persistedTokenUsage,
      toolCalls: {
        calls: toolCalls,
        progressNotes,
        ...(reasoning ? { reasoning } : {}),
        verification,
        ...(uiResources.length ? { uiResources } : {}),
      },
      runtimeStatus,
    });
    return;
  }
  const existing = listRuntimeMessages(session.row.id);
  const last = existing[existing.length - 1];
  if (last && last.role === "assistant" && last.content === content) return;
  appendRuntimeMessage({
    runtimeSessionId: session.row.id,
    role: "assistant",
    content,
    sources,
    tokenUsage: persistedTokenUsage,
    toolCalls: {
      calls: toolCalls,
      progressNotes,
      ...(reasoning ? { reasoning } : {}),
      verification,
      ...(uiResources.length ? { uiResources } : {}),
    },
    runtimeStatus,
  });
}

function driveSessionEventPump(
  initialSession: AuthorizedRuntimeSession,
  sink: DetachedEventPumpSink,
): Promise<void> {
  // The identity may be replaced mid-turn (see the supervisor timer below); the
  // durable row id never is, so the pump key and all persistence stay stable.
  let session = initialSession;
  let runtime = getAgentRuntimeByKind(session.runtimeKind);
  const encoder = new TextEncoder();
  let runtimeSubscription = new AbortController();
  let supervisionFailure: Error | undefined;
  // Timer callbacks run outside the driver's try/catch. Transfer a poll error
  // to the subscription, whose normal failure path owns the turn and its SSE.
  const guardSessionPoll = (poll: () => void) => () => {
    if (supervisionFailure) return;
    try {
      poll();
    } catch (cause) {
      supervisionFailure = new Error("Breadboard could not check this chat's session state. Please retry the turn.", { cause });
      runtimeSubscription.abort(supervisionFailure);
    }
  };

  let assistantText = "";
  // What tools said the person must hear (tool-notices.ts), for this turn.
  const toolNotices: string[] = [];
  // Live drafts follow the user's Settings switch, read once per turn. Each
  // forwarded delta carries a sequence number so the client's replay
  // de-duplication (byte-identical frames) never drops a repeated token.
  const streamIntermediateResponses = initialSession.row.user_id === null
    || intermediateResponsesEnabled(initialSession.row.user_id);
  let deltaSequence = 0;
  let answerModel: string | undefined;
  let readerClarityMetadata: Record<string, unknown> | undefined;
  let usedFallback = false;
  let reasoning = "";
  // Mid-turn narration segments sealed off the answer buffer (text the model
  // wrote before/between tool calls). They remain durable, user-visible progress
  // notes. The last one is also promoted back if the turn ends with nothing in
  // the answer buffer, so an aborted run never collapses to an empty message.
  const narrationSegments: string[] = [];
  const sources: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];
  const uiResources: GenerativeUiResource[] = [];
  const evidence: EvidenceRecord[] = [];
  let memorySavesReconciled = false;
  let terminalCommandsReconciled = false;
  let persisted = false;
  // An event stream that closes without an explicit terminal runtime status is
  // a failure, not a completed answer.
  let finalStatus = "failed";
  let failure: { code: string; message: string; recoverable?: boolean } | undefined;
  let tokenUsage: unknown;
  let stableAnswerEmitted = false;
  let lostRunOwnership = false;
  // The browser deliberately opens this stream before POSTing the prompt so
  // the first text delta cannot be missed. That means there may not be an
  // active run yet, and the upstream session can still deliver a trailing idle
  // event from its previous turn. Bind lazily to the first durable run created
  // after the stream opens and do not let a zero-output idle event finalize it.
  let streamRun = getActiveRuntimeRun(session.row.id);
  sink.answerOnStop((conversationId, id) => {
    if (!streamRun || lostRunOwnership || persisted || !assistantText || session.row.conversation_id !== conversationId) return;
    if (parseRuntimeRunDispatch(streamRun).clientMessageId === id && getRuntimeRun(streamRun.id)?.status === "active") {
      return assistantText;
    }
  });
  // Persistence can seal a turn before its upstream terminal event arrives.
  // A voice follow-up opens SSE before submitting its next turn. Reusing this
  // pump in that gap replays the old answer and strands the new listener.
  sink.reuseWhile(() => !streamRun || getActiveRuntimeRun(session.row.id)?.id === streamRun.id);
  // Undefined until a run has been bound. Null means a typed turn.
  let voiceStatus: import("better-sqlite3").Statement<[string]> | null | undefined;
  const activeRunReference = () => {
    // The SSE connection is established before the prompt POST. Re-read the
    // durable run lazily so Hermes recovery receives the turn identity even
    // when the GET and POST execute in separate Next.js module contexts.
    streamRun ??= getActiveRuntimeRun(session.row.id);
    if (!streamRun) return {};
    // startConversationTurn marks dispatch after prompt.submit returns. Refresh
    // the captured row so a GET stream and POST dispatch in separate module
    // contexts still share that proof through SQLite.
    streamRun = getRuntimeRun(streamRun.id) ?? streamRun;
    const dispatch = parseRuntimeRunDispatch(streamRun);
    // The row snapshot changes here, not on every word. Keep the durable
    // cancellation check live without transferring the prompt and dispatch
    // JSON through SQLite and parsing them again for each delta.
    if (dispatch.voice === true) {
      voiceStatus ??= db.prepare<[string]>("SELECT 1 FROM hermes_runs WHERE id = ? AND status = 'active'");
    } else {
      voiceStatus = null;
    }
    return {
      messageId: dispatch.clientMessageId
        ? hermesMessageId(dispatch.clientMessageId)
        : undefined,
      instruction: dispatch.runtimeText ?? streamRun.instruction,
      submitted: Boolean(dispatch.submittedAt),
      submittedAt: dispatch.submittedAt,
      takenOver: Boolean(dispatch.takenOverAt),
    };
  };
  // A pump can take over a run that another pump started: Breadboard was
  // restarted, or the dashboard was stopped under memory pressure, while the
  // agent kept working. Everything the turn already showed was saved on its
  // pending answer as it happened. Start from that, or the first new event
  // overwrites the saved notes and the final write empties the tool list —
  // the inline messages vanished exactly when someone came back to check.
  const adoptSavedProgress = () => {
    if (savedProgressAdopted || !streamRun || session.row.conversation_id === null) return;
    savedProgressAdopted = true;
    const clientMessageId = parseRuntimeRunDispatch(streamRun).clientMessageId;
    if (!clientMessageId) return;
    let saved: SavedAssistantProgress | null = null;
    try {
      saved = readSavedAssistantProgress({ conversationId: session.row.conversation_id, clientMessageId });
    } catch {
      return;
    }
    if (!saved) return;
    if (!reasoning.trim() && saved.reasoning) reasoning = saved.reasoning;
    if (narrationSegments.length === 0) narrationSegments.push(...saved.progressNotes);
    const known = new Set(toolCalls.map((call) => String(call.toolCallId)));
    const carried = saved.toolCalls.filter((call) => !known.has(String(call.toolCallId)));
    if (carried.length) toolCalls.unshift(...carried);
    if (saved.toolCalls.length || saved.progressNotes.length) sawTurnOutput = true;
  };
  const checkpointToolCalls = (now = Date.now()) => {
    if (!toolCheckpointDirty || toolCheckpointPending || persisted || !streamRun || session.row.conversation_id === null) return;
    const run = streamRun;
    const conversationId = session.row.conversation_id;
    toolCheckpointDirty = false;
    toolCheckpointPending = true;
    lastToolCheckpointAt = now;
    void withSqliteWrite(db, () => {
      if (persisted || streamRun?.id !== run.id || getRuntimeRun(run.id)?.status !== "active") return;
      persistAssistantProgress({
        conversationId,
        clientMessageId: parseRuntimeRunDispatch(run).clientMessageId ?? "",
        toolCalls,
      });
    }).catch(() => {
      toolCheckpointDirty = true;
    }).finally(() => { toolCheckpointPending = false; });
  };
  let assistantMessageId = activeRunReference().messageId;
  let sawTurnOutput = false;
  let lastArtifactEventId = 0;
  let lastAgentLaunchRequestId = 0;
  let abandonedBeforeDispatch = false;
  // Identity the current upstream subscription is bound to, plus the
  // replacement to adopt when the durable row moves underneath it.
  let boundIdentity = runtimeIdentityKey(session);
  let pendingRebind: AuthorizedRuntimeSession | null = null;
  let sawRuntimeEvent = false;
  let silentStreamTimedOut = false;
  let subscriptionOpenedAt = Date.now();
  let lastRuntimeEventAt = subscriptionOpenedAt;
  // A permission request is answered by a person, so the runtime is expected to
  // say nothing at all until they do. Anything else the runtime sends means the
  // request was resolved and the turn is moving again.
  let awaitingPermission = false;
  // The clarify question this stream last showed, until it is answered or expires.
  let openClarifyRequestId: string | null = null;
  let lastHeartbeatWrittenAt = 0;
  // Progress the turn showed before this pump took it over (see
  // adoptSavedProgress), and the throttle for saving tool rows as they land.
  let savedProgressAdopted = false;
  let toolCheckpointDirty = false;
  let toolCheckpointPending = false;
  let lastToolCheckpointAt = 0;
  // When the connection to the agent first broke during this turn, while the
  // pump is trying to attach again (see subscribeAcrossRebinds).
  let reattachingSince: number | undefined;
  let reattachNoticeShown = false;
  // Breadboard's pre-dispatch decision that this turn needs verified map data.
  // Read off the durable run rather than recomputed here, so the obligation is
  // fixed before the model has written a word of the answer being judged.
  const geographicGroundingRequired = () => {
    streamRun ??= getActiveRuntimeRun(session.row.id);
    if (!streamRun) return false;
    return parseRuntimeRunDispatch(streamRun).geographicGrounding?.required === true;
  };
  const webGroundingRequired = () => {
    streamRun ??= getActiveRuntimeRun(session.row.id);
    if (!streamRun) return false;
    return parseRuntimeRunDispatch(streamRun).webGrounding?.required === true;
  };
  // What the tracked research session, if one ran this turn, actually proved
  // about absence. Read at the end of the turn rather than carried on the run,
  // because the session's gaps are only exhausted by work the turn does.
  // What the tracked pipeline settled, for the evidence panel. Null for every
  // turn that did not run one, which is almost all of them.
  const researchCoverageForTurn = () =>
    session.row.conversation_id === null
      ? undefined
      : (researchCoverageSummary(session.row.conversation_id) ?? undefined);
  // Which skills, connected accounts, automations and Breadboard products this
  // turn actually reached for. The selections are read off the run — they were
  // fixed before dispatch — and the usage from the calls that completed, so a
  // capability the model merely had access to never appears.
  const capabilitiesForTurn = () => {
    streamRun ??= getActiveRuntimeRun(session.row.id);
    return capabilitySummaryForRun({
      runtimeSessionId: session.row.id,
      runId: streamRun?.id,
      selection: streamRun
        ? parseRuntimeRunDispatch(streamRun).capabilities
        : undefined,
      toolCalls,
    });
  };
  // Every runtime agent this answer stands on: the ones this turn queued, plus
  // the one an earlier turn launched whose finished result this turn was
  // dispatched to report. The second kind is recorded on the run at dispatch
  // (see `delegatedAgents` in turn-service) precisely because nothing in this
  // stream would otherwise witness it — a hand-back turn queues no launch and
  // calls no tool.
  const externalAgentsForTurn = (): ExternalAgentCall[] => {
    streamRun ??= getActiveRuntimeRun(session.row.id);
    const carried = streamRun
      ? (parseRuntimeRunDispatch(streamRun).delegatedAgents ?? [])
      : [];
    return [...carried, ...externalAgentCallsForRun(streamRun?.id)];
  };
  const researchExhaustionForTurn = (): ResearchExhaustion => {
    const conversationId = session.row.conversation_id;
    streamRun ??= getActiveRuntimeRun(session.row.id);
    // The obligation was fixed before dispatch. A turn that was told to run the
    // pipeline and then skipped it is exactly the old failure mode, so the gate
    // stays armed with nothing exhausted rather than switching itself off.
    const required =
      streamRun !== null &&
      parseRuntimeRunDispatch(streamRun).researchPipeline?.required === true;
    if (conversationId === null) {
      return { active: required, exhaustedFields: [], stopped: false };
    }
    const state = getResearchState(conversationId);
    if (!state) return { active: required, exhaustedFields: [], stopped: false };
    return {
      active: true,
      exhaustedFields: exhaustedFieldLabels(conversationId),
      stopped: Boolean(state.stopped),
    };
  };
  const missingRequiredArtifact = () => {
    streamRun ??= getActiveRuntimeRun(session.row.id);
    if (!streamRun) return null;
    const dispatch = parseRuntimeRunDispatch(streamRun);
    const requirements = dispatch.requiredArtifacts ?? [];
    const conversationId = session.row.conversation_id;
    const assistantClientMessageId = dispatch.clientMessageId?.trim();
    if (
      requirements.length > 0 &&
      (conversationId === null || !assistantClientMessageId)
    ) {
      return requirements[0];
    }
    return conversationId === null ? null : missingRunArtifact(streamRun, conversationId);
  };
  let gardenGroundingHydrated = false;
  const hydrateGardenGrounding = () => {
    if (gardenGroundingHydrated || !streamRun) return;
    gardenGroundingHydrated = true;
    const grounding = parseRuntimeRunDispatch(streamRun).gardenGrounding;
    if (!grounding?.attempted) return;

    if (grounding.sources.length > 0) {
      const navigator = gardenNavigationResourceFromSources({
        id: `garden-search:${streamRun.id}`,
        query: streamRun.instruction,
        createdAt: streamRun.started_at,
        sources: grounding.sources,
      });
      if (navigator) {
        uiResources.push(...uiResourcesForUserRequest([navigator], streamRun.instruction));
      }
      for (const [index, source] of grounding.sources.entries()) {
        const label = `${source.title} (${source.gardenName})`;
        if (!sources.includes(label)) sources.push(label);
        evidence.push({
          id: `garden-grounding-${streamRun.id}-${index}`,
          kind: "garden",
          title: `Garden source: ${source.title}`,
          location: source.location,
          success: true,
          timestamp: streamRun.started_at,
          details: {
            gardenName: source.gardenName,
            gardenSlug: source.gardenSlug,
            pageSlug: source.pageSlug,
            pageRelPath: source.pageRelPath,
            heading: source.heading,
            sourceFile: source.sourceFile,
            evidenceAnchors: source.evidenceAnchors,
            locations: source.locations,
            lexicalUsed: grounding.lexicalUsed,
            semanticUsed: grounding.semanticUsed,
          },
        });
      }
    } else {
      evidence.push({
        id: `garden-grounding-${streamRun.id}`,
        kind: "garden",
        title: grounding.warning
          ? "Garden retrieval was unavailable"
          : "Garden searched — no relevant sources found",
        success: !grounding.warning,
        timestamp: streamRun.started_at,
        details: {
          resultCount: 0,
          ...(grounding.warning ? { warning: grounding.warning } : {}),
        },
      });
    }
  };
  let dispatchDeadline: ReturnType<typeof setTimeout> | null = null;
  const clearDispatchDeadline = () => {
    if (dispatchDeadline === null) return;
    clearTimeout(dispatchDeadline);
    dispatchDeadline = null;
  };
  const markPumpConnected = () => {
    sink.markConnected();
    // The browser cannot submit the prompt until this frame reaches it. Start
    // the orphan guard here, not while the runtime subscription itself is
    // still cold-starting.
    if (streamRun || dispatchDeadline !== null) return;
    dispatchDeadline = setTimeout(guardSessionPoll(() => {
      dispatchDeadline = null;
      streamRun ??= getActiveRuntimeRun(session.row.id);
      if (!streamRun) {
        abandonedBeforeDispatch = true;
        runtimeSubscription.abort();
      }
    }), PRE_DISPATCH_STREAM_TIMEOUT_MS);
    dispatchDeadline.unref?.();
  };

  // A spent provider allowance: the wait decided for this turn, and whether
  // anything will continue it (a plain chat's recovery queue or a goal).
  let usageLimitWait: UsageLimitWait | undefined;
  const usageLimitContext = () => {
    streamRun ??= getActiveRuntimeRun(session.row.id);
    const dispatch = streamRun ? parseRuntimeRunDispatch(streamRun) : undefined;
    return {
      modelId: dispatch?.modelIdentity?.modelID ?? dispatch?.model?.modelID,
      previousWaits: dispatch?.taskRecovery?.checkpoint?.usageLimit?.waits,
      continues: Boolean(dispatch?.taskRecovery) || (dispatch?.goalMode?.enabled === true && !dispatch.goalMode.readOnly),
    };
  };
  /** Decide the wait and return the sentence the person reads. */
  const usageLimitMessage = (raw: string, meterResetAt?: number | null): string => {
    const context = usageLimitContext();
    const wait = planUsageLimitWait({ modelId: context.modelId, failureText: raw, meterResetAt, previousWaits: context.previousWaits });
    if (!context.continues) {
      usageLimitWait = undefined;
      return usageLimitNotice({ providerLabel: wait.providerLabel, resumeAt: wait.resetAt, resetKnown: wait.resetAt !== undefined, automatic: false });
    }
    usageLimitWait = wait;
    return wait.notice;
  };

  return (async () => {
    let goalContinues = false;
    const emit = (
      event: NormalizedAgentEvent | { type: string; [k: string]: unknown },
      voiceSnapshot?: string,
    ) => {
      if (event.type === "error") {
        const payload = event.payload as { code?: string; message?: string; recoverable?: boolean } | undefined;
        if (payload?.message) failure = { code: payload.code ?? "runtime_error", message: payload.message, recoverable: payload.recoverable };
      }
      // Viewers get command output as an excerpt; the saved answer keeps it all.
      const viewed = event.type === "verification.updated"
        ? { ...event, payload: compactVerificationForTranscript(event.payload) }
        : event;
      if (voiceSnapshot) {
        // This event owns an immutable snapshot of public words. A detached
        // or blocked viewer may need only the last snapshot in this segment.
        sink.emit(() => encoder.encode(encodeSseEvent(viewed)), { voiceSnapshot });
      } else {
        sink.emit(
          encoder.encode(encodeSseEvent(viewed.type === "done" && goalContinues ? { ...viewed, goalContinues: true } : viewed)),
          event.type === "assistant.delta" ? "draft" : undefined,
        );
      }
      // The turn is complete even while the upstream iterator is unwinding.
      // Retire its replay buffer now so a quick spoken follow-up cannot attach
      // to the previous answer. The pump still owns its asynchronous cleanup.
      if (event.type === "done" || event.type === "cancelled") sink.close();
    };
    const promoteNarrationFallback = () => {
      if (!assistantText.trim() && narrationSegments.length) {
        assistantText = narrationSegments[narrationSegments.length - 1];
      }
    };
    // Raw deltas stream to the client as a live draft (Codex-style), but a
    // delta is still ambiguous until the model either starts a tool (making it
    // progress narration) or completes the turn (making it the answer). The
    // client moves a draft into the progress notes when assistant.segment
    // classifies it, and this emits the authoritative answer exactly once at a
    // terminal boundary as replacementText, which replaces whatever draft the
    // client accumulated (including any frames lost to a reconnect).
    const emitStableAnswer = () => {
      if (stableAnswerEmitted) return;
      promoteNarrationFallback();
      stableAnswerEmitted = true;
      // The answer opens as a reply: no "I'd write:" stage direction, no
      // bolded headline sentence, no lone heading on a short answer. Applied
      // here so every surface and every terminal path saves the same text.
      assistantText = tidyAnswerOpening(assistantText);
      // A tool that finished with a limitation (a checker without its model, a
      // fallback source) must not leave the person in the dark: anything the
      // answer did not already say is added as a closing line.
      assistantText = withToolNotices(assistantText, toolNotices);
      // Publish delegation provenance before the text, so a final hand-off
      // sentence enters Thinking immediately instead of flashing as an answer.
      const externalAgents = externalAgentsForTurn();
      if (externalAgents.length) {
        emit({
          type: "verification.updated",
          sessionId: session.hermesSessionId,
          timestamp: new Date().toISOString(),
          payload: assessVerification(assistantText, evidence, {
            geographicGroundingRequired: geographicGroundingRequired(),
            webGroundingRequired: webGroundingAppliesToCompletion(),
            externalAgents,
            researchExhaustion: researchExhaustionForTurn(),
            researchCoverage: researchCoverageForTurn(),
            capabilities: capabilitiesForTurn(),
          }),
        });
      }
      emit({
        type: "assistant.completed",
        sessionId: session.hermesSessionId,
        ...(assistantMessageId ? { messageId: assistantMessageId } : {}),
        timestamp: new Date().toISOString(),
        payload: {
          replacementText: assistantText,
          usage: normalizeChatTokenUsage(tokenUsage),
          ...(uiResources.length ? { uiResources } : {}),
        },
      });
    };
    // A turn dispatched onto a dead runtime session is re-dispatched by
    // startConversationTurn's retry, which rewrites this row's identity. This
    // stream opens before the prompt POST, so that replacement routinely lands
    // after the upstream subscription already exists: without adopting it the
    // pump listens to the abandoned session forever while the answer streams on
    // the new one. The same timer bounds the two ways a turn can otherwise run
    // out of endings — never emitting at all, or emitting and then going quiet
    // — and stamps the heartbeat that proves to every other process that this
    // run still has an owner.
    const supervisor = setInterval(guardSessionPoll(() => {
      const refreshed = persisted ? null : currentRuntimeIdentity(session.row.id);
      const active = activeRunReference();
      const submitted = active.submitted === true;
      // Claim the run for as long as this pump is driving it. Everything else
      // that could take the run over reads this stamp, so a pump that stops
      // beating — because its process died — is the signal that releases the
      // conversation instead of wedging it.
      const now = Date.now();
      if (
        !persisted &&
        streamRun &&
        now - lastHeartbeatWrittenAt >= RUN_HEARTBEAT_INTERVAL_MS
      ) {
        lastHeartbeatWrittenAt = now;
        void queueRuntimeRunHeartbeat(streamRun.id);
      }
      // Tool rows are saved at most every few seconds: a long turn runs
      // hundreds of tools, and rewriting the whole list per tool is waste.
      if (now - lastToolCheckpointAt >= TOOL_CHECKPOINT_INTERVAL_MS) checkpointToolCalls(now);
      const decision = streamSupervisorDecision({
        boundIdentity,
        currentIdentity: refreshed ? runtimeIdentityKey(refreshed) : null,
        sawRuntimeEvent,
        submitted,
        ...streamSupervisorTiming({
          now,
          subscriptionOpenedAt,
          submittedAt: active.submittedAt,
          lastRuntimeEventAt,
        }),
        awaitingPermission,
        takenOver: active.takenOver === true,
        finalized: persisted,
        timedOut: silentStreamTimedOut,
        runAgeMs: streamRun ? now - Date.parse(streamRun.started_at) : undefined,
      });
      if (!decision) return;
      if (decision.kind === "rebind") {
        pendingRebind = refreshed;
        runtimeSubscription.abort();
        return;
      }
      silentStreamTimedOut = true;
      // "Never sent any output" describes only what this pump heard. A pump
      // that took the run over (Breadboard restarted mid-turn) starts deaf, so
      // a turn that had already run tools and drafted an answer for 25 minutes
      // was reported as silent (2026-12-16). Judge by what the turn showed.
      if (decision.kind === "silent_timeout") adoptSavedProgress();
      const partway = decision.kind === "inactivity_timeout" ||
        (decision.kind === "silent_timeout" && sawTurnOutput);
      emit({
        type: "error",
        sessionId: session.hermesSessionId,
        timestamp: new Date().toISOString(),
        payload: {
          code:
            partway
              ? "runtime_stream_stalled"
              : decision.kind === "dispatch_timeout"
                ? "runtime_dispatch_stalled"
                : "runtime_stream_silent",
          message:
            decision.kind === "inactivity_timeout"
              ? "The agent stopped responding partway through this turn. The turn was stopped so you can try again."
              : partway
                ? "The agent lost this turn partway through, after Breadboard restarted or its connection dropped. The turn was stopped so you can try again."
                : decision.kind === "dispatch_timeout"
                  ? "The agent could not be reached to start this turn. The turn was stopped so you can try again."
                  : "The agent accepted this turn but never sent any output. The turn was stopped so you can try again.",
          recoverable: true,
        },
      });
      runtimeSubscription.abort();
    }), STREAM_SUPERVISOR_POLL_MS);
    const emitArtifactEvents = () => {
        if (!streamRun) return;
        for (const artifactEvent of listArtifactEventsAfter({
          runId: streamRun.id,
          afterId: lastArtifactEventId,
        })) {
          lastArtifactEventId = artifactEvent.id;
          emit({
            type: artifactEvent.type,
            sessionId: session.hermesSessionId,
            timestamp: artifactEvent.timestamp,
            payload: {
              eventId: artifactEvent.id,
              artifactId: artifactEvent.artifactId,
              runId: artifactEvent.runId,
              conversationId: artifactEvent.conversationId,
              gardenId: artifactEvent.gardenId,
              assistantMessageId: artifactEvent.assistantMessageId,
              status: artifactEvent.status,
              version: artifactEvent.version,
              metadata: artifactEvent.payload,
            },
          });
        }
      };
      // Drained on the same beat as artifact events. A launch the agent asked
      // for has to reach the browser before the turn ends, because the browser
      // is the only thing that can start it.
      const emitAgentLaunchRequests = () => {
        if (!streamRun) return;
        for (const request of listAgentLaunchRequestsAfter({
          runId: streamRun.id,
          afterId: lastAgentLaunchRequestId,
        })) {
          lastAgentLaunchRequestId = request.id;
          emit({
            type: "agent.launch_requested",
            sessionId: session.hermesSessionId,
            timestamp: request.createdAt,
            payload: {
              requestId: request.requestId,
              workerClientMessageId: request.workerClientMessageId,
              agentId: request.agentId,
              agentName: request.agentName,
              command: request.command,
              brief: request.brief,
              reason: request.reason,
              awaitResult: request.awaitResult,
              requiresApproval: request.requiresApproval,
              ...(request.originClientMessageId
                ? { originClientMessageId: request.originClientMessageId }
                : {}),
              ...(request.startedRun ? { startedRun: request.startedRun } : {}),
            },
          });
        }
      };
      // A successfully queued delegated run is the evidence-gathering action
      // for this parent turn. Its prose is only a handoff, so applying the
      // factual-answer web gate here would replace a valid handoff with the
      // misleading "I couldn't verify" fallback while the worker is running.
      const webGroundingAppliesToCompletion = () =>
        webGroundingRequired() && lastAgentLaunchRequestId === 0;
      const recordCompletedTool = (
        event: CompletedToolEvent,
        audit = true,
      ) => {
        // A reattached stream reports the turn's finished tools again, and a
        // pump that took the run over already carries the saved ones.
        if (toolCalls.some((call) => call.toolCallId === event.payload.toolCallId)) return;
        if (streamRun) {
          associateArtifactToolCall(
            streamRun.id,
            event.payload.toolName,
            event.payload.toolCallId,
          );
        }
        toolCheckpointDirty = true;
        toolCalls.push({
          toolCallId: event.payload.toolCallId,
          toolName: event.payload.toolName,
          success: event.payload.success,
          summary: event.payload.summary,
          ...recoveryOperation(event.payload.toolName, event.payload.details),
          spotifyPlaybackPrepared: event.payload.spotifyPlaybackPrepared,
          ...(event.payload.success ? {} : { failure: recoveryToolFailure(event.payload) }),
          completedAt: event.timestamp,
        });
        for (const resource of event.payload.uiResources ?? []) {
          const existing = uiResources.findIndex(
            (item) =>
              item.id === resource.id ||
              (resource.kind === "garden-search" && item.kind === resource.kind),
          );
          if (existing >= 0) uiResources[existing] = resource;
          else uiResources.push(resource);
        }
        const inferredKind =
          /(?:^|\s)(?:test|lint|typecheck)(?:\s|$)/i.test(
            event.payload.summary ?? "",
          )
            ? "test"
            : evidenceKindForTool(event.payload.toolName);
        evidence.push({
          id: `evidence-${event.payload.toolCallId}`,
          kind: inferredKind,
          title: evidenceTitleForTool(
            event.payload.toolName,
            event.payload.summary,
          ),
          location: event.payload.location,
          success: event.payload.success,
          toolCallId: event.payload.toolCallId,
          timestamp: event.timestamp,
          // The runtime already resolved which pages a search or fetch
          // actually returned. Dropping them here is what made the evidence
          // panel able to say "did 5 searches" without ever naming a source.
          details: {
            ...(event.payload.details ?? {}),
            toolName: event.payload.toolName,
          },
          ...(event.payload.websites?.length
            ? { websites: event.payload.websites }
            : {}),
        });
        if (audit) {
          recordAuditEvent({
            eventType: "tool.completed",
            runtimeSessionId: session.row.id,
            userId: session.row.user_id,
            gardenId: session.row.garden_id,
            payload: {
              toolName: event.payload.toolName,
              success: event.payload.success,
            },
          });
          // Beside the audit record on purpose: both describe a tool the
          // runtime actually reported, not one replayed from the audit log.
          fireToolLifecycleHooks("tool_used", session.row.conversation_id, event.payload);
        }
      };
      const reconcileSuccessfulMemorySaves = () => {
        if (memorySavesReconciled || !streamRun) return;
        memorySavesReconciled = true;
        const saves = listSuccessfulMemorySavesForRun(
          session.row.id,
          streamRun.id,
        );
        const observedSaves = toolCalls.filter(
          (call) =>
            call.success === true &&
            String(call.toolName).toLowerCase() === "save_memory",
        ).length;
        for (const save of saves.slice(observedSaves)) {
          const event: CompletedToolEvent = {
            type: "tool.completed",
            sessionId: session.hermesSessionId,
            timestamp: save.timestamp,
            payload: {
              toolCallId: `memory-audit-${save.auditEventId}`,
              toolName: "save_memory",
              success: true,
              summary: "Memory updated",
            },
          };
          recordCompletedTool(event, false);
          emit(event);
        }
      };
      let productSearchHydrated = false;
      const hydrateProductSearch = () => {
        if (productSearchHydrated || !streamRun) return;
        productSearchHydrated = true;
        const search = parseRuntimeRunDispatch(streamRun).productSearch;
        if (!search) return;
        const event = productSearchTurnEvent(search, session.hermesSessionId, streamRun.id);
        recordCompletedTool(event);
        emit(event);
      };
      const reconcileCompletedTerminalCommands = () => {
        if (terminalCommandsReconciled || !streamRun) return;
        terminalCommandsReconciled = true;
        const commands = listCompletedTerminalCommandsForRun(
          session.row.id,
          streamRun.id,
        );
        const observed = toolCalls.filter(
          (call) =>
            String(call.toolName).toLowerCase() === "terminal_execute_command",
        ).length;
        for (const command of commands.slice(observed)) {
          const event: CompletedToolEvent = {
            type: "tool.completed",
            sessionId: session.hermesSessionId,
            timestamp: command.timestamp,
            payload: {
              toolCallId: `terminal-audit-${command.auditEventId}`,
              toolName: "terminal_execute_command",
              success: command.success,
              summary: command.commandFamily ?? "Terminal command",
            },
          };
          recordCompletedTool(event, false);
          emit(event);
        }
      };
      const finalize = (status: string) => {
        if (persisted) return;
        if (lostRunOwnership || (streamRun && getActiveRuntimeRun(session.row.id)?.id !== streamRun.id)) {
          lostRunOwnership = true;
          return;
        }
        // A pump that ends a run it took over without hearing a single event
        // still owes the answer everything the turn already showed.
        adoptSavedProgress();
        persisted = true;
        finalStatus = status;
        setRuntimeStatus(session.row.id, status);
        // Keep persistence byte-for-byte aligned with the one stable answer the
        // client receives, including the answerless/interrupted fallback.
        promoteNarrationFallback();
        // A usage limit reported by a path the event loop did not see (a lost
        // stream, a dispatch error) still gets the same notice and wait, from
        // the failure text alone.
        if (status !== "idle" && status !== "aborted" && failure && isUsageLimitFailure(failure)) {
          if (!isUsageLimitNotice(failure.message) || (usageLimitWait && usageLimitWait.notice !== failure.message)) {
            failure = { ...failure, message: usageLimitMessage(failure.message) };
          }
        } else {
          usageLimitWait = undefined;
        }
        // An unmet web obligation is carried by the verification summary
        // below, never by rewriting the answer. See `reportWebGrounding`.
        // Read from the launch store rather than from what the stream managed
        // to emit: a delegation the agent asked for in its last breath belongs
        // in this answer's provenance even if the client never saw the event.
        const verification = assessVerification(assistantText, evidence, {
          usedFallback: status === "idle" && usedFallback,
          answerModel: status === "idle" ? answerModel : null,
          geographicGroundingRequired: geographicGroundingRequired(),
          webGroundingRequired: webGroundingAppliesToCompletion(),
          externalAgents: externalAgentsForTurn(),
          researchExhaustion: researchExhaustionForTurn(),
          researchCoverage: researchCoverageForTurn(),
          capabilities: capabilitiesForTurn(),
        });
        if (status !== "idle") {
          emit({ type: "verification.updated", sessionId: session.hermesSessionId,
            timestamp: new Date().toISOString(), payload: verification });
        }
        try {
          persistAssistantOnce(
            session,
            assistantText,
            sources,
            toolCalls,
            narrationSegments,
            verification,
            status,
            uiResources,
            tokenUsage,
            reasoning,
            failure,
            readerClarityMetadata,
          );
        } catch {
          // Do not strand the canonical placeholder in `pending` if final
          // persistence fails. A later explicit retry can safely reuse the
          // same client id; if completion committed before an unrelated error,
          // this is an idempotent no-op.
          if (session.row.conversation_id !== null) {
            try {
              const activeRun = getActiveRuntimeRun(session.row.id);
              const clientMessageId = activeRun
                ? parseRuntimeRunDispatch(activeRun).clientMessageId
                : undefined;
              if (clientMessageId) {
                failAssistantMessage({
                  conversationId: session.row.conversation_id,
                  clientMessageId,
                  status: status === "aborted" ? "aborted" : "failed",
                  content: assistantText,
                  error: "assistant_persistence_failed",
                  metadata: {
                    ...(reasoning ? { reasoning } : {}),
                    ...(narrationSegments.length
                      ? { progressNotes: narrationSegments }
                      : {}),
                    ...(uiResources.length ? { uiResources } : {}),
                  },
                });
              }
            } catch {
              // The audit below is the final recovery path if SQLite itself is
              // unavailable. Never hide the original stream outcome.
            }
          }
          recordAuditEvent({
            eventType: "conversation.persistence_failed",
            runtimeSessionId: session.row.id,
            userId: session.row.user_id,
            gardenId: session.row.garden_id,
            payload: { status },
          });
        }
        // Goal's accounting belongs at the same boundary as the upstream Stop
        // hook: a dispatched turn has actually ended and its result is now
        // durable. Completion preserves its status while still recording the
        // final turn's usage; repeated terminal events cannot charge it twice.
        if (session.row.conversation_id !== null && streamRun) {
          const goalMode = parseRuntimeRunDispatch(streamRun).goalMode;
          if (goalMode?.enabled && !goalMode.readOnly) {
            const conversation = db
              .prepare("SELECT public_id FROM conversations WHERE id = ?")
              .get(session.row.conversation_id) as { public_id: string } | undefined;
            // The turn that starts a goal dispatches without an id, because the
            // model writes the objective during it. Reading the state back here
            // is what lets that first turn be accounted like every other one;
            // when the goal was already running the dispatched id still wins,
            // so a goal replaced mid-conversation cannot inherit its counters.
            const goalId =
              goalMode.goalId ??
              (conversation?.public_id
                ? readGoalModeState(conversation.public_id)?.goal_id ?? null
                : null);
            if (conversation?.public_id && goalId) {
              try {
                const accounted = accountGoalModeTurn({
                  conversationPublicId: conversation.public_id,
                  goalId,
                  startedAt: streamRun.started_at,
                  runId: streamRun.id,
                  tokensUsed: goalTokensForUsage(tokenUsage),
                  automatic: goalMode.automatic,
                  toolCalls: toolCalls.length,
                  failureCode: failure?.code,
                  failureMessage: failure?.message,
                  ...(usageLimitWait ? { usageLimitResumeAt: usageLimitWait.resumeAt } : {}),
                  outcome: status === "idle" ? "completed" : status === "aborted" ? "cancelled" : usageLimitWait ? "usage_limited" : "error",
                });
                if (usageLimitWait && accounted?.goal_id === goalId && accounted.status === "usage_limited") {
                  recordGoalUsageLimitWait(streamRun.id, goalId, usageLimitWait);
                }
                goalContinues = accounted?.goal_id === goalId && goalCanContinue(accounted);
              } catch {
                recordAuditEvent({
                  eventType: "goal_mode.accounting_failed",
                  runtimeSessionId: session.row.id,
                  userId: session.row.user_id,
                  gardenId: session.row.garden_id,
                  payload: { runId: streamRun.id },
                });
              }
            }
          }
        }
        if (streamRun && parseRuntimeRunDispatch(streamRun).taskRecovery) {
          try {
            const lineage = [streamRun.id, ...(parseRuntimeRunDispatch(streamRun).taskRecovery?.previousRunIds ?? [])];
            const artifacts = [...new Set(lineage.flatMap(runId => listArtifactEventsAfter({ runId, afterId: 0 }))
              .filter(event => event.status === "ready")
              .map(event => `${event.artifactId}:${event.version}`))].sort();
            recordTaskRecoveryOutcome({ runId: streamRun.id, status, failure, tools: toolCalls, artifacts, usageLimitWait });
          } catch {
            // Recovery bookkeeping must not leave the original runtime active.
            recordAuditEvent({ eventType: "task.recovery_accounting_failed",
              runtimeSessionId: session.row.id, payload: { runId: streamRun.id } });
          }
        }
        finishActiveRuntimeRun(
          session.row.id,
          status === "idle"
            ? "completed"
            : status === "aborted"
              ? "cancelled"
              : "error",
        );
        // The LoopX tick runs here, after the turn is persisted and before the
        // capability decision is revoked, so it can see what this turn was
        // authorized to do. It never blocks completion.
        scheduleLoopxTickForConversation({
          conversationId: session.row.conversation_id,
          runtimeSessionId: session.row.id,
          outcome:
            status === "idle"
              ? "completed"
              : status === "aborted"
                ? "cancelled"
                : "error",
          toolNames: toolCalls.map((call) => String(call.toolName)),
        });
        // Detached mem0 fact extraction over the finished exchange. Opt-in,
        // proposes candidates only, and never blocks the stream.
        scheduleDurableExtractionForConversation({
          conversationId: session.row.conversation_id,
          runtimeSessionId: session.row.id,
          activeGardenId: session.row.cluster_id,
          outcome:
            status === "idle"
              ? "completed"
              : status === "aborted"
                ? "cancelled"
                : "error",
        });
        // The consolidated profile is a separate, lower-trust memory layer.
        // Refresh it after every completed turn, outside the response path,
        // while keeping the evidence sent to the model hard-bounded.
        scheduleMemoryProfileSynthesisForConversation({
          conversationId: session.row.conversation_id,
          outcome:
            status === "idle"
              ? "completed"
              : status === "aborted"
                ? "cancelled"
                : "error",
        });
        const revocationReason =
          status === "idle"
            ? "completed"
            : status === "aborted"
              ? "cancelled"
              : "abandoned";
        if (revokeCapabilityDecision(session.row.id, revocationReason)) {
          recordAuditEvent({
            eventType: "capability.revoked",
            runtimeSessionId: session.row.id,
            userId: session.row.user_id,
            gardenId: session.row.garden_id,
            payload: { reason: revocationReason, restoredMode: "knowledge" },
          });
          const restoredDecision = leastPrivilegeDecision(session.activeDirectory);
          void runtime
            .applyCapabilityDecision({
              externalSessionId: session.externalSessionId,
              liveSessionId: session.liveSessionId,
              workspaceKey: session.workspaceKey,
              directory: session.activeDirectory,
              decision: restoredDecision,
            })
            .catch(() => {
              recordAuditEvent({
                eventType: "capability.runtime_restore_failed",
                runtimeSessionId: session.row.id,
                userId: session.row.user_id,
                gardenId: session.row.garden_id,
              });
            });
        }
      };

    // Presents the upstream as one uninterrupted event sequence even when the
    // turn moves to a replacement runtime session partway through. Consumers
    // below stay unaware of the switch; accumulated answer text and tool
    // evidence carry across because the abandoned session contributed none.
    async function* subscribeAcrossRebinds() {
      let reattachAttempts = 0;
      while (true) {
        const attachedAt = Date.now();
        try {
          yield* runtime.streamSession(
            {
              externalSessionId: session.externalSessionId,
              liveSessionId: session.liveSessionId,
              workspaceKey: session.workspaceKey,
              directory: session.activeDirectory,
              ...activeRunReference(),
              resolveActiveTurn: activeRunReference,
            },
            runtimeSubscription.signal,
            markPumpConnected,
          );
        } catch (error) {
          if (supervisionFailure) throw supervisionFailure;
          // An abort raised to hand over to the replacement is control flow,
          // not failure.
          if (!pendingRebind) {
            // The agent answering since the last attempt ends that outage.
            if (lastRuntimeEventAt > attachedAt) {
              reattachingSince = undefined;
              reattachAttempts = 0;
            }
            const decision = streamReattachDecision({
              ownAbort: runtimeSubscription.signal.aborted,
              supervisorTimedOut: silentStreamTimedOut,
              persisted,
              runActive: Boolean(streamRun && getRuntimeRun(streamRun.id)?.status === "active"),
              submitted: activeRunReference().submitted === true,
              resourceFailure: Boolean(runtimeStartupResourceFailure(error)),
              outageStartedAt: reattachingSince,
              attempts: reattachAttempts,
              now: Date.now(),
            });
            // Anything else is a real stream error.
            if (!decision.reattach) throw error;
            if (reattachingSince === undefined) {
              recordAuditEvent({
                eventType: "session.stream_reattaching",
                runtimeSessionId: session.row.id,
                userId: session.row.user_id,
                gardenId: session.row.garden_id,
                payload: {
                  runId: streamRun?.id,
                  reason: error instanceof Error ? error.name : typeof error,
                },
              });
            }
            reattachingSince = decision.outageStartedAt;
            reattachAttempts += 1;
            // Shown straight to viewers, never yielded as a runtime event:
            // the inactivity limit must keep counting while nothing arrives.
            if (!reattachNoticeShown) {
              reattachNoticeShown = true;
              emit({
                type: "reasoning.status",
                sessionId: session.hermesSessionId,
                timestamp: new Date().toISOString(),
                // Label only: a detail would replace the Thinking text the
                // viewer already has.
                payload: { label: "Reconnecting to the agent" },
              });
            }
            const waitSignal = runtimeSubscription.signal;
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, decision.delayMs);
              timer.unref?.();
              waitSignal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
            });
            // Stop, a supervisor timeout or a rebind landed during the wait.
            if (supervisionFailure) throw supervisionFailure;
            if (silentStreamTimedOut || persisted) return;
            if (!pendingRebind) {
              // Its in-memory identity may not have survived a restart.
              const refreshed = currentRuntimeIdentity(session.row.id);
              if (refreshed) {
                session = refreshed;
                boundIdentity = runtimeIdentityKey(session);
                runtime = getAgentRuntimeByKind(session.runtimeKind);
              }
              runtimeSubscription = new AbortController();
              continue;
            }
          }
        }
        if (supervisionFailure) throw supervisionFailure;
        if (!pendingRebind) return;
        session = pendingRebind;
        pendingRebind = null;
        boundIdentity = runtimeIdentityKey(session);
        runtime = getAgentRuntimeByKind(session.runtimeKind);
        runtimeSubscription = new AbortController();
        subscriptionOpenedAt = Date.now();
        lastRuntimeEventAt = subscriptionOpenedAt;
        sawRuntimeEvent = false;
        awaitingPermission = false;
        recordAuditEvent({
          eventType: "session.stream_rebound",
          runtimeSessionId: session.row.id,
          userId: session.row.user_id,
          gardenId: session.row.garden_id,
          payload: { externalSessionId: session.externalSessionId },
        });
      }
    }

    try {
        hydrateGardenGrounding();
        hydrateProductSearch();
        // Replays lifecycle events already committed before the browser managed
        // to attach, making refresh/reconnect deterministic and idempotent.
        emitArtifactEvents();
        emitAgentLaunchRequests();
        for await (const event of subscribeAcrossRebinds()) {
          if (supervisionFailure) throw supervisionFailure;
          sawRuntimeEvent = true;
          lastRuntimeEventAt = Date.now();
          // A spent allowance is reported the same way for every provider, with
          // the time Breadboard continues. The provider's meter is read here,
          // before the error is shown, because the finalizer cannot wait for it.
          if (event.type === "error") {
            const payload = event.payload as { code?: string; message?: string };
            if (typeof payload.message === "string" && !isUsageLimitNotice(payload.message) && isUsageLimitFailure(payload)) {
              const provider = usageLimitProvider(usageLimitContext().modelId, payload.message);
              const reading = await readUsageLimitMeter(provider.id);
              payload.message = usageLimitMessage(payload.message, reading.resetAt);
            }
          }
          // A question answered elsewhere (the notification, another window)
          // is closed. A reopened chat replays the runtime's buffered events,
          // and that replay must not show the answered question again.
          if (
            event.type === "clarify.requested" &&
            isQuestionResolved(db, session.row.id, event.payload.requestId)
          ) {
            continue;
          }
          // While this view still shows a question, the runtime speaking again
          // means it got an answer; if that answer came from another surface,
          // tell the client so its card closes instead of asking twice.
          if (
            openClarifyRequestId &&
            event.type !== "clarify.requested" &&
            isQuestionResolved(db, session.row.id, openClarifyRequestId)
          ) {
            emit({
              type: "clarify.answered",
              sessionId: session.hermesSessionId,
              timestamp: new Date().toISOString(),
              payload: { requestId: openClarifyRequestId },
            });
            openClarifyRequestId = null;
          }
          if (event.type === "clarify.requested") {
            openClarifyRequestId = event.payload.requestId;
          } else if (
            event.type === "clarify.expired" &&
            event.payload.requestId === openClarifyRequestId
          ) {
            openClarifyRequestId = null;
          }
          // Only the request itself may leave the turn waiting: once the
          // runtime speaks again the decision has landed, one way or the other.
          // A clarify question is the same kind of silence: the model is
          // blocked on a person, not stuck.
          awaitingPermission =
            event.type === "permission.requested" ||
            event.type === "clarify.requested";
          if (!streamRun) {
            const active = activeRunReference();
            assistantMessageId ??= active.messageId;
          }
          hydrateGardenGrounding();
          hydrateProductSearch();
          if (streamRun) clearDispatchDeadline();

          // Events received before the message POST has created its run belong
          // to the previous turn. Dropping them prevents an edit/new send from
          // completing empty while its real generation continues orphaned.
          if (!streamRun) continue;
          adoptSavedProgress();

          // Keep the label and text durable before the event reaches viewers.
          // A reasoning detail uses the same checkpoint for both fields below.
          const matchesAssistant = !("messageId" in event) || !event.messageId ||
            !assistantMessageId || event.messageId === assistantMessageId;
          const thinkingDetail = event.type === "reasoning.status" && Boolean(event.payload.detail);
          if (session.row.conversation_id && matchesAssistant && !thinkingDetail &&
            ["permission.requested", "clarify.requested", "tool.started",
              "tool.completed", "reasoning.status", "assistant.usage"].includes(event.type) &&
            getRuntimeRun(streamRun.id)?.status === "active") {
            const label = event.type === "permission.requested" ? "Waiting for permission"
              : event.type === "clarify.requested" ? "Waiting for your answer"
              : event.type === "tool.started" ? (event.payload.toolName === "attachment_image" ? "Reading image"
                : /search|extract/.test(event.payload.toolName) ? "Searching" : "Using tools")
              : event.type === "tool.completed" ? "Waiting for model response"
              : event.type === "reasoning.status" ? event.payload.label : undefined;
            const usage = event.type === "assistant.usage"
              ? normalizeChatTokenUsage(event.payload.usage) : null;
            if (label || usage) {
              db.prepare(`UPDATE conversation_messages SET
                metadata=json_patch(COALESCE((SELECT metadata FROM conversation_message_reads WHERE id=conversation_messages.id), '{}'), ?),
                token_usage=COALESCE(?, token_usage), updated_at=datetime('now')
                WHERE conversation_id=? AND client_message_id=? AND role='assistant' AND status='pending'`)
                .run(JSON.stringify(label ? { activityLabel: label } : {}),
                  usage ? JSON.stringify(usage) : null, session.row.conversation_id,
                  parseRuntimeRunDispatch(streamRun).clientMessageId ?? "");
            }
          }
          let forwardEvent = true;
          if (event.type === "assistant.delta") {
            if (
              assistantMessageId &&
              event.messageId &&
              event.messageId !== assistantMessageId
            ) {
              continue;
            }
            assistantMessageId ??= event.messageId;
            assistantText += event.payload.text;
            sawTurnOutput = sawTurnOutput || event.payload.text.length > 0;
            // Forward the delta so the user sees an intermediate answer while
            // the turn runs. It is a provisional draft: if a tool follows, the
            // upcoming assistant.segment moves it into the progress notes;
            // otherwise emitStableAnswer replaces it with the final response.
            // With intermediate responses off, hold it until that moment.
            if (streamIntermediateResponses) {
              (event as { seq?: number }).seq = ++deltaSequence;
            } else {
              forwardEvent = false;
            }
            // Speech can consume public words as they arrive. Keep this on a
            // separate channel: the chat bubble still waits for classification,
            // and private reasoning never enters the speech stream. A segment
            // index lets playback continue after tools without repeating prose.
            // The dispatch deadline can discover a new run before the first
            // upstream event. Bind that snapshot on demand as well.
            if (voiceStatus === undefined) activeRunReference();
            if (voiceStatus?.get(streamRun.id)) {
              emit({
                type: "assistant.voice.delta",
                sessionId: event.sessionId,
                messageId: event.messageId,
                timestamp: event.timestamp,
                payload: { text: assistantText, segment: narrationSegments.length },
              }, JSON.stringify([streamRun.id, event.sessionId, event.messageId, narrationSegments.length]));
            }
          } else if (event.type === "assistant.segment") {
            if (
              assistantMessageId &&
              event.messageId &&
              event.messageId !== assistantMessageId
            ) {
              continue;
            }
            // The buffer so far is tool-call narration, not the answer. The
            // segment itself is forwarded only after that classification, so
            // clients can present it as a permanent progress note without ever
            // drawing it in the answer bubble first.
            event.payload.progressIndex = narrationSegments.length;
            // Surfaces that cannot read the account switch themselves (the
            // Quartz reader) learn from the event whether to draw it inline.
            (event.payload as { inline?: boolean }).inline = streamIntermediateResponses;
            if (event.payload.streamed) {
              const sealed = assistantText.trim()
                ? assistantText
                : event.payload.text;
              if (sealed.trim()) narrationSegments.push(sealed);
              assistantText = "";
            } else if (event.payload.text.trim()) {
              narrationSegments.push(event.payload.text);
            }
            sawTurnOutput = true;
          } else if (event.type === "reasoning.status") {
            if (event.payload.detail) {
              event.payload.detailOffset = reasoning.length;
              reasoning = event.payload.detailMode === "replace"
                ? event.payload.detail
                : reasoning + event.payload.detail;
            }
          } else if (event.type === "assistant.usage") {
            if (!event.messageId || !assistantMessageId || event.messageId === assistantMessageId) {
              tokenUsage = event.payload.usage;
              event.payload.usage = normalizeChatTokenUsage(tokenUsage);
              const dispatch = streamRun ? parseRuntimeRunDispatch(streamRun) : null;
              if (streamRun && dispatch?.goalMode?.enabled && !dispatch.goalMode.readOnly && dispatch.conversationPublicId) {
                const before = readGoalModeState(dispatch.conversationPublicId);
                if (before && (before.status === "active" || before.status === "budget_limited")) {
                  const progress = accountGoalModeTurn({ conversationPublicId: dispatch.conversationPublicId,
                    goalId: dispatch.goalMode.goalId ?? before.goal_id, runId: streamRun.id,
                    startedAt: streamRun.started_at, tokensUsed: goalTokensForUsage(tokenUsage), finished: false });
                  if (before.status === "active" && progress?.status === "budget_limited") {
                    try { await getAgentRuntimeByKind(session.runtimeKind).steerRun({
                      externalSessionId: session.externalSessionId, liveSessionId: session.liveSessionId,
                      workspaceKey: session.workspaceKey, directory: session.activeDirectory,
                      messageId: dispatch.clientMessageId, clientRequestId: `goal-budget:${progress.goal_id}`,
                      agentName: session.row.agent_name,
                      text: goalModeSection(progress),
                    }); } catch {
                      // The runtime may already be idle when final usage arrives.
                      // The persisted budget boundary still prevents another turn.
                      recordAuditEvent({ eventType: "goal_mode.budget_steer_failed",
                        runtimeSessionId: session.row.id, payload: { runId: streamRun.id } });
                    }
                  }
                }
              }
            } else continue;
          } else if (event.type === "assistant.completed") {
            if (
              !sawTurnOutput ||
              (assistantMessageId &&
                event.messageId &&
                event.messageId !== assistantMessageId)
            ) {
              continue;
            }
            usedFallback = event.payload.usedFallback === true;
            answerModel = typeof event.payload.answerModel === "string" ? event.payload.answerModel : undefined;
            if (typeof event.payload.text === "string") {
              assistantText = event.payload.text;
            }
            if (normalizeChatTokenUsage(event.payload.usage)) tokenUsage = event.payload.usage;
            // Completion metadata is emitted together with the stable answer
            // at the terminal status below. Forwarding it here would let the
            // browser settle before the response text is committed.
            forwardEvent = false;
          } else if (event.type === "tool.started") {
            sawTurnOutput = true;
            fireToolLifecycleHooks("tool_started", session.row.conversation_id, event.payload);
            recordAuditEvent({
              eventType: "tool.requested",
              runtimeSessionId: session.row.id,
              userId: session.row.user_id,
              gardenId: session.row.garden_id,
              payload: {
                toolName: event.payload.toolName,
                toolCallId: event.payload.toolCallId,
              },
            });
          } else if (event.type === "tool.completed") {
            for (const notice of toolResultNotices(event.payload.details?.result)) {
              if (!toolNotices.includes(notice)) toolNotices.push(notice);
            }
            event.payload.uiResources = uiResourcesForUserRequest(
              event.payload.uiResources,
              streamRun.instruction,
            );
            recordCompletedTool(event);
          } else if (event.type === "permission.requested") {
            // Answerable from a notification, so a turn nobody is watching
            // does not just wait out its card.
            recordApprovalNotification(db, {
              runtimeSessionId: session.row.id,
              runId: streamRun.id,
              requestId: event.payload.requestId,
              description: event.payload.description,
              command: event.payload.command,
              allowSession: event.payload.allowSession,
            });
            recordAuditEvent({
              eventType: "permission.requested",
              runtimeSessionId: session.row.id,
              userId: session.row.user_id,
              gardenId: session.row.garden_id,
              payload: {
                requestId: event.payload.requestId,
                permission: event.payload.permission,
              },
            });
          } else if (event.type === "clarify.requested") {
            recordQuestionNotification(db, {
              runtimeSessionId: session.row.id,
              runId: streamRun.id,
              ...event.payload,
            });
            recordAuditEvent({
              eventType: "clarify.requested",
              runtimeSessionId: session.row.id,
              userId: session.row.user_id,
              gardenId: session.row.garden_id,
              payload: {
                requestId: event.payload.requestId,
                choiceCount: event.payload.choices.length,
              },
            });
          } else if (event.type === "clarify.expired") {
            resolveQuestionNotification(db, session.row.id, event.payload.requestId);
          }
          if (
            event.type === "session.status" &&
            event.payload.status === "idle"
          ) {
            reconcileSuccessfulMemorySaves();
            reconcileCompletedTerminalCommands();
            if (sawTurnOutput) {
              // Tool completion and artifact persistence are synchronous, so a
              // required product must be durable before Hermes declares idle.
              // Replaying narration after a restart, or a model claiming it is
              // done without calling the publisher, must fail closed here.
              emitArtifactEvents();
              const missingArtifact = missingRequiredArtifact();
              if (missingArtifact) {
                assistantText =
                  missingArtifact.sourceSkill === "office"
                    ? "The requested Office file was not published as an artifact before this turn ended."
                    : "The required visualizer was not published before this turn ended.";
                emitStableAnswer();
                emit({
                  type: "error",
                  sessionId: session.hermesSessionId,
                  timestamp: new Date().toISOString(),
                  payload: {
                    code: "required_artifact_missing",
                    message: assistantText,
                    recoverable: true,
                  },
                });
                emit({
                  type: "session.status",
                  sessionId: session.hermesSessionId,
                  timestamp: new Date().toISOString(),
                  payload: { status: "failed" },
                });
                recordAuditEvent({
                  eventType: "artifact.required_missing",
                  runtimeSessionId: session.row.id,
                  userId: session.row.user_id,
                  gardenId: session.row.garden_id,
                  payload: {
                    runId: streamRun?.id,
                    kind: missingArtifact.kind,
                    rendererId: missingArtifact.rendererId,
                    sourceSkill: missingArtifact.sourceSkill,
                  },
                });
                finalize("failed");
                emit({ type: "done" });
                break;
              }
            }
          }
          if (event.type === "session.status" && event.payload.status === "idle" && sawTurnOutput && isBareProviderError(assistantText)) {
            emit({
              type: "error", sessionId: session.hermesSessionId,
              timestamp: new Date().toISOString(),
              payload: { code: "provider_error", message: assistantText.trim(), recoverable: true },
            });
            event.payload.status = "failed";
          }
          if (event.type === "session.status" && event.payload.status === "idle" && sawTurnOutput) {
            // Finish the owned answer before publishing terminal idle.
            forwardEvent = false;
            promoteNarrationFallback();
            if (getRuntimeRun(streamRun.id)?.status !== "active") {
              lostRunOwnership = true;
              return;
            }
          }
          if (
            event.type === "session.status" &&
            (event.payload.status === "aborted" || event.payload.status === "failed")
          ) {
            emitStableAnswer();
          }
          if (
            session.row.conversation_id &&
            (event.type === "assistant.segment" ||
              (event.type === "reasoning.status" && event.payload.detail))
          ) {
            const run = streamRun;
            const conversationId = session.row.conversation_id;
            await withSqliteWrite(db, () => {
              if (getRuntimeRun(run.id)?.status !== "active") return;
              persistAssistantProgress({
                conversationId,
                clientMessageId: parseRuntimeRunDispatch(run).clientMessageId ?? "",
                ...(event.type === "reasoning.status"
                  ? { reasoning, activityLabel: matchesAssistant && event.payload.label ? event.payload.label : undefined }
                  : { progressNotes: narrationSegments }),
              });
            });
          }
          if (forwardEvent) emit(event);
          emitArtifactEvents();
          emitAgentLaunchRequests();

          if (event.type === "session.status") {
            if (event.payload.status === "idle") {
              // A just-opened session subscription can receive the previous
              // turn's terminal idle event. It is not completion for this run
              // until the run has emitted answer text or tool activity.
              if (!sawTurnOutput) continue;
              // Whatever this turn left on disk becomes a card now: before the
              // stream closes, so the cards arrive with the answer, and before
              // the capability decision is revoked below.
              if (streamRun) {
                await publishProducedFilesForTurn({
                  session,
                  runId: streamRun.id,
                  clientMessageId: parseRuntimeRunDispatch(streamRun).clientMessageId ?? null,
                });
                if (getRuntimeRun(streamRun.id)?.status !== "active") {
                  lostRunOwnership = true;
                  return;
                }
              }
              emitArtifactEvents();
              // Last chance: after this the stream closes, and an unemitted
              // launch would be a run the agent believes it started.
              emitAgentLaunchRequests();
              assistantText = appendWeatherToolDisplays(assistantText, evidence);
              // Garden answers that fail the readability check get one
              // gap-filling revision by the model that wrote them, before the
              // stable answer is revealed and saved. Any failure keeps the
              // original text (see reader-clarity.ts).
              if (session.row.surface === "garden_chat" && session.row.conversation_id !== null && assistantText.trim()) {
                const turn = readerClarityTurn(session.row.conversation_id, db);
                const dispatch = streamRun ? parseRuntimeRunDispatch(streamRun) : undefined;
                const result = await reviseForReader({
                  answer: assistantText,
                  question: turn.question,
                  context: turn.context,
                  model: answerModel ?? dispatch?.modelIdentity?.modelID ?? dispatch?.model?.modelID,
                  userId: session.row.user_id,
                });
                if (result.findings.length) {
                  readerClarityMetadata = {
                    revised: result.revised,
                    findings: result.findings,
                    ...(result.reason ? { reason: result.reason } : {}),
                    ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
                    ...(result.gaps?.length ? { gaps: result.gaps } : {}),
                  };
                }
                if (result.revised) assistantText = result.text;
                if (streamRun && getRuntimeRun(streamRun.id)?.status !== "active") {
                  lostRunOwnership = true;
                  return;
                }
              }
              emitStableAnswer();
              emit(event);
              // The answer is never rewritten here any more. An unmet web
              // obligation is reported through the verification summary
              // emitted immediately below, which the evidence panel renders;
              // substituting a refusal deleted correct answers whenever the
              // pre-dispatch classifier misread the request. See
              // `reportWebGrounding` in evidence.ts.
              emit({
                type: "verification.updated",
                sessionId: session.hermesSessionId,
                timestamp: new Date().toISOString(),
                payload: assessVerification(assistantText, evidence, {
                  answerModel,
                  usedFallback,
                  geographicGroundingRequired: geographicGroundingRequired(),
                  webGroundingRequired: webGroundingAppliesToCompletion(),
                  externalAgents: externalAgentsForTurn(),
                  researchExhaustion: researchExhaustionForTurn(),
                  researchCoverage: researchCoverageForTurn(),
                  capabilities: capabilitiesForTurn(),
                }),
              });
              finalize("idle");
              emit({ type: "done" });
              break;
            }
            if (
              event.payload.status === "aborted" ||
              event.payload.status === "failed"
            ) {
              emitStableAnswer();
              finalize(event.payload.status);
              emit({ type: event.payload.status === "aborted" ? "cancelled" : "done" });
              break;
            }
          }
        }
      } catch (error) {
        if (abandonedBeforeDispatch) return;
        finalStatus = "failed";
        emitStableAnswer();
        const resourceFailure = runtimeStartupResourceFailure(error);
        // The supervisor already told the viewer why it stopped the turn; the
        // abort it raised to do so must not replace that with its own text.
        if (!silentStreamTimedOut) emit({
          type: "error",
          sessionId: session.hermesSessionId,
          timestamp: new Date().toISOString(),
          payload: {
            code: resourceFailure?.code ?? (reattachingSince !== undefined || isConnectionAbort(error)
              ? "runtime_connection_lost" : "stream_error"),
            message:
              resourceFailure?.message ?? (isConnectionAbort(error)
                ? STREAM_CONNECTION_LOST_MESSAGE
                : explainFailure(error, "The answer stream failed.")),
            recoverable: !resourceFailure,
          },
        });
        recordAuditEvent({
          eventType: "error",
          runtimeSessionId: session.row.id,
          userId: session.row.user_id,
          gardenId: session.row.garden_id,
          payload: { stage: "event_stream" },
        });
      } finally {
        clearDispatchDeadline();
        clearInterval(supervisor);
        if (abandonedBeforeDispatch || lostRunOwnership || (supervisionFailure && !streamRun)) {
          sink.close();
          return;
        }
        recordAuditEvent({
          eventType:
            finalStatus === "aborted"
              ? "session.cancelled"
              : finalStatus === "failed"
                ? "message.failed"
                : "message.completed",
          runtimeSessionId: session.row.id,
          userId: session.row.user_id,
          gardenId: session.row.garden_id,
          payload: {
            characterCount: assistantText.length,
            toolCalls: toolCalls.length,
          },
        });
        finalize(finalStatus);
        sink.close();
        if (session.row.conversation_id !== null && streamRun &&
            parseRuntimeRunDispatch(streamRun).goalMode?.enabled) {
          scheduleGoalContinuation(session.row.conversation_id, streamRun.id);
        } else if (session.row.conversation_id !== null && streamRun) {
          scheduleTaskRecovery(session.row.conversation_id, streamRun.id);
        }
      }
    })();
}

function sessionEventPump(session: AuthorizedRuntimeSession) {
  return acquireDetachedEventPump(
    `hermes:${session.row.id}`,
    (sink) => driveSessionEventPump(session, sink),
  );
}

/**
 * Start (or reuse) the server-owned pump for a runtime session without attaching
 * a viewer. Turns dispatched without a browser — a scheduled chat, for instance —
 * still need their assistant output consumed, verified, and persisted.
 */
/**
 * Tell the user's tool hooks that a tool started or finished. Loaded lazily and
 * never awaited: a hook is automation beside the turn and must not be able to
 * slow or fail the stream that is carrying the answer.
 */
function fireToolLifecycleHooks(
  event: "tool_started" | "tool_used",
  conversationId: number | null,
  payload: { toolName?: unknown; toolCallId?: unknown },
): void {
  if (conversationId === null) return;
  const toolName = String(payload.toolName ?? "");
  const toolCallId = String(payload.toolCallId ?? "");
  if (!toolName || !toolCallId) return;
  void import("../hooks/lifecycle.ts")
    .then(({ fireLifecycleHooks }) =>
      fireLifecycleHooks({
        event,
        conversationId,
        occurrenceId: toolCallId,
        matchText: toolName,
        detail: { tool: { name: toolName, callId: toolCallId } },
      }),
    )
    .catch((error) => {
      console.error("[hooks] tool hook loader failed", error);
    });
}

export function startSessionEventPump(session: AuthorizedRuntimeSession): void {
  sessionEventPump(session);
}

/** Join the same detached pump a scheduled worker started, until its turn ends. */
export function waitForSessionEventPump(
  session: AuthorizedRuntimeSession,
): Promise<void> {
  return sessionEventPump(session).settled();
}

/**
 * Attach an SSE viewer to a server-owned runtime pump. The pump is keyed by
 * durable runtime session and continues consuming/persisting Hermes events when
 * the request signal aborts because the user changes chat or route.
 */
export function buildSessionEventStream(
  session: AuthorizedRuntimeSession,
  signal: AbortSignal,
  extraHeaders: Record<string, string> = {},
): Response {
  const pump = sessionEventPump(session);
  return pump.response(signal, extraHeaders);
}
