import { fromMarkdown } from "mdast-util-from-markdown";
import type { RootContent } from "mdast";
import { isDelegationPrompt } from "../hermes/delegated-response.ts";
import { supersededDelegationAssistantIndices } from "../hermes/super-agent-activity.ts";
import { requiresCodingOutcome } from "../hermes/task-plan.ts";
import { requestedActions } from "../hermes/request-language.ts";
import { isReviewableCodePath } from "./code-files.ts";
import { parseExternalAgentEdits, type ExternalAgentEdits } from "../conversations/external-agent-runs.ts";

type RepoRun = { runId: string; gardenSlug: string };
export interface ReviewMessage {
  role: "user" | "assistant";
  content: string;
  clientMessageId?: string;
  internalAgentContinuation?: boolean;
  goalContinuation?: boolean;
  delegatedAgentRun?: boolean;
  externalAgentOutcome?: string;
  externalAgentEdits?: ExternalAgentEdits;
  codexRun?: RepoRun;
  openCodeRun?: RepoRun;
  rufloRun?: RepoRun;
  failed?: boolean;
  interrupted?: boolean;
  pending?: boolean;
  godsEyeRun?: unknown;
}

// A hidden worker is followed by the internal hand-back and its visible
// answer. Multiple workers can finish under one human request.
export function turnReviewSources(messages: readonly ReviewMessage[], index: number) {
  const owner = messages[index];
  if (!owner || owner.role !== "assistant") return [];
  const sources = [owner];
  if (owner.delegatedAgentRun && !owner.godsEyeRun) return [];
  if (isDelegationPrompt(messages[index - 1])) {
    let start = index - 2;
    while (start >= 0 && (messages[start].role !== "user" || isDelegationPrompt(messages[start]))) start--;
    const chain = messages.slice(start + 1, index + 1);
    const hidden = supersededDelegationAssistantIndices(chain);
    for (let i = chain.length - 2; i >= 0; i--) {
      const message = chain[i];
      if (isDelegationPrompt(message)) continue;
      if (message.role !== "assistant" || message.godsEyeRun || (!message.delegatedAgentRun && !hidden.has(i))) break;
      sources.unshift(message);
    }
  }
  // When the worker finishes without a hand-back, its launcher is the visible
  // answer. After a hand-back arrives, that answer takes over the receipt.
  const workers: ReviewMessage[] = [];
  for (let i = index + 1; i < messages.length; i++) {
    const next = messages[i];
    if (isDelegationPrompt(next)) continue;
    if (next.role === "user") break;
    if (!next.delegatedAgentRun || next.godsEyeRun) return sources;
    workers.push(next);
  }
  sources.push(...workers);
  return sources;
}

export function repositoryEditReceipt(message: ReviewMessage) {
  if (message.externalAgentOutcome === "running") return null;
  const edits = parseExternalAgentEdits(message.externalAgentEdits);
  const run = message.codexRun ?? message.openCodeRun ?? message.rufloRun;
  if (!run?.gardenSlug || !edits || edits.before === edits.after) return null;
  return { edits, gardenSlug: run.gardenSlug, runId: run.runId,
    agentName: message.codexRun ? "Codex" : message.openCodeRun ? "OpenCode" : "Ruflo" };
}

const LANGUAGE = /^(?:[cm]?[jt]sx?|javascript|typescript|python|py|rust|go|golang|java|kotlin|scala|swift|c|c\+\+|cpp|csharp|c#|fsharp|vb|ruby|php|dart|lua|perl|r|julia|haskell|ocaml|elixir|erlang|clojure|lisp|zig|nim|solidity|asm|verilog|vhdl|bash|sh|shell|zsh|powershell|ps1|bat|batch|sql|graphql|html|css|scss|less|vue|svelte|dockerfile|makefile|cmake|matlab|diff|patch)$/i;

export function replyCodeFiles(request: string, answer: string) {
  if (!/(?:`{3}|~{3})/.test(answer)) return [];
  const prompt = request.replace(/^\s*(?:please\s+)?(?:give|provide)\s+(?:me\s+)?(an?\s+)/i, "write $1");
  const coding = requiresCodingOutcome(prompt) || requestedActions(prompt).some(action =>
    !action.personalIntent && /^(?:implement|refactor|write|generate|fix|patch|create|build|make|change|update|edit)$/.test(action.verb) &&
    !/\b(?:explanation|poem|summary|tutorial|review|example of how|notes|report|documentation)\b/i.test(action.object) &&
    (action.verb === "implement" || action.verb === "refactor" ||
      action.objectSource.split(/\s+/).some(word => isReviewableCodePath(word.replace(/^[`'"]|[`'".,!?]+$/g, ""))) ||
      action.object.split(/\s+/).some(word => LANGUAGE.test(word)) || /\b(?:regular expression|regex)\b/i.test(action.object)));
  if (!coding) return [];
  function answerBlocks(nodes: RootContent[]): RootContent[] {
    return nodes.flatMap(node => node.type === "list" || node.type === "listItem" ? answerBlocks(node.children) : [node]);
  }
  const nodes = answerBlocks(fromMarkdown(answer).children);
  const quotedCode = /(?:`{3}|~{3})/.test(request) ? answerBlocks(fromMarkdown(request).children).flatMap(node => node.type === "code" ? [node.value.trim()] : []) : [];
  return nodes.flatMap((node, i) => {
    if (node.type !== "code" || !node.value.trim() || quotedCode.includes(node.value.trim())) return [];
    const previous = nodes[i - 1];
    const label = previous && (previous.type === "paragraph" || previous.type === "heading")
      ? answer.slice(previous.position?.start.offset, previous.position?.end.offset).trim().replace(/^[#\s*`]+|[:\s*`]+$/g, "") : "";
    const named = label.length < 240 && !/[\r\n]/.test(label) && isReviewableCodePath(label) && !/\s/.test(label);
    if (!LANGUAGE.test(node.lang ?? "") && !isReviewableCodePath(node.lang ?? "") && !(named && !node.lang)) return [];
    return [{ id: i, path: named ? label : node.lang!, status: "added" as const, additions: 0, deletions: 0, code: node.value }];
  });
}
