import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, readFile, readdir, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { AgentSessionError, type AgentSessionReply, type AgentSessionSendResult, type AgentSessionStartResult } from "./types.ts";

/**
 * Claude Code sessions on this machine.
 *
 * Every running session writes `<profile>/sessions/<pid>.json` (the registry
 * the notch already reads) and, beside it, `<pid>.<hash>.key` holding a
 * one-time token. The record names a local inbox: a named pipe on Windows, a
 * socket file elsewhere. One Claude session messages another by writing two
 * JSON lines there: the token, then the message. Breadboard does the same, so
 * the message arrives exactly as a message from another session would.
 *
 * This is Claude Code's own session-to-session channel, not a documented API.
 * Sessions publish `peerProtocol`; anything other than the version this file
 * was written against is refused rather than guessed at.
 */

export const CLAUDE_PEER_PROTOCOL = 1;
const MAX_MESSAGE_CHARS = 20_000;
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const SEND_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 90_000;
const WRAPPER = "cross-session-message";

type JsonObject = Record<string, unknown>;

export interface ClaudeSessionRecord {
  /** The id the notch shows this session under. */
  id: string;
  profile: string;
  pid: number;
  sessionId?: string;
  name?: string;
  cwd: string;
  status?: string;
  socket?: string;
  peerProtocol?: number;
}

export interface ClaudeSessionOptions {
  home?: string;
  isProcessAlive?: (pid: number) => boolean;
}

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return object(error)?.code === "EPERM";
  }
}

/**
 * Every Claude configuration folder on this machine: `~/.claude`, sibling
 * `~/.claude-*` profiles, and the per-account folders Breadboard keeps under
 * `<root>/.breadboard/accounts/` (see scripts/claude-profiles.mjs).
 */
export async function claudeProfileDirs(home: string = os.homedir()): Promise<string[]> {
  let roots: string[];
  try {
    roots = (await readdir(home, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && (entry.name === ".claude" || entry.name.startsWith(".claude-")))
      .map((entry) => path.join(home, entry.name))
      .sort();
  } catch {
    roots = [path.join(home, ".claude")];
  }
  const profiles: string[] = [];
  for (const root of roots.slice(0, 32)) {
    profiles.push(root);
    try {
      const accounts = path.join(root, ".breadboard", "accounts");
      for (const entry of (await readdir(accounts, { withFileTypes: true })).slice(0, 64)) {
        if (entry.isDirectory()) profiles.push(path.join(accounts, entry.name));
      }
    } catch { /* This root has no Breadboard accounts. */ }
  }
  return profiles;
}

export function claudeSessionId(profile: string, record: { sessionId?: string; pid: number }): string {
  return `claude.${path.basename(profile)}.${record.sessionId ?? record.pid}`;
}

/** Live sessions across every profile, as the registry describes them. */
export async function listClaudeSessions(options: ClaudeSessionOptions = {}): Promise<ClaudeSessionRecord[]> {
  const alive = options.isProcessAlive ?? processAlive;
  const sessions: ClaudeSessionRecord[] = [];
  for (const profile of await claudeProfileDirs(options.home)) {
    const registry = path.join(profile, "sessions");
    let files;
    try { files = await readdir(registry, { withFileTypes: true }); } catch { continue; }
    for (const entry of files.slice(0, 400)) {
      if (!entry.isFile() || !/^\d+\.json$/.test(entry.name)) continue;
      let record: JsonObject | null = null;
      try {
        const data = await readFile(path.join(registry, entry.name), "utf8");
        if (data.length > 128 * 1024) continue;
        record = object(JSON.parse(data));
      } catch { continue; }
      const pid = typeof record?.pid === "number" ? record.pid : NaN;
      const cwd = text(record?.cwd);
      if (!record || !Number.isSafeInteger(pid) || !cwd || !alive(pid)) continue;
      const sessionId = text(record.sessionId);
      sessions.push({
        id: claudeSessionId(profile, { sessionId, pid }),
        profile,
        pid,
        sessionId,
        name: text(record.name),
        cwd,
        status: text(record.status),
        socket: text(record.messagingSocketPath),
        peerProtocol: typeof record.peerProtocol === "number" ? record.peerProtocol : undefined,
      });
    }
  }
  return sessions;
}

/** Only a local inbox is ever written to: a `\\.\pipe\…` name, or an absolute socket file. */
export function isLocalInboxPath(socket: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return /^\\\\[.?]\\pipe\\[^\\/]+(?:\\[^\\/. ][^\\/]*)?$/.test(socket) && !/[. ]$/.test(socket);
  return path.posix.isAbsolute(socket) && socket.endsWith(".sock") && !socket.includes("\0");
}

/** Why a session cannot be messaged, or null when it can. */
export function claudeMessagingBlocker(session: Pick<ClaudeSessionRecord, "socket" | "peerProtocol">): string | null {
  if (!session.socket) return "This Claude Code session has no inbox. Update Claude Code, then start the session again.";
  if (session.peerProtocol !== CLAUDE_PEER_PROTOCOL) {
    return "This Claude Code version uses a messaging format Breadboard does not know yet.";
  }
  if (!isLocalInboxPath(session.socket)) return "This Claude Code session's inbox is not a local address.";
  return null;
}

/** A body can never close the wrapper early or open a nested one. */
export function claudeMessageEnvelope(body: string, fromName = "Breadboard"): string {
  const safe = body.replace(new RegExp(`<(?=/?${WRAPPER})`, "gi"), "<\\");
  const name = fromName.replace(/["<>\r\n]/g, "").trim() || "Breadboard";
  return `<${WRAPPER} from-name="${name}">\n${safe}\n</${WRAPPER}>`;
}

async function inboxToken(session: ClaudeSessionRecord): Promise<string | undefined> {
  const registry = path.join(session.profile, "sessions");
  let names: string[];
  try { names = await readdir(registry); } catch { return undefined; }
  const prefix = `${session.pid}.`;
  const keys = names.filter((name) => name.startsWith(prefix) && /^\d+\.[0-9a-f]{64}\.key$/.test(name));
  let newest: { token: string; at: number } | undefined;
  for (const name of keys) {
    try {
      const file = path.join(registry, name);
      const info = await stat(file);
      if (info.size > 4096) continue;
      const token = text(object(JSON.parse(await readFile(file, "utf8")))?.peerToken);
      if (token && /^[0-9a-f]{32}$/.test(token) && (!newest || info.mtimeMs > newest.at)) newest = { token, at: info.mtimeMs };
    } catch { /* Try the next key file. */ }
  }
  return newest?.token;
}

function writeToInbox(socket: string, payload: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = net.connect({ path: socket });
    let failed = false;
    const fail = (error: Error) => { failed = true; client.destroy(); reject(error); };
    client.setTimeout(SEND_TIMEOUT_MS, () => fail(new AgentSessionError("busy", "The Claude Code session did not accept the message in time. Try again.")));
    client.on("error", (error) => {
      const code = object(error)?.code;
      fail(code === "ENOENT" || code === "ECONNREFUSED"
        ? new AgentSessionError("gone", "That Claude Code session is no longer running.")
        : new AgentSessionError("failed", "Could not reach the Claude Code session."));
    });
    client.on("connect", () => { client.write(payload); client.end(); });
    client.on("close", () => { if (!failed) resolve(); });
  });
}

export async function findClaudeSession(id: string, options: ClaudeSessionOptions = {}): Promise<ClaudeSessionRecord> {
  const session = (await listClaudeSessions(options)).find((candidate) => candidate.id === id);
  if (!session) throw new AgentSessionError("gone", "That Claude Code session is no longer running.");
  return session;
}

/**
 * Deliver one message. A working session reads it at its next step; an idle
 * one wakes and answers. Either way Claude shows it as coming from another
 * session named Breadboard, so it never counts as approval for a permission
 * prompt.
 */
export async function sendClaudeMessage(
  id: string,
  body: string,
  options: ClaudeSessionOptions = {},
): Promise<AgentSessionSendResult> {
  const message = body.trim();
  if (!message) throw new AgentSessionError("invalid", "Write a message first.");
  if (message.length > MAX_MESSAGE_CHARS) throw new AgentSessionError("invalid", "That message is too long to send to a session.");
  const session = await findClaudeSession(id, options);
  const blocker = claudeMessagingBlocker(session);
  if (blocker) throw new AgentSessionError("unsupported", blocker);
  const token = await inboxToken(session);
  // Windows inboxes drop anything unauthenticated without saying so.
  if (!token && process.platform === "win32") {
    throw new AgentSessionError("unsupported", "This Claude Code session has not published its inbox key yet. Try again in a moment.");
  }
  const sentAt = Date.now();
  const line = JSON.stringify({
    msgV: 1,
    msg_id: randomUUID(),
    type: "user",
    message: { role: "user", content: claudeMessageEnvelope(message) },
    priority: "next",
  });
  await writeToInbox(session.socket!, `${token ? `${JSON.stringify({ type: "auth", token })}\n` : ""}${line}\n`);
  const working = /^(busy|running|working)$/i.test(session.status ?? "");
  return { delivery: working ? "steered" : "sent", sent_at: new Date(sentAt).toISOString() };
}

async function tail(filename: string): Promise<string | null> {
  let handle;
  try {
    const info = await stat(filename);
    if (!info.isFile()) return null;
    handle = await open(filename, "r");
    const length = Math.min(info.size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, Math.max(0, info.size - length));
    return buffer.toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function transcriptFile(profile: string, sessionId: string): Promise<string | null> {
  const projects = path.join(profile, "projects");
  try {
    for (const folder of (await readdir(projects, { withFileTypes: true })).slice(0, 4_000)) {
      if (!folder.isDirectory()) continue;
      const candidate = path.join(projects, folder.name, `${sessionId}.jsonl`);
      try { if ((await stat(candidate)).isFile()) return candidate; } catch { /* next folder */ }
    }
  } catch { /* No transcripts yet. */ }
  return null;
}

/** The newest thing the session itself said, from the tail of its transcript. */
export function parseClaudeLatestReply(transcriptTail: string): { text: string; at: string } | null {
  const lines = transcriptTail.split(/\r?\n/).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let record: JsonObject | null = null;
    try { record = object(JSON.parse(lines[index])); } catch { continue; }
    if (!record || record.isSidechain === true || record.type !== "assistant") continue;
    const content = object(record.message)?.content;
    if (!Array.isArray(content)) continue;
    const said = content.map((block) => object(block)).filter((block) => block?.type === "text")
      .map((block) => text(block?.text) ?? "").filter(Boolean).join("\n\n");
    const at = text(record.timestamp);
    if (said && at) return { text: said, at };
  }
  return null;
}

export async function readClaudeReply(id: string, options: ClaudeSessionOptions = {}): Promise<AgentSessionReply> {
  const session = (await listClaudeSessions(options)).find((candidate) => candidate.id === id);
  if (!session) return { running: false, working: false, reply: null };
  const file = session.sessionId ? await transcriptFile(session.profile, session.sessionId) : null;
  const transcript = file ? await tail(file) : null;
  return {
    running: true,
    working: /^(busy|running|working)$/i.test(session.status ?? ""),
    reply: transcript ? parseClaudeLatestReply(transcript) : null,
  };
}

/** Folders Claude Code will start a background session in: ones the user already trusted. */
export async function claudeTrustedFolders(profile: string): Promise<string[]> {
  const folders = new Map<string, string>();
  for (const file of [path.join(profile, ".claude.json"), path.join(path.dirname(profile), ".claude.json")]) {
    try {
      // turbopackIgnore: this path is only known at run time. Unmarked, the
      // bundler treats it as "any .claude.json in the project", sweeps tens of
      // thousands of files into both routes that reach this module, and the
      // build dies with "Two or more assets ... same output path".
      const projects = object(object(JSON.parse(await readFile(/* turbopackIgnore: true */ file, "utf8")))?.projects);
      for (const [folder, settings] of Object.entries(projects ?? {})) {
        if (object(settings)?.hasTrustDialogAccepted !== true) continue;
        const resolved = path.resolve(folder);
        const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
        if (!folders.has(key)) folders.set(key, resolved);
      }
    } catch { /* This profile has no project settings. */ }
    // `<home>/.claude.json` only describes the default profile.
    if (path.basename(profile) !== ".claude") break;
  }
  const existing: string[] = [];
  for (const folder of folders.values()) {
    try { if ((await stat(folder)).isDirectory()) existing.push(folder); } catch { /* Folder is gone. */ }
  }
  return existing.sort((left, right) => left.localeCompare(right));
}

export interface StartClaudeSessionInput {
  /** Absolute path of the claude executable. */
  executable: string;
  /** The configuration folder to run under (a profile from claudeProfileDirs). */
  profile: string;
  cwd: string;
  prompt: string;
  name?: string;
}

/** `backgrounded · fae5034f · my-name`; the name is only printed when the session was given one. */
export function parseClaudeBackgroundStart(output: string): { short: string; name?: string } | null {
  const match = /backgrounded\s+\S+\s+([0-9a-f]{6,12})\b(?:[ \t]+\S+[ \t]+(\S[^\r\n]*))?/i.exec(output);
  if (!match) return null;
  const name = match[2]?.trim();
  return name ? { short: match[1], name } : { short: match[1] };
}

/** Start a background session (`claude --bg`), which then shows up in the registry like any other. */
export async function startClaudeSession(input: StartClaudeSessionInput): Promise<AgentSessionStartResult> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new AgentSessionError("invalid", "Write what the session should do first.");
  if (prompt.length > MAX_MESSAGE_CHARS) throw new AgentSessionError("invalid", "That prompt is too long.");
  try { if (!(await stat(input.cwd)).isDirectory()) throw new Error("not a directory"); } catch {
    throw new AgentSessionError("invalid", "That folder does not exist.");
  }
  const args = ["--bg"];
  const name = input.name?.replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 48);
  if (name) args.push("-n", name);
  args.push(prompt);
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: input.profile };
  // A session Breadboard starts must not inherit the identity of one it runs inside.
  for (const key of Object.keys(env)) if (/^CLAUDE_CODE_(SESSION|ENTRYPOINT|SSE_PORT)|^CLAUDECODE$/i.test(key)) delete env[key];
  const output = await new Promise<string>((resolve, reject) => {
    execFile(input.executable, args, { cwd: input.cwd, env, timeout: START_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
        if (/Workspace not trusted/i.test(combined)) {
          reject(new AgentSessionError("untrusted", "Claude Code has not been allowed to work in that folder yet. Open Claude Code there once and accept its trust prompt."));
        } else if (error && !parseClaudeBackgroundStart(combined)) {
          reject(new AgentSessionError("failed", "Claude Code could not start a session."));
        } else resolve(combined);
      });
  });
  const started = parseClaudeBackgroundStart(output);
  if (!started) throw new AgentSessionError("failed", "Claude Code did not confirm that the session started.");
  const fallbackName = prompt.replace(/\s+/g, " ").slice(0, 64);
  // The registry record appears a moment after the command returns.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const session = (await listClaudeSessions()).find((candidate) =>
      candidate.profile === input.profile && candidate.sessionId?.startsWith(started.short));
    if (session) return { id: session.id, name: session.name ?? started.name ?? fallbackName };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new AgentSessionError("failed", "Claude Code started the session, but it has not appeared yet. List the sessions again in a moment.");
}
