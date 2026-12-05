import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";

import { AgentSessionError, type AgentSessionReply, type AgentSessionSendResult, type AgentSessionStartResult } from "./types.ts";

/**
 * Codex threads on this machine.
 *
 * Two doors, tried in this order:
 *
 * 1. The Codex desktop app. While it runs it opens a local pipe
 *    (`codex-app-tools-<id>`) that its own chats use to message each other
 *    through the bundled `codex_app` tools. A message sent this way steers a
 *    turn that is already running, and can start new threads.
 * 2. The `codex` command line, for when the app is closed: an idle thread is
 *    resumed with the message, a busy one gets it queued for the end of its
 *    turn. It cannot steer.
 *
 * Replies are read from Codex's own thread history database, which both write.
 *
 * The pipe is internal to the app, not a documented API. The app describes its
 * own tools, so the tool is checked for before it is called.
 */

const MAX_MESSAGE_CHARS = 20_000;
const APP_PIPE_PREFIX = "codex-app-tools-";
const APP_CALL_TIMEOUT_MS = 20_000;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const TOOL_NAMESPACE = "codex_app";
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type JsonObject = Record<string, unknown>;

export interface CodexOptions {
  home?: string;
  /** Absolute path of the codex command line, when one is installed. */
  executable?: string | null;
  /** Test seam: replaces the desktop app's pipe. */
  appCall?: CodexAppCall | null;
}

export type CodexAppCall = (tool: string, args: JsonObject, callerThreadId: string) => Promise<JsonObject>;

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function codexHome(home?: string): string {
  return home ? path.join(home, ".codex") : process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex");
}

export function codexThreadId(id: string): string {
  const thread = id.startsWith("codex.") ? id.slice("codex.".length) : id;
  if (!THREAD_ID.test(thread)) throw new AgentSessionError("invalid", "That is not a Codex thread.");
  return thread.toLowerCase();
}

/** Codex stores `\\?\C:\…`; everything else wants `C:\…`. */
export function plainWindowsPath(value: string): string {
  return value.replace(/^\\\\\?\\(?!UNC\\)/i, "").replace(/^\\\\\?\\UNC\\/i, "\\\\");
}

function samePath(left: string, right: string): boolean {
  const normal = (value: string) => {
    const resolved = path.resolve(plainWindowsPath(value)).replace(/[\\/]+$/, "");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normal(left) === normal(right);
}

function epochMillis(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.abs(value) < 10_000_000_000 ? value * 1000 : value;
}

function openDatabase(home: string | undefined, name: string): Database.Database | null {
  try {
    return new Database(path.join(codexHome(home), name), { readonly: true, fileMustExist: true, timeout: 250 });
  } catch {
    return null;
  }
}

interface CodexThreadRow { id: string; cwd: string; title: string | null; archived: number }

function threadRow(home: string | undefined, thread: string): CodexThreadRow | null {
  const state = openDatabase(home, "state_5.sqlite");
  if (!state) return null;
  try {
    return (state.prepare("SELECT id, cwd, title, archived FROM threads WHERE id = ?").get(thread) as CodexThreadRow | undefined) ?? null;
  } catch {
    return null;
  } finally {
    state.close();
  }
}

/**
 * A thread the desktop app will accept as "who is asking". It must be a real
 * thread, and not the one being messaged: the app never answers a thread that
 * messages itself, even though it delivers the message. Helper threads Codex
 * spawns for itself (their source is JSON) are not used.
 */
function callerThreadId(home: string | undefined, except?: string): string | null {
  const state = openDatabase(home, "state_5.sqlite");
  if (!state) return null;
  try {
    const row = state.prepare("SELECT id FROM threads WHERE archived = 0 AND id <> ? AND source NOT LIKE '{%' ORDER BY updated_at DESC LIMIT 1")
      .get(except ?? "") as { id?: string } | undefined;
    return row?.id ?? null;
  } catch {
    return null;
  } finally {
    state.close();
  }
}

/** True while the thread's newest turn is still in progress. */
export function codexThreadWorking(home: string | undefined, thread: string): boolean {
  const history = openDatabase(home, "thread_history_1.sqlite");
  if (!history) return false;
  try {
    const row = history.prepare("SELECT status FROM thread_turns WHERE thread_id = ? ORDER BY started_at DESC LIMIT 1").get(thread) as { status?: string } | undefined;
    return row?.status === "inProgress";
  } catch {
    return false;
  } finally {
    history.close();
  }
}

/** The newest final or interim message the thread itself wrote. */
export function readCodexReply(id: string, options: Pick<CodexOptions, "home"> = {}): AgentSessionReply {
  const thread = codexThreadId(id);
  const history = openDatabase(options.home, "thread_history_1.sqlite");
  if (!history) return { running: false, working: false, reply: null };
  try {
    const turn = history.prepare("SELECT status FROM thread_turns WHERE thread_id = ? ORDER BY started_at DESC LIMIT 1").get(thread) as { status?: string } | undefined;
    const row = history.prepare(`
      SELECT item_json, created_at_ms FROM thread_items
      WHERE thread_id = ? AND item_type = 'agentMessage'
      ORDER BY rollout_ordinal DESC LIMIT 1
    `).get(thread) as { item_json?: string; created_at_ms?: number } | undefined;
    let reply: AgentSessionReply["reply"] = null;
    if (row?.item_json) {
      try {
        const said = text(object(JSON.parse(row.item_json))?.text);
        if (said) reply = { text: said, at: new Date(epochMillis(row.created_at_ms) || Date.now()).toISOString() };
      } catch { /* A malformed item is treated as no reply yet. */ }
    }
    return { running: Boolean(turn) || Boolean(reply), working: turn?.status === "inProgress", reply };
  } catch {
    return { running: false, working: false, reply: null };
  } finally {
    history.close();
  }
}

async function appPipes(): Promise<string[]> {
  if (process.platform !== "win32") return [];
  try {
    return (await readdir("//./pipe/")).filter((name) => name.startsWith(APP_PIPE_PREFIX)).map((name) => `//./pipe/${name}`);
  } catch {
    return [];
  }
}

/** One length-prefixed JSON-RPC request over the desktop app's pipe. */
function pipeRequest(pipe: string, method: string, params: JsonObject, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipe);
    let received = Buffer.alloc(0);
    let settled = false;
    const finish = (error: Error | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new AgentSessionError("busy", "Codex did not answer in time. Try again.")), timeoutMs);
    socket.on("error", () => finish(new AgentSessionError("unavailable", "The Codex app is not reachable.")));
    socket.on("close", () => finish(new AgentSessionError("unavailable", "The Codex app closed the connection.")));
    socket.on("connect", () => {
      const payload = Buffer.from(JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }), "utf8");
      const header = Buffer.alloc(4);
      header.writeUInt32LE(payload.length, 0);
      socket.write(Buffer.concat([header, payload]));
    });
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 4) return;
      const length = received.readUInt32LE(0);
      if (length > MAX_FRAME_BYTES) return finish(new AgentSessionError("failed", "Codex sent an oversized answer."));
      if (received.length < 4 + length) return;
      try {
        const response = object(JSON.parse(received.subarray(4, 4 + length).toString("utf8")));
        if (response?.error) return finish(new AgentSessionError("failed", "Codex refused the request."));
        finish(null, response?.result);
      } catch {
        finish(new AgentSessionError("failed", "Codex sent an answer Breadboard could not read."));
      }
    });
  });
}

let knownTools: { pipe: string; names: Set<string> } | null = null;

/**
 * The desktop app's door, or null when the app is not running (or is a build
 * without these tools). The returned function calls one `codex_app` tool and
 * gives back its JSON result.
 */
export async function codexApp(required: readonly string[] = []): Promise<CodexAppCall | null> {
  for (const pipe of await appPipes()) {
    try {
      if (knownTools?.pipe !== pipe) {
        const listed = object(await pipeRequest(pipe, "tools/list", { threadStartKind: "all" }, 5_000));
        const names = new Set((Array.isArray(listed?.tools) ? listed.tools : [])
          .map((tool) => object(tool)).filter((tool) => tool?.namespace === TOOL_NAMESPACE)
          .map((tool) => text(tool?.name) ?? ""));
        knownTools = { pipe, names };
      }
      if (!required.every((name) => knownTools!.names.has(name))) continue;
      return async (tool, args, callerThreadId) => {
        const result = object(await pipeRequest(pipe, "tools/call", {
          arguments: args,
          callerSource: "codex",
          callId: `breadboard-${randomUUID()}`,
          namespace: TOOL_NAMESPACE,
          threadId: callerThreadId,
          tool,
          turnId: `breadboard-${randomUUID()}`,
        }, APP_CALL_TIMEOUT_MS));
        const first = object(Array.isArray(result?.contentItems) ? result.contentItems[0] : null);
        const body = text(first?.text);
        if (result?.success !== true) {
          throw new AgentSessionError("failed", body && body.length < 300 ? body : "Codex could not do that.");
        }
        try { return object(JSON.parse(body ?? "{}")) ?? {}; } catch { return {}; }
      };
    } catch (error) {
      // A pipe left behind by a closed app; try the next one.
      if (knownTools?.pipe === pipe) knownTools = null;
      void error;
    }
  }
  return null;
}

async function resolveApp(options: CodexOptions, required: readonly string[]): Promise<CodexAppCall | null> {
  return options.appCall !== undefined ? options.appCall : codexApp(required);
}

function run(executable: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { cwd, timeout: 60_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new AgentSessionError("failed", "The Codex command line could not do that."));
      else resolve(`${stdout}\n${stderr}`);
    });
  });
}

const NO_CODEX = "Open the Codex app, or install the Codex command line, to reach Codex threads.";

/**
 * Deliver one message to a thread. With the desktop app running this is the
 * same call one Codex chat uses to message another, so a working thread is
 * steered mid-turn.
 */
export async function sendCodexMessage(id: string, body: string, options: CodexOptions = {}): Promise<AgentSessionSendResult> {
  const message = body.trim();
  if (!message) throw new AgentSessionError("invalid", "Write a message first.");
  if (message.length > MAX_MESSAGE_CHARS) throw new AgentSessionError("invalid", "That message is too long to send to a thread.");
  const thread = codexThreadId(id);
  const row = threadRow(options.home, thread);
  if (!row) throw new AgentSessionError("gone", "That Codex thread no longer exists.");
  if (row.archived) throw new AgentSessionError("gone", "That Codex thread is archived.");
  const working = codexThreadWorking(options.home, thread);
  const sentAt = new Date().toISOString();

  const app = await resolveApp(options, ["send_message_to_thread"]);
  const caller = app ? callerThreadId(options.home, thread) : null;
  if (app && caller) {
    await app("send_message_to_thread", { threadId: thread, prompt: message }, caller);
    return { delivery: working ? "steered" : "sent", sent_at: sentAt };
  }

  if (!options.executable) throw new AgentSessionError("unavailable", NO_CODEX);
  if (working) {
    await run(options.executable, ["queue", "--thread", thread, "--message", message]);
    return { delivery: "queued", sent_at: sentAt };
  }
  // Resuming runs the whole turn; Breadboard reads the reply from the thread history instead of waiting here.
  const cwd = plainWindowsPath(row.cwd);
  let directory: string | undefined;
  try { if ((await stat(cwd)).isDirectory()) directory = cwd; } catch { /* Fall back to the default directory. */ }
  const child = spawn(options.executable, ["exec", "resume", "--skip-git-repo-check", thread, message], {
    cwd: directory, detached: true, stdio: "ignore", windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", () => reject(new AgentSessionError("failed", "The Codex command line could not be started.")));
    child.once("spawn", () => resolve());
  });
  child.unref();
  return { delivery: "sent", sent_at: sentAt };
}

/** Project folders Codex already knows, newest first. */
export function codexProjectFolders(options: Pick<CodexOptions, "home"> = {}): string[] {
  const state = openDatabase(options.home, "state_5.sqlite");
  if (!state) return [];
  try {
    const rows = state.prepare(`
      SELECT project_roots.path AS path FROM project_roots
      JOIN projects ON projects.id = project_roots.project_id
      ORDER BY projects.position ASC, project_roots.position ASC LIMIT 50
    `).all() as { path?: string }[];
    const seen = new Set<string>();
    return rows.map((row) => plainWindowsPath(row.path ?? "")).filter((folder) => {
      const key = folder.toLowerCase();
      if (!folder || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } catch {
    return [];
  } finally {
    state.close();
  }
}

export interface StartCodexThreadInput {
  prompt: string;
  /** A project folder, or empty for a thread without one. */
  cwd?: string;
}

/** Pull the new thread's id out of `codex exec --json` output. */
export function parseCodexExecThreadId(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    if (!line.includes("thread")) continue;
    try {
      const event = object(JSON.parse(line));
      const candidate = text(event?.thread_id) ?? text(object(event?.thread)?.id) ?? text(event?.session_id);
      if (candidate && THREAD_ID.test(candidate)) return candidate.toLowerCase();
    } catch { /* Not a JSON event. */ }
  }
  return null;
}

function startWithCommandLine(executable: string, prompt: string, cwd: string | undefined): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["exec", "--json", "--skip-git-repo-check", prompt], {
      cwd, detached: true, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    let output = "";
    let settled = false;
    const finish = (error: Error | null, thread?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The turn keeps running after Breadboard has the thread id.
      child.stdout?.removeAllListeners("data");
      child.stdout?.resume();
      child.unref();
      if (error) reject(error); else resolve(thread!);
    };
    const timer = setTimeout(() => finish(new AgentSessionError("failed", "Codex did not confirm that the thread started.")), 45_000);
    child.once("error", () => finish(new AgentSessionError("failed", "The Codex command line could not be started.")));
    child.once("exit", () => {
      const thread = parseCodexExecThreadId(output);
      finish(thread ? null : new AgentSessionError("failed", "Codex could not start a thread."), thread ?? undefined);
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-64 * 1024);
      const thread = parseCodexExecThreadId(output);
      if (thread) finish(null, thread);
    });
  });
}

/** Start a new thread with a first prompt. */
export async function startCodexThread(input: StartCodexThreadInput, options: CodexOptions = {}): Promise<AgentSessionStartResult> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new AgentSessionError("invalid", "Write what the thread should do first.");
  if (prompt.length > MAX_MESSAGE_CHARS) throw new AgentSessionError("invalid", "That prompt is too long.");
  const cwd = input.cwd?.trim() ? path.resolve(plainWindowsPath(input.cwd.trim())) : undefined;
  if (cwd) {
    try { if (!(await stat(cwd)).isDirectory()) throw new Error("not a directory"); } catch {
      throw new AgentSessionError("invalid", "That folder does not exist.");
    }
  }
  const name = prompt.replace(/\s+/g, " ").slice(0, 64);

  const app = await resolveApp(options, ["create_thread", "list_projects"]);
  const caller = app ? callerThreadId(options.home) : null;
  if (app && caller) {
    let target: JsonObject | null = cwd ? null : { type: "projectless" };
    if (cwd) {
      const listed = await app("list_projects", {}, caller);
      const project = (Array.isArray(listed.projects) ? listed.projects : []).map((entry) => object(entry))
        .find((entry) => text(entry?.path) && samePath(text(entry?.path)!, cwd) && entry?.projectKind !== "remote");
      const projectId = text(project?.projectId);
      if (projectId) target = { type: "project", projectId, environment: { type: "local" } };
    }
    if (target) {
      const created = await app("create_thread", { prompt, target }, caller);
      const thread = text(created.threadId);
      if (thread && THREAD_ID.test(thread)) return { id: `codex.${thread.toLowerCase()}`, name };
      throw new AgentSessionError("failed", "Codex is still setting the thread up. It will appear in Codex shortly.");
    }
  }

  if (!options.executable) {
    throw new AgentSessionError("unavailable", app && cwd
      ? "Codex does not have that folder as a project yet. Add it in Codex, or start the thread without a folder."
      : NO_CODEX);
  }
  const thread = await startWithCommandLine(options.executable, prompt, cwd);
  return { id: `codex.${thread}`, name };
}

/** Whether Codex can be reached at all right now, and how. */
export async function codexReach(options: CodexOptions = {}): Promise<"app" | "command-line" | null> {
  if (await resolveApp(options, ["send_message_to_thread"])) return "app";
  return options.executable ? "command-line" : null;
}
