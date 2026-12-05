/** Shared shapes for messaging Claude Code and Codex sessions from Breadboard. */

export type AgentSessionProvider = "anthropic" | "chatgpt";

/**
 * steered — landed inside the turn that was already running.
 * sent    — the session was idle; it started a turn for this message.
 * queued  — the session is busy and will read it when its turn ends.
 */
export type AgentSessionDelivery = "steered" | "sent" | "queued";

export interface AgentSessionSendResult {
  delivery: AgentSessionDelivery;
  sent_at: string;
}

export interface AgentSessionReply {
  /** False once the session or thread can no longer be found. */
  running: boolean;
  working: boolean;
  reply: { text: string; at: string } | null;
}

export interface AgentSessionStartResult {
  id: string;
  name: string;
}

export interface AgentSessionStartOptions {
  provider: AgentSessionProvider;
  available: boolean;
  /** Shown instead of the form when starting is not possible. */
  reason?: string;
  folders: string[];
  /** Codex can run without a project folder; Claude Code cannot. */
  folder_optional: boolean;
}

export type AgentSessionErrorCode = "invalid" | "gone" | "busy" | "unsupported" | "untrusted" | "unavailable" | "failed";

/** An error whose message is already written for the person using Breadboard. */
export class AgentSessionError extends Error {
  code: AgentSessionErrorCode;
  constructor(code: AgentSessionErrorCode, message: string) {
    super(message);
    this.name = "AgentSessionError";
    this.code = code;
  }
}

/**
 * The offered folder a request means: its full path in any slash style or
 * letter case, or its bare name when only one offered folder has that name.
 * Never a folder that was not offered.
 */
export function matchSessionFolder(folders: readonly string[], requested: string | undefined): string | null {
  const normal = (value: string) => value.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const wanted = normal(requested ?? "");
  if (!wanted) return null;
  const exact = folders.find((folder) => normal(folder) === wanted);
  if (exact) return exact;
  if (wanted.includes("/")) return null;
  const named = folders.filter((folder) => normal(folder).split("/").at(-1) === wanted);
  return named.length === 1 ? named[0] : null;
}

export function agentSessionProviderOf(id: string): AgentSessionProvider | null {
  if (id.startsWith("claude.")) return "anthropic";
  if (id.startsWith("codex.")) return "chatgpt";
  return null;
}
