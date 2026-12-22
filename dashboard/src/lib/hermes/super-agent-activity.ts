import {
  sumChatTokenUsage,
  type ChatTokenUsage,
} from "../chat-token-usage.ts";
import { assistantHandoffContent, type AssistantHandoffMessage } from "./assistant-visible-content.ts";
import type { MaxResearchProgress } from "../max-research/progress.ts";
import { isDelegationPrompt } from "./delegated-response.ts";

const SUPER_AGENT_TOOL_LABELS: Readonly<Record<string, string>> = {
  agent_launch: "Choosing an agent",
  skill_open: "Opening skill",
  multisim: "Working on circuit",
  workflow_run: "Running automation",
  workflow_create: "Creating automation",
  workflow_update: "Editing automation",
  mcp_call: "Using connected service",
  capability_search: "Searching capabilities",
  capability_gap: "Finding a capability",
  tool_search: "Inspecting capabilities",
  tool_describe: "Inspecting capability",
  research_begin: "Planning research",
  feynman_research: "Finding and ranking papers",
  research_record: "Recording research",
  research_status: "Checking research coverage",
  delegate_task: "Starting specialist",
  clarify: "Asking you a question",
};

/**
 * Present-tense orchestration labels used only for a Super Agent turn.
 * Ordinary agent turns keep the evidence-oriented tool labels they already use.
 */
export function superAgentActivityLabelForTool(
  toolName: string,
): string | undefined {
  const normalized = toolName.trim().toLowerCase().replace(/-/g, "_");
  return SUPER_AGENT_TOOL_LABELS[normalized];
}

export function delegatedAgentActivityLabel(agentName: string): string {
  return delegationLabel("Delegating to", agentName);
}

export function delegatedAgentCompletedLabel(agentName: string): string {
  return delegationLabel("Delegated to", agentName);
}

interface DelegatedAgentMessageMetadata {
  externalAgentName?: string;
  externalAgentStartedAt?: string;
  verification?: {
    externalAgents?: Array<{ agentName?: string; requestedAt?: string }>;
  };
}

function lastDelegatedAgent(message: DelegatedAgentMessageMetadata) {
  return message.verification?.externalAgents?.findLast(
    (agent) => Boolean(agent.agentName?.trim()),
  );
}

/**
 * Recover the completed hand-off label from fields that are persisted with the
 * assistant message. This keeps delegation distinct from Thought after reload.
 */
export function delegatedAgentCompletedLabelForMessage(
  message: DelegatedAgentMessageMetadata,
): string | undefined {
  const agentName = delegatedAgentNameForMessage(message);
  return agentName ? delegatedAgentCompletedLabel(agentName) : undefined;
}

/**
 * The present-tense hand-off label for a worker that is still running.
 *
 * A delegated run has no visible card, so this row is the only thing on screen
 * saying the turn is still going. Reading it back in the past tense made a live
 * delegation look like a finished answer that had stopped mid-thought.
 */
export function delegatedAgentActivityLabelForMessage(
  message: DelegatedAgentMessageMetadata,
): string | undefined {
  const agentName = delegatedAgentNameForMessage(message);
  return agentName ? delegatedAgentActivityLabel(agentName) : undefined;
}

function delegatedAgentNameForMessage(
  message: DelegatedAgentMessageMetadata,
): string | undefined {
  const verifiedAgentName = lastDelegatedAgent(message)?.agentName;
  return message.externalAgentName?.trim() || verifiedAgentName;
}

/** When the worker hand-off actually began; unlike message creation, this is run-specific. */
export function delegatedAgentStartedAtForMessage(
  message: DelegatedAgentMessageMetadata,
): string | undefined {
  if (
    message.externalAgentStartedAt &&
    Number.isFinite(Date.parse(message.externalAgentStartedAt))
  ) {
    return message.externalAgentStartedAt;
  }
  const requestedAt = lastDelegatedAgent(message)?.requestedAt?.trim();
  return requestedAt || undefined;
}

interface DelegationPresentationMessage extends AssistantHandoffMessage {
  role: "user" | "assistant";
  content: string;
  clientMessageId?: string;
  progressNotes?: string[];
  internalAgentContinuation?: boolean;
  goalContinuation?: boolean;
  delegatedAgentRun?: boolean;
  delegatedAgentPreamble?: string;
  godsEyeRun?: unknown;
  modelChange?: unknown;
  externalMessaging?: boolean;
  textSelection?: { mode?: string };
  maxResearchRun?: { runId: string };
}

// God's Eye presents its globe directly, so its delegation remains visible.
function selfPresentingDelegation(message: {
  godsEyeRun?: unknown;
}): boolean {
  return Boolean(message.godsEyeRun);
}

/**
 * A reminder or notification Breadboard posted into the chat (Telegram,
 * email). It answers nothing, so it is neither a reply nor a Thinking field.
 * The session API drops the metadata flag, so the row's id is the mark.
 */
export function isExternalMessagingRow(
  message: { clientMessageId?: string; externalMessaging?: boolean },
): boolean {
  return message.externalMessaging === true ||
    /^external-(?:outbound|event)-/.test(message.clientMessageId ?? "");
}

function visibleAssistantCandidate(
  message: DelegationPresentationMessage,
): boolean {
  return (
    message.role === "assistant" &&
    // A reminder or notification posted into the chat answers nothing. Taken
    // for "the delivered answer", it absorbed the recovery that followed it:
    // "▶ Starting now: Phone away… Hello! Your PC is still muted." (2026-12-02).
    !isExternalMessagingRow(message) &&
    !(message.delegatedAgentRun === true && !selfPresentingDelegation(message)) &&
    !message.modelChange &&
    message.textSelection?.mode !== "inline"
  );
}

/**
 * Internal hand-backs are separate durable turns. Only a recorded handoff or
 * an empty progress row may be folded into its continuation. A finished answer
 * remains visible during Goal and team continuations; a task-recovery answer
 * (`recovery:` turn) replaces a failed or empty attempt and follows a delivered one.
 *
 * A self-presenting worker is the exception. Its animation or globe is an
 * irreplaceable part of the answer, not an interim sentence synthesis can carry
 * forward. Keep that row beside the hand-back instead of dropping the widget.
 */
export function supersededDelegationAssistantIndices(
  messages: readonly DelegationPresentationMessage[],
): Set<number> {
  const superseded = new Set<number>();
  let visibleAssistantIndex = -1;
  // Every visible attempt at the current request, oldest first.
  let attempts: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === "user" && !isDelegationPrompt(message)) {
      visibleAssistantIndex = -1;
      attempts = [];
      continue;
    }
    if (!visibleAssistantCandidate(message)) continue;
    if (
      isDelegationPrompt(messages[index - 1]) &&
      visibleAssistantIndex >= 0
    ) {
      const visibleAssistant = messages[visibleAssistantIndex]!;
      // A task-recovery continuation finishes the same request. Once it has a
      // usable answer it replaces an earlier attempt that failed, stopped, was
      // empty or only handed off. An answer that was delivered stays: the
      // person may already have read it and been notified, and the recovery
      // is written as a follow-up to it. A failed recovery changes nothing.
      if (
        message.clientMessageId?.startsWith("recovery:") &&
        message.content.trim() && !message.failed && !message.interrupted &&
        !selfPresentingDelegation(visibleAssistant)
      ) {
        if (visibleAssistant.failed || visibleAssistant.interrupted ||
            !visibleAssistant.content.trim() || assistantHandoffContent(visibleAssistant)) {
          superseded.add(visibleAssistantIndex);
        }
        // A run that failed and was retried more than once left its first
        // failure ("Hermes gateway connection failed") above the answer that
        // fixed it. The answer stands for every failed or empty earlier try.
        for (const earlier of attempts) {
          const attempt = messages[earlier]!;
          if (!selfPresentingDelegation(attempt) &&
              (attempt.failed || attempt.interrupted || !attempt.content.trim())) superseded.add(earlier);
        }
        visibleAssistantIndex = index;
        attempts.push(index);
        continue;
      }
      // A retry that failed too, or is still running, stands in for the failed
      // or empty try before it, so one request shows one attempt, the latest.
      // While a retry ran, the failed try stayed above it and the reply showed
      // two Thinking sections for one question (2026-12-16). A delivered
      // answer is never hidden by a failure or a running retry.
      if (
        message.clientMessageId?.startsWith("recovery:") &&
        (message.failed || message.interrupted || !message.content.trim()) &&
        !selfPresentingDelegation(visibleAssistant) &&
        (visibleAssistant.failed || visibleAssistant.interrupted || !visibleAssistant.content.trim())
      ) {
        superseded.add(visibleAssistantIndex);
        visibleAssistantIndex = index;
        attempts.push(index);
        continue;
      }
      if (
        selfPresentingDelegation(message) &&
        delegatedWorkersForMessage(messages, visibleAssistantIndex).length > 0
      ) {
        // A sibling widget cannot speak for hidden research work. Keep its
        // launching row (and progress) until a synthesis replaces that row.
        continue;
      }
      if (!selfPresentingDelegation(visibleAssistant) && !visibleAssistant.failed && !visibleAssistant.interrupted &&
          (!visibleAssistant.content.trim() || assistantHandoffContent(visibleAssistant))) {
        superseded.add(visibleAssistantIndex);
      }
    }
    visibleAssistantIndex = index;
    attempts.push(index);
  }
  return superseded;
}

/**
 * Delivered answers that a task-recovery turn (`recovery:`) carries on. The
 * continuation finishes the same request, so the earlier answer and the
 * continuation read as one reply: the earlier one draws no action row of its
 * own and the reply ends in a single row under the last part (2026-12-03,
 * "the agent responds to my one message in multiple messages").
 */
export function continuedAssistantIndices(
  messages: readonly DelegationPresentationMessage[],
): Set<number> {
  const continued = new Set<number>();
  let previous = -1;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === "user" && !isDelegationPrompt(message)) { previous = -1; continue; }
    if (!visibleAssistantCandidate(message)) continue;
    if (previous >= 0 && isDelegationPrompt(messages[index - 1]) &&
        message.clientMessageId?.startsWith("recovery:")) continued.add(previous);
    previous = index;
  }
  return continued;
}

/**
 * One question, one reply: a delivered answer and the recovery turns that
 * carry it on, keyed by the reply's last part (its row and live state) and
 * listing every visible part, oldest first. Parts the chat already hides
 * (superseded attempts) are left out.
 *
 * Marking the earlier answer "continued" only removed its action row: each
 * part still drew its own Thinking section, so a delivered answer followed by
 * its recovery read as two replies with two Thinking fields (2026-12-16).
 */
export function continuedReplyParts(
  messages: readonly DelegationPresentationMessage[],
  superseded: ReadonlySet<number> = supersededDelegationAssistantIndices(messages),
): Map<number, number[]> {
  const replies = new Map<number, number[]>();
  let parts: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === "user" && !isDelegationPrompt(message)) { parts = []; continue; }
    if (!visibleAssistantCandidate(message) || superseded.has(index)) continue;
    if (parts.length && isDelegationPrompt(messages[index - 1]) &&
        message.clientMessageId?.startsWith("recovery:") && !selfPresentingDelegation(message)) {
      replies.delete(parts[parts.length - 1]!);
      parts = [...parts, index];
      replies.set(index, parts);
    } else {
      parts = [index];
    }
  }
  return replies;
}

interface ReplyPartMessage {
  role: "user" | "assistant";
  content: string;
  progressNotes?: string[];
  thinking?: string;
  reasoning?: string;
  usage?: ChatTokenUsage;
  failed?: boolean;
  interrupted?: boolean;
  runtimeError?: string;
  createdAt?: string;
  responseDurationMs?: number;
  uiResources?: ReadonlyArray<{ id?: string }>;
  toolCalls?: readonly unknown[];
  sources?: readonly unknown[];
}

function joinedText(values: Array<string | undefined>): string | undefined {
  const parts = values.map(value => value?.trim() ?? "").filter(Boolean);
  return parts.length ? parts.join("\n\n") : undefined;
}

function joinedList<T>(lists: Array<readonly T[] | undefined>, key?: (item: T) => unknown): T[] | undefined {
  if (!lists.some(list => list?.length)) return undefined;
  const seen = new Set<unknown>();
  const merged: T[] = [];
  for (const item of lists.flatMap(list => list ?? [])) {
    const id = key?.(item);
    if (id !== undefined && id !== null && id !== "") {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    merged.push(item);
  }
  return merged;
}

/**
 * The parts of one reply drawn as one message: the last part's identity and
 * live state (so streaming, retry and the action row stay with it), every
 * part's answer text in order, and a single Thinking made of all of them.
 * A follow-up that failed or was stopped after a delivered answer does not
 * turn the whole reply into an error: the answer the person read stays.
 */
export function mergeReplyParts<M extends ReplyPartMessage>(parts: readonly M[]): M {
  const last = parts[parts.length - 1]!;
  if (parts.length < 2) return last;
  const first = parts[0]!;
  const delivered = parts.slice(0, -1).some(part => !part.failed && !part.interrupted && part.content.trim());
  const usages = parts.map(part => part.usage).filter((usage): usage is ChatTokenUsage => Boolean(usage));
  const durations = parts.map(part => part.responseDurationMs).filter((value): value is number => typeof value === "number");
  const tailBroke = Boolean(last.failed || last.interrupted);
  const merged: M = {
    ...last,
    content: joinedText(parts.map(part => part.failed || part.interrupted ? "" : part.content)) ?? last.content,
    ...(first.createdAt ? { createdAt: first.createdAt } : {}),
  };
  const notes = joinedList(parts.map(part => part.progressNotes));
  if (notes) merged.progressNotes = notes;
  const thinking = joinedText(parts.map(part => part.thinking));
  if (thinking !== undefined) merged.thinking = thinking;
  const reasoning = joinedText(parts.map(part => part.reasoning));
  if (reasoning !== undefined) merged.reasoning = reasoning;
  if (usages.length) merged.usage = usages.length === 1 ? usages[0] : sumChatTokenUsage(usages);
  if (durations.length && last.responseDurationMs !== undefined) {
    merged.responseDurationMs = durations.reduce((sum, value) => sum + value, 0);
  }
  const resources = joinedList(parts.map(part => part.uiResources), resource => resource?.id);
  if (resources) (merged as ReplyPartMessage).uiResources = resources;
  const tools = joinedList(parts.map(part => part.toolCalls));
  if (tools) (merged as ReplyPartMessage).toolCalls = tools;
  const sources = joinedList(parts.map(part => part.sources));
  if (sources) (merged as ReplyPartMessage).sources = sources;
  if (delivered && tailBroke) {
    merged.failed = false;
    merged.interrupted = false;
    delete merged.runtimeError;
  }
  return merged;
}

/**
 * The stored parts an edit of the reply drawn at `index` replaces. The edited
 * text is saved on the last part and these earlier parts are emptied, or the
 * earlier answer would be drawn twice: once on its own and once inside the
 * edited text.
 */
export function replyPartsReplacedByEdit(
  messages: readonly DelegationPresentationMessage[],
  index: number,
): number[] {
  return continuedReplyParts(messages).get(index)?.slice(0, -1) ?? [];
}

/** Carry the original hand-off into the continuation row's Thinking updates. */
export function delegatedContinuationPreamble(
  messages: readonly DelegationPresentationMessage[],
  assistantIndex: number,
): string {
  if (
    messages[assistantIndex]?.role !== "assistant" ||
    !isDelegationPrompt(messages[assistantIndex - 1])
  ) {
    return "";
  }
  let preamble = "";
  const superseded = supersededDelegationAssistantIndices(messages);
  for (let index = assistantIndex - 2; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user" && !isDelegationPrompt(message)) {
      break;
    }
    if (!visibleAssistantCandidate(message)) continue;
    if (!superseded.has(index)) {
      if (message.content.trim()) break;
      continue;
    }
    const content =
      message.delegatedAgentPreamble?.trim() || message.content.trim();
    if (content) preamble = content;
  }
  return preamble;
}

/**
 * Public text emitted before a delegated worker starts describes work in
 * progress. Keep it with the response's other Thinking updates instead of
 * letting it masquerade as a partial answer below the disclosure.
 */
export function delegatedThinkingUpdates(
  message: Pick<
    DelegationPresentationMessage,
    "progressNotes" | "delegatedAgentPreamble"
  > & AssistantHandoffMessage,
  inheritedPreamble = "",
  researchProgress?: { priorNotes: string[]; currentNotes: string[] },
): string[] {
  return [
    ...(researchProgress?.priorNotes.length ? [inheritedPreamble, ...researchProgress.priorNotes] : []),
    ...(message.progressNotes ?? []),
    message.delegatedAgentPreamble ?? "",
    assistantHandoffContent(message),
    inheritedPreamble,
    ...(researchProgress?.currentNotes ?? []),
  ].reduce<string[]>((updates, value) => {
    const update = value.trim();
    if (update && !updates.includes(update)) updates.push(update);
    return updates;
  }, []);
}

function agentLabel(agentName: string): string {
  const name = agentName.trim();
  if (!name) return "agent";
  return `${name}${/\bagent$/i.test(name) ? "" : " agent"}`;
}

function delegationLabel(prefix: string, agentName: string): string {
  return `${prefix} ${agentLabel(agentName)}`;
}

interface DelegatedContinuationPhaseMessage extends DelegationPresentationMessage {
  responseDurationMs?: number;
  usage?: ChatTokenUsage;
}

/**
 * Every completed assistant phase hidden behind one continuation answer.
 *
 * The Super Agent's orchestration response and the worker response are separate
 * durable turns. Looking only at the immediately preceding worker loses the
 * orchestration time (30 seconds in the common God's Eye path). Walk back to the
 * person's actual message so the visible hand-back can report the full wait.
 */
function delegatedContinuationPriorPhases(
  messages: readonly DelegatedContinuationPhaseMessage[],
  assistantIndex: number,
): DelegatedContinuationPhaseMessage[] {
  if (
    messages[assistantIndex]?.role !== "assistant" ||
    !isDelegationPrompt(messages[assistantIndex - 1])
  ) {
    return [];
  }

  const phases: DelegatedContinuationPhaseMessage[] = [];
  const superseded = supersededDelegationAssistantIndices(messages);
  let containsDelegatedWorker = false;
  for (let index = assistantIndex - 2; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") {
      if (isDelegationPrompt(message)) continue;
      break;
    }
    if (!superseded.has(index) && message.delegatedAgentRun !== true) break;
    phases.push(message);
    if (message.delegatedAgentRun === true) containsDelegatedWorker = true;
  }
  return containsDelegatedWorker ? phases.reverse() : [];
}

/** Keep research milestones with the answer through hand-back and reload. */
export function delegatedResearchProgressForMessage(
  messages: readonly (DelegationPresentationMessage & { externalAgentOutcome?: string })[],
  assistantIndex: number,
  progress: Readonly<Record<string, MaxResearchProgress>>,
): { stage: string; priorNotes: string[]; currentNotes: string[] } {
  const workers = delegatedWorkersForMessage(messages, assistantIndex);
  const notesFor = (phases: readonly DelegationPresentationMessage[]) => phases.flatMap((phase) =>
    phase.delegatedAgentRun && phase.maxResearchRun ? progress[phase.maxResearchRun.runId]?.notes ?? [] : [],
  );
  return {
    stage: workers.filter((worker) => !worker.externalAgentOutcome || worker.externalAgentOutcome === "running")
      .map((worker) => worker.maxResearchRun ? progress[worker.maxResearchRun.runId]?.stage : "")
      .filter(Boolean).join(" · "),
    priorNotes: notesFor(delegatedContinuationPriorPhases(messages, assistantIndex)),
    currentNotes: notesFor(workers),
  };
}

/** The elapsed time a hand-back inherits from all of its earlier phases. */
export function delegatedTurnCarriedDurationMs(
  messages: readonly DelegatedContinuationPhaseMessage[],
  assistantIndex: number,
): number | undefined {
  const durations = delegatedContinuationPriorPhases(messages, assistantIndex)
    .map((phase) => phase.responseDurationMs)
    .filter(
      (duration): duration is number =>
        typeof duration === "number" && Number.isFinite(duration),
    );
  return durations.length > 0
    ? durations.reduce((total, duration) => total + Math.max(0, duration), 0)
    : undefined;
}

/**
 * The token cost a hand-back row inherits from the turn it is speaking for.
 *
 * The same accounting as the clock above, and hidden for the same reason: the
 * delegating turn is dropped from the transcript once its hand-back exists, so
 * its tokens — usually the larger half, since that is the turn that did the
 * orchestrating — were spent where nobody could see them, and the visible row
 * reported only what the synthesis itself cost.
 *
 * The counters add; the context-window readings do not. Those describe how full
 * the window was for one response, so the last response's are the true ones and
 * summing them would invent a number that was never measured.
 */
export function delegatedTurnTotalUsage(
  messages: readonly DelegatedContinuationPhaseMessage[],
  assistantIndex: number,
  continuation: ChatTokenUsage | undefined,
): ChatTokenUsage | undefined {
  const phases = delegatedContinuationPriorPhases(messages, assistantIndex);
  const priorUsages = phases
    .map((phase) => phase.usage)
    .filter((usage): usage is ChatTokenUsage => Boolean(usage));
  if (phases.length === 0 || (priorUsages.length === 0 && !continuation)) return continuation;
  const usages = continuation ? [...priorUsages, continuation] : priorUsages;
  const latestUsage = continuation ?? priorUsages.at(-1);
  const apiCalls =
    usages.some((usage) => usage.apiCalls !== undefined)
      ? usages.reduce((total, usage) => total + (usage.apiCalls ?? 0), 0)
      : undefined;
  return {
    // sumChatTokenUsage drops a legacy cumulative session snapshot rather than
    // double-counting rows it already covers; that rule holds here too.
    ...sumChatTokenUsage(usages),
    ...(phases.some(phase => !phase.usage) || !continuation || usages.some(usage => usage.partial)
      ? { partial: true } : {}),
    ...(latestUsage?.scope ? { scope: latestUsage.scope } : {}),
    ...(apiCalls !== undefined ? { apiCalls } : {}),
    ...(latestUsage?.contextUsedTokens !== undefined
      ? { contextUsedTokens: latestUsage.contextUsedTokens }
      : {}),
    ...(latestUsage?.contextLimitTokens !== undefined
      ? { contextLimitTokens: latestUsage.contextLimitTokens }
      : {}),
    // The row's own duration stays its own: the delegation's share of the clock
    // is carried separately, and adding it twice would double the total.
    ...(continuation?.responseDurationMs !== undefined
      ? { responseDurationMs: continuation.responseDurationMs }
      : {}),
  };
}

export type DelegatedWorkerOutcome = "running" | "completed" | "failed" | "aborted";

interface DelegatedWorkerMessage {
  role: "user" | "assistant";
  content: string;
  delegatedAgentRun?: boolean;
  delegatedAgentPreamble?: string;
  godsEyeRun?: unknown;
  internalAgentContinuation?: boolean;
  goalContinuation?: boolean;
  externalAgentOutcome?: string;
  externalAgentName?: string;
  externalAgentResult?: string;
  delegatedAgentReason?: string;
  responseCompletedAt?: string;
}

/** Present a terminally interrupted hand-off as the existing assistant answer. */
export function interruptedDelegationMessage<T extends DelegatedWorkerMessage & {
  interrupted?: boolean;
  responseStartedAt?: string;
  createdAt?: string;
  responseDurationMs?: number;
}>(message: T, workers: readonly DelegatedWorkerMessage[]): T {
  if (message.role !== "assistant" || delegatedWorkersOutcome(workers) === "running") {
    return message;
  }
  const interrupted = workers.some((worker) =>
    worker.externalAgentOutcome === "aborted" &&
    worker.externalAgentResult?.trim() === "Interrupted",
  );
  if (!interrupted) return message;
  const completedTimes = workers.map((worker) => Date.parse(worker.responseCompletedAt ?? ""))
    .filter(Number.isFinite);
  const completedAtMs = completedTimes.length ? Math.max(...completedTimes) : undefined;
  const startedAtMs = Date.parse(message.responseStartedAt ?? message.createdAt ?? "");
  return {
    ...message,
    content: "Interrupted",
    interrupted: true,
    failed: false,
    runtimeError: undefined,
    ...(completedAtMs !== undefined ? {
      responseCompletedAt: new Date(completedAtMs).toISOString(),
      ...(Number.isFinite(startedAtMs) ? {
        responseDurationMs: Math.max(0, completedAtMs - startedAtMs),
      } : {}),
    } : {}),
  };
}

/**
 * The hidden workers a visible assistant turn delegated to.
 *
 * A delegated worker is its own durable turn, but it draws nothing: its rows
 * sit directly after the assistant that launched it, hidden, until either a
 * hand-back speaks for it or a real user message starts a new chain. The
 * launching row is the only thing on screen that can say what became of the
 * work, so it has to be able to read those rows.
 */
export function delegatedWorkersForMessage<T extends DelegatedWorkerMessage>(
  messages: readonly T[],
  assistantIndex: number,
): T[] {
  if (messages[assistantIndex]?.role !== "assistant") return [];
  const workers: T[] = [];
  for (let index = assistantIndex + 1; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role === "user") {
      if (isDelegationPrompt(message)) continue;
      break;
    }
    if (message.delegatedAgentRun === true) {
      if (!selfPresentingDelegation(message)) workers.push(message);
      continue;
    }
    // A visible assistant — a hand-back or a later answer — closes the chain.
    break;
  }
  return workers;
}

/**
 * One outcome for a batch: still going while any worker runs; otherwise the
 * worst result, because a batch with one worker stopped is not a finished one.
 */
export function delegatedWorkersOutcome(
  workers: readonly DelegatedWorkerMessage[],
): DelegatedWorkerOutcome | undefined {
  if (workers.length === 0) return undefined;
  const outcomes = workers.map(
    (worker) => (worker.externalAgentOutcome ?? "running") as DelegatedWorkerOutcome,
  );
  if (outcomes.includes("running")) return "running";
  if (outcomes.includes("aborted")) return "aborted";
  if (outcomes.includes("failed")) return "failed";
  return "completed";
}

/**
 * The past-tense hand-off label, telling the truth about how it ended.
 *
 * "Delegated to Max Research agent" reads as an answer that came back. When the
 * worker was stopped or failed and nothing was handed back, the row was the
 * last word on screen and it said the same thing — a chat that looked finished
 * while its promised synthesis was never going to arrive.
 */
export function delegatedAgentOutcomeLabel(
  agentName: string,
  outcome: DelegatedWorkerOutcome | undefined,
): string {
  if (outcome === "aborted") return `${agentLabel(agentName)} stopped`;
  if (outcome === "failed") return `${agentLabel(agentName)} failed`;
  return delegatedAgentCompletedLabel(agentName);
}

export function delegatedAgentOutcomeLabelForMessage(
  message: DelegatedAgentMessageMetadata,
  outcome: DelegatedWorkerOutcome | undefined,
): string | undefined {
  const agentName = delegatedAgentNameForMessage(message);
  return agentName ? delegatedAgentOutcomeLabel(agentName, outcome) : undefined;
}

/** What the runtime recorded when a worker was stopped by a person, not by a failure. */
export const DELEGATED_WORKER_STOPPED_BY_USER = "Stopped by the user.";

function readableDelegatedFailure(value: string | undefined): string | undefined {
  const firstLine = value
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 240);
  if (!firstLine) return undefined;
  // Worker output is diagnostic data, not UI copy. Keep a useful sentence such
  // as "Deep Research is not configured", but never flash implementation
  // debris while the Super Agent prepares the proper hand-back.
  if (
    /(?:node:internal|\\\\\?\\|[A-Za-z]:[\\/]|\b(?:EISDIR|ENOENT|EINVAL|EPERM|errno|syscall|lstat|argv)\b|^\s*at\s+\S)/i.test(
      firstLine,
    )
  ) {
    return undefined;
  }
  return firstLine.replace(/^(?:error|failure)\s*:\s*/i, "").trim() || undefined;
}

/**
 * A sentence for the row when the delegation ended without a hand-back.
 *
 * Stopped runs never come back as a continuation turn (the person asked for
 * quiet, or the run was cancelled underneath them), so without this line
 * nothing on screen would ever say the research is not coming. Failed runs do
 * hand back, but the synthesis can be a while; the line covers that gap and
 * disappears once the hand-back supersedes the row.
 */
export function delegatedWorkersOutcomeNote(
  workers: readonly DelegatedWorkerMessage[],
): string | undefined {
  const outcome = delegatedWorkersOutcome(workers);
  if (outcome !== "aborted" && outcome !== "failed") return undefined;
  const ended = workers.filter((worker) => worker.externalAgentOutcome === outcome);
  const names = [...new Set(ended.map((worker) => worker.externalAgentName?.trim() || "The delegated agent"))];
  const subject = names.join(" and ");
  if (outcome === "aborted") {
    const byUser = ended.every(
      (worker) => worker.externalAgentResult?.trim() === DELEGATED_WORKER_STOPPED_BY_USER,
    );
    return byUser
      ? `You stopped ${subject} before it returned anything, so there is nothing to synthesize. Retry to run it again.`
      : `${subject} was stopped before it returned anything, so there is nothing to synthesize. Retry to run it again.`;
  }
  const selectionReasons = [
    ...new Set(
      ended
        .map((worker) => worker.delegatedAgentReason?.trim().replace(/\s+/g, " "))
        .filter((reason): reason is string => Boolean(reason)),
    ),
  ];
  const reasons = ended
    .map((worker) => readableDelegatedFailure(worker.externalAgentResult))
    .filter((reason): reason is string => Boolean(reason))
  const selection = selectionReasons.length
    ? `Why ${subject} was selected: ${selectionReasons.join(" ")} `
    : "";
  return reasons.length
    ? `${selection}${subject} could not complete its part: ${reasons.join(" ")} No result was returned; the main assistant will explain the next step.`
    : `${selection}${subject} could not complete its part because a supporting service did not start. No result was returned; the main assistant will explain the next step.`;
}
