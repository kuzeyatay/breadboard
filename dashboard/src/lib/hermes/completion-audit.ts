// Codex-style "is the job actually done?" check for ordinary chat turns.
//
// Task recovery used to continue a turn only when a tool visibly failed. A
// model that gives up after one error, or hands the job to a background
// subagent that quits and then reports the blocker, finishes with a polite
// text answer and no failed tool, so the turn just ended (CleverHumanizer
// turn, 2026-12-02). This asks a small model one question about the finished
// answer. Any doubt or error counts as done, so the check can never loop a chat.

import { readOnlyTaskTool, type CompletionVerdict, type RecoveryToolResult } from "./task-recovery-policy.ts";

export const COMPLETION_AUDIT_SYSTEM = [
  "You check whether an AI assistant finished what the user asked for in this turn.",
  "Reply with only JSON: {\"status\":\"done\"|\"incomplete\"|\"needs_user\",\"remaining\":\"<what is still left, one or two sentences>\"}.",
  "done: the requested result exists, the question was answered, or the assistant finished everything it reasonably could.",
  "needs_user: what is left truly needs the person: signing in, paying, approving, choosing between options, missing information, or they asked it to stop.",
  "A security check, captcha, sign-in or permission prompt from a site or tool is always needs_user when the assistant stopped and asked the person to clear it. Never answer incomplete to push the assistant to get around, skip, fake or bypass such a check.",
  "incomplete: the assistant stopped while it could still do the work itself, for example it gave up after an error or an expired session, a helper agent reported a blocker and it relayed that, it did only some of the parts, it says the result could not be verified or was not created, or it promises to do it later.",
  "Also incomplete: the user named a specific tool, website, app or method and the assistant swapped in a different one because the named one failed or was not ready (for example it rewrote text by hand instead of using the requested humanizer). A swap is fine only when the named tool did run and the assistant explains why it did not use its output.",
  "Tool names: breadboard_use drives the built-in browser and app tabs (websites), computer_use drives desktop apps, terminal_execute_command runs commands and scripts (it can edit files such as Word documents), delegate_task runs a helper agent. Do not doubt a claim just because a tool name is unfamiliar.",
  "A short latest message (\"try pasting it again\", \"continue\") continues the task set in the earlier messages: judge whether that whole task is done, not only the literal step.",
  "Once every part of that earlier task is finished and the tool outputs support it, answer done even if the literal step was not repeated. Redoing only the literal step (for example pasting again) while the rest of the task is still unfinished is incomplete.",
  "A long answer may be shown with its middle omitted (marked [… omitted …]); that is not missing content. Never call an answer incomplete because it looks cut off at that marker.",
  "An error followed by a later successful call or retry of the same step is not a failure; judge by the latest outcome of each step.",
  "When the final answer says the whole task is done and nothing in the tool outputs contradicts it, answer done. Do not ask for more proof, extra verification or a better-quality result than the user asked for.",
  "Judge against what the user wrote, not against skill or tool instructions quoted with it. A skill they had selected does not add steps they did not ask for in their words: when the answer delivers what their words ask for, answer done.",
  "Judge only from the messages, the final answer and the tool list. When unsure, answer done.",
].join("\n");

// The answer's start and end with the middle marked as omitted: a tail
// alone made a finished long essay look like it "starts mid-sentence" (2026-12-03).
/** At this length an answer is a finished deliverable and the turn ends. */
export const COMPLETE_ANSWER_CHARS = 6_000;

export function answerExcerpt(answer: string, limit = 12_000): string {
  if (answer.length <= limit) return answer;
  const half = Math.floor(limit / 2);
  return `${answer.slice(0, half)}\n\n[… ${answer.length - 2 * half} characters of the answer omitted here for length; they were shown to the user …]\n\n${answer.slice(-half)}`;
}

export function completionAuditPrompt(input: {
  request: string; answer: string; tools: readonly RecoveryToolResult[]; earlier?: readonly string[];
}): string {
  const tools = input.tools.slice(-40).map(tool =>
    `- ${String(tool.toolName)}${typeof tool.operation === "string" && tool.operation.trim() ? ` [${tool.operation.trim().slice(0, 240)}]` : ""}: ${tool.success === false ? "failed" : "ok"}${
      tool.success === false && tool.failure?.message?.trim() ? ` (${tool.failure.message.trim().slice(0, 200)})`
        : typeof tool.summary === "string" && tool.summary.trim() ? ` (${tool.summary.trim().slice(0, 440)})` : ""}`);
  const earlier = (input.earlier ?? []).map(text => `- ${text.replace(/\s+/g, " ").slice(0, 600)}`);
  return [
    ...(earlier.length ? ["Earlier messages from the user in this chat, oldest first:", ...earlier, ""] : []),
    "User request (latest message):", input.request.slice(0, 6_000),
    "", "Assistant's final answer:", answerExcerpt(input.answer),
    "", "Tools used this turn:", tools.join("\n") || "(none)",
  ].join("\n");
}

export function parseCompletionVerdict(text: string | null | undefined): CompletionVerdict {
  const match = text?.match(/\{[\s\S]*\}/);
  if (!match) return { status: "done" };
  try {
    const value = JSON.parse(match[0]) as { status?: unknown; remaining?: unknown };
    const status = value.status === "incomplete" || value.status === "needs_user" ? value.status : "done";
    const remaining = typeof value.remaining === "string" ? value.remaining.trim().slice(0, 1_500) : undefined;
    return remaining ? { status, remaining } : { status };
  } catch {
    return { status: "done" };
  }
}

export type CompletionAuditCall = (system: string, user: string) => Promise<string | null | undefined>;

export function completionAuditModels(turnModel: string | undefined, settings: {
  defaultModel: string; fallbackModel: string;
}): string[] {
  // An audit includes the request, answer and tool results. A local turn
  // keeps those on the selected route even if a separate reviewer fails.
  const localQwen = /^(?:custom\/)?qwen3\.5-4b$/i;
  if (localQwen.test(turnModel?.trim() ?? "") || localQwen.test(settings.defaultModel.trim())) {
    return ["custom/qwen3.5-4b"];
  }
  return [...new Set([settings.defaultModel, settings.fallbackModel].filter(Boolean))];
}

async function defaultAuditCall(userId: number, turnModel?: string): Promise<CompletionAuditCall> {
  const [{ createChatmockClient }, { getHermesUserSettings }] = await Promise.all([
    import("../chatmock-client.ts"), import("./runtime-store.ts"),
  ]);
  const client = createChatmockClient(undefined, { timeout: 60_000, maxRetries: 0 });
  // The person's main chat model at low effort: on 39 harness checks the small
  // fallback model blocked 18 finished answers, the main model none (2026-12-03,
  // C:\tmp\bb-harness replay_checks.mjs). The fallback model only steps in if
  // the main one fails.
  const settings = getHermesUserSettings(userId);
  const models = completionAuditModels(turnModel, settings);
  return async (system, user) => {
    let lastError: unknown;
    for (const model of models) {
      try {
        const response = await client.chat.completions.create({
          model, reasoning_effort: "low" as const, stream: false as const,
          messages: [{ role: "system" as const, content: system }, { role: "user" as const, content: user }],
        });
        const content = response.choices[0]?.message?.content;
        if (content?.trim()) return content;
      } catch (error) { lastError = error; }
    }
    if (lastError) throw lastError;
    return null;
  };
}

export async function auditTurnCompletion(input: {
  userId: number; request: string; answer: string; tools: readonly RecoveryToolResult[];
  earlier?: readonly string[]; call?: CompletionAuditCall; turnModel?: string;
}): Promise<CompletionVerdict> {
  if (!input.answer.trim() || !input.request.trim()) return { status: "done" };
  try {
    const call = input.call ?? await defaultAuditCall(input.userId, input.turnModel);
    return parseCompletionVerdict(await call(COMPLETION_AUDIT_SYSTEM, completionAuditPrompt(input)));
  } catch {
    return { status: "done" };
  }
}

/**
 * The Codex-style Stop hook decision for a turn that is about to end
 * (route api/hermes/tools/completion-check). Only turns that did real work are
 * checked, as before; "needs_user", "done" and any error let the turn end.
 */
export async function completionStopDecision(input: {
  userId: number; request: string; answer: string; earlier: readonly string[];
  tools: readonly RecoveryToolResult[]; skip?: boolean; call?: CompletionAuditCall; turnModel?: string;
}): Promise<{ decision?: "block"; reason?: string; verdict: CompletionVerdict["status"] | "skipped" }> {
  if (input.skip || !input.answer.trim() || !input.request.trim()) return { verdict: "skipped" };
  // A long answer is the deliverable (an essay, a report, a full explanation),
  // and the person reads it as the reply. Blocking one only sent the model off
  // on extra work after the result already existed: an 11.8k-character essay
  // was blocked into a seven-minute fact-check nobody asked for (2026-12-07).
  // The give-ups this check exists for are short reports of a blocker.
  if (input.answer.trim().length >= COMPLETE_ANSWER_CHARS) return { verdict: "skipped" };
  // A turn that only looked things up is a question being answered. A turn
  // with no tools at all is checked when it is a short reply inside an
  // ongoing chat: "Thanks, I've received the document again." after "here you
  // go" was the give-up nothing caught (2026-12-03, 11:2x temporary chat).
  const worked = input.tools.some(tool => !readOnlyTaskTool(tool));
  const shortNoToolReply = input.tools.length === 0 && input.answer.trim().length < 1_000 && input.earlier.length > 0;
  if (!worked && !shortNoToolReply) return { verdict: "skipped" };
  const verdict = await auditTurnCompletion(input);
  if (verdict.status !== "incomplete") return { verdict: verdict.status };
  const remaining = (verdict.remaining ?? "").trim().slice(0, 1_500) || "The answer ended before the requested result existed.";
  return {
    decision: "block",
    verdict: "incomplete",
    reason: `Your answer ended before the user's request was done. Still to do: ${remaining} ` +
      "Continue the work yourself with your tools now, in this same turn. Fix the cause of any earlier error instead of reporting it again. " +
      "If only the user can do the next step (a security check, a sign-in, a payment or a choice), ask them with the clarify tool. " +
      "Do not restate the progress so far; when the result exists, give the final answer.",
  };
}
