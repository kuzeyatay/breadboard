import { claudeRoot, profileDir, servingProfile } from "../../../scripts/claude-profiles.mjs";
import { resolveHostExecutable } from "../../../scripts/host-path.mjs";
import { claudeExecutable } from "../claude-code-agent/run-manager.ts";
import { readClaudeNotchActivity, readCodexNotchActivity } from "../notch-agent-activity.ts";
import { claudeTrustedFolders, readClaudeReply, sendClaudeMessage, startClaudeSession } from "./claude.ts";
import { codexProjectFolders, codexReach, readCodexReply, sendCodexMessage, startCodexThread, type CodexOptions } from "./codex.ts";
import {
  AgentSessionError,
  agentSessionProviderOf,
  matchSessionFolder,
  type AgentSessionProvider,
  type AgentSessionReply,
  type AgentSessionSendResult,
  type AgentSessionStartOptions,
  type AgentSessionStartResult,
} from "./types.ts";

export * from "./types.ts";

/**
 * The one place the dashboard reaches Claude Code and Codex sessions that
 * Breadboard did not start itself: send a message, read the answer, start a
 * new one. Session ids are the ones the notch lists (`claude.…`, `codex.…`).
 */

function codexOptions(): CodexOptions {
  return { executable: resolveHostExecutable("codex") };
}

/** The Claude configuration folder Breadboard's own Claude Code runs use right now. */
function claudeProfile(): string {
  const root = claudeRoot();
  return profileDir(root, servingProfile(root) ?? "default");
}

export interface AgentSessionSummary {
  id: string;
  product: "Claude Code" | "Codex";
  name: string;
  state: "working" | "waiting" | "complete" | "idle";
  detail: string;
  since: string;
  can_message: boolean;
}

/** Every Claude Code session running on this machine, and the Codex threads that are working or were used in the last day. */
export async function listAgentSessions(): Promise<AgentSessionSummary[]> {
  const [claude, codex] = await Promise.all([
    readClaudeNotchActivity(),
    Promise.resolve().then(() => readCodexNotchActivity({ includeRecent: true })),
  ]);
  const row = (product: AgentSessionSummary["product"]) => (session: (typeof claude)[number]): AgentSessionSummary => ({
    id: session.id,
    product,
    name: session.name,
    state: session.state,
    detail: session.state === "waiting" && session.waiting_for ? session.waiting_for : session.detail,
    since: session.since,
    can_message: session.can_message === true,
  });
  return [...claude.map(row("Claude Code")), ...codex.map(row("Codex"))];
}

/**
 * The session's newest answer. With `after`, waits (up to `waitMs`) for an
 * answer written after that moment and for the session to stop working, so a
 * caller can send a message and collect what came back in one step.
 */
export async function awaitAgentSessionReply(
  id: string,
  options: { after?: string; waitMs?: number } = {},
): Promise<AgentSessionReply & { answered: boolean }> {
  const after = Date.parse(options.after ?? "");
  const deadline = Date.now() + Math.min(Math.max(options.waitMs ?? 0, 0), 120_000);
  for (;;) {
    const current = await readAgentSessionReply(id);
    const answered = !Number.isFinite(after) || (current.reply !== null && Date.parse(current.reply.at) >= after);
    if (!current.running || (answered && !current.working) || Date.now() >= deadline) return { ...current, answered };
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  }
}

export async function sendAgentSessionMessage(id: string, message: string): Promise<AgentSessionSendResult> {
  const provider = agentSessionProviderOf(id);
  if (provider === "anthropic") return sendClaudeMessage(id, message);
  if (provider === "chatgpt") return sendCodexMessage(id, message, codexOptions());
  throw new AgentSessionError("invalid", "That session cannot be messaged from Breadboard.");
}

export async function readAgentSessionReply(id: string): Promise<AgentSessionReply> {
  const provider = agentSessionProviderOf(id);
  if (provider === "anthropic") return readClaudeReply(id);
  if (provider === "chatgpt") return readCodexReply(id);
  throw new AgentSessionError("invalid", "That session cannot be read from Breadboard.");
}

export async function agentSessionStartOptions(provider: AgentSessionProvider): Promise<AgentSessionStartOptions> {
  if (provider === "anthropic") {
    if (!claudeExecutable()) {
      return { provider, available: false, reason: "Claude Code is not installed. Set it up in Settings under Models.", folders: [], folder_optional: false };
    }
    const folders = await claudeTrustedFolders(claudeProfile());
    return folders.length
      ? { provider, available: true, folders, folder_optional: false }
      : { provider, available: false, reason: "Open Claude Code in a folder once and accept its trust prompt. That folder then appears here.", folders, folder_optional: false };
  }
  const reach = await codexReach(codexOptions());
  if (!reach) {
    return { provider, available: false, reason: "Open the Codex app, or install the Codex command line, to start Codex threads.", folders: [], folder_optional: true };
  }
  return { provider, available: true, folders: codexProjectFolders(), folder_optional: true };
}

export async function startAgentSession(
  provider: AgentSessionProvider,
  input: { prompt: string; cwd?: string },
): Promise<AgentSessionStartResult> {
  if (provider === "anthropic") {
    const executable = claudeExecutable();
    if (!executable) throw new AgentSessionError("unavailable", "Claude Code is not installed. Set it up in Settings under Models.");
    const profile = claudeProfile();
    const trusted = await claudeTrustedFolders(profile);
    const folder = matchSessionFolder(trusted, input.cwd);
    if (!folder) {
      throw new AgentSessionError("untrusted", trusted.length
        ? `Claude Code can start in: ${trusted.join(", ")}. Pick one of those folders.`
        : "Open Claude Code in a folder once and accept its trust prompt before starting a session there.");
    }
    return startClaudeSession({ executable, profile, cwd: folder, prompt: input.prompt });
  }
  const requested = input.cwd?.trim();
  const projects = codexProjectFolders();
  const cwd = requested ? matchSessionFolder(projects, requested) : undefined;
  if (requested && !cwd) {
    throw new AgentSessionError("invalid", projects.length
      ? `Codex projects are: ${projects.join(", ")}. Pick one of those folders, or start without a folder.`
      : "Codex has no project folders yet. Start without a folder.");
  }
  return startCodexThread({ prompt: input.prompt, cwd: cwd ?? undefined }, codexOptions());
}
