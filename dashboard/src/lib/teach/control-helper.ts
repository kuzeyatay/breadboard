import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { teachLog, teachWarn } from "./redaction.ts";

type Reply = Record<string, unknown>;
type Launch = () => ChildProcessWithoutNullStreams;
type Pending = { resolve: (value: Reply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

export function closedWithin(closed: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    void closed.then(() => { clearTimeout(timer); resolve(true); });
  });
}

/** One command channel per workflow. Only the child that owns the channel
 * can settle its requests, including during startup and shutdown. */
export class TeachControlHelper {
  private child?: ChildProcessWithoutNullStreams;
  private closed: Promise<void> = Promise.resolve();
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private stopped = false;
  private failure?: Error;
  private sequence = 0;
  private readonly pending = new Map<string, Pending>();

  private readonly label: string;
  private readonly prefix: string;
  private readonly startupMs: number;
  private readonly prepare: () => Launch | Promise<Launch>;

  constructor(label: string, prefix: string, startupMs: number, prepare: () => Launch | Promise<Launch>) {
    this.label = label;
    this.prefix = prefix;
    this.startupMs = startupMs;
    this.prepare = prepare;
  }

  private rejectPending(error: Error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private async start() {
    if (this.child && !await closedWithin(this.closed, 2_000)) throw new Error(`${this.label} is still stopping.`);
    const launch = await this.prepare();
    if (this.stopped) throw new Error("This computer backend has been stopped.");
    // Install every error listener in the same turn as spawn. On ENOENT,
    // Node emits error followed by close, with no exit event.
    const child = launch();
    this.child = child;
    this.failure = undefined;
    const fail = (error: Error) => {
      if (this.child !== child || this.failure) return;
      this.failure = error;
      this.rejectPending(error);
      if (child.pid && child.exitCode === null && child.signalCode === null && !child.killed) {
        try { child.kill(); } catch { /* close or the bounded stop will settle the process */ }
      }
    };
    child.on("error", fail);
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", fail);
    this.closed = new Promise(resolve => child.once("close", (code, signal) => {
      if (this.child === child) {
        this.rejectPending(this.failure ?? new Error(`${this.label} exited (${signal ?? code}).`));
        this.child = undefined;
      }
      resolve();
    }));
    let buffer = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let reply: Reply | null;
        try { reply = JSON.parse(line); } catch { continue; }
        if (typeof reply?.id !== "string") continue;
        const entry = this.pending.get(reply.id);
        if (!entry || this.child !== child) continue;
        this.pending.delete(reply.id);
        clearTimeout(entry.timer);
        entry.resolve(reply);
      }
      if (buffer.length > 8 * 1024 * 1024) buffer = "";
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) =>
      teachWarn("computer", `${this.label} reported a problem`, { chunk: chunk.slice(0, 2_000) }));
    try {
      const ping = await this.send({ op: "ping" }, this.startupMs);
      if (ping.ok !== true) throw new Error(typeof ping.error === "string" ? ping.error : `${this.label} could not start.`);
      teachLog("computer", `${this.label} started`);
    } catch (error) {
      if (!this.stopped) fail(error as Error);
      throw error;
    }
  }

  private send(command: Reply, timeoutMs: number): Promise<Reply> {
    const child = this.child;
    if (this.stopped || this.failure || !child?.stdin.writable || child.exitCode !== null || child.signalCode !== null) {
      return Promise.reject(this.failure ?? new Error(`${this.label} is not running.`));
    }
    const id = `${this.prefix}${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const fail = (error: Error) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => fail(new Error(`${this.label} did not answer in time.`)), timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { child.stdin.write(JSON.stringify({ ...command, id }) + "\n", error => { if (error) fail(error); }); }
      catch (error) { fail(error as Error); }
    });
  }

  async request(command: Reply): Promise<Reply> {
    if (this.stopped) throw new Error("This computer backend has been stopped.");
    if (!this.starting && (!this.child || this.failure || this.child.exitCode !== null || this.child.signalCode !== null)) {
      this.starting = this.start().finally(() => { this.starting = undefined; });
    }
    if (this.starting) await this.starting;
    return this.send(command, 30_000);
  }

  stop(): Promise<void> {
    this.stopped = true;
    return this.stopping ??= this.stopChild().catch(error => {
      this.stopping = undefined;
      throw error;
    });
  }

  private async stopChild() {
    const child = this.child;
    if (!child) return;
    this.rejectPending(new Error("The workflow was stopped."));
    try { if (child.stdin.writable) child.stdin.end('{"op":"exit","id":"exit"}\n'); }
    catch { /* The pipe closed during shutdown. Still wait for the process. */ }
    if (!await closedWithin(this.closed, 3_000)) {
      child.kill();
      if (!await closedWithin(this.closed, 2_000)) throw new Error(`${this.label} has not stopped.`);
    }
    teachLog("computer", `${this.label} stopped`);
  }

  processId(): number | null { return this.child?.pid ?? null; }
}
