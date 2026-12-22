import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { externalRuntimePath as path } from "./external-runtime-path.ts";
import { externalRuntimeFork as fork } from "./external-runtime-process.ts";
import { externalRuntimeFilesystem as fs } from "./external-runtime-filesystem.ts";

// The lean desktop server runs from .next-desktop/standalone, but its
// workers and their imports live in the supervisor-selected checkout.
// The supervisor's canonical paths use the Windows `\\?\` namespace, and Node
// cannot start a main script spelled that way (EISDIR, lstat 'C:'): every
// reader would die on launch and Garden pages would render empty.
function nodeMainPath(file: string): string {
  return file.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[a-z]:\\)/i, "");
}

function workerEntryPath(entry: string): string {
  const development = process.env.BREADBOARD_DEVELOPMENT_DASHBOARD_DIR?.trim();
  if (development) return nodeMainPath(path.join(development, entry));
  const root = Reflect.apply(process.cwd, process, []) as string;
  const staged = path.join(root, "worker-src", entry.replace(/^src[\/]/, ""));
  return nodeMainPath(fs.existsSync(staged) ? staged : path.join(root, entry));
}

type Reply<T> = { result: T } | { error: string; code?: string; status?: number };
type BatchSource<T> = Iterator<unknown> | ((signal: AbortSignal) => Promise<Iterator<unknown> | { cached: T }>);

/** One reusable, cancellable process per reader. A full queue or a blocked
 * native call cannot occupy the HTTP event loop or spawn unlimited workers. */
export function dashboardReadWorker<Job extends object, Result>(entry: string, label: string, timeoutMs = 45_000, idleMs = 60_000) {
  let child: ChildProcess | undefined;
  let closing: ChildProcess | undefined;
  let idle: NodeJS.Timeout | undefined;
  let busy = false;
  const queue = new Set<() => void>();
  const unavailable = (message: string) => Object.assign(new Error(message), { status: 503 });

  async function acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!busy) { busy = true; return; }
    if (queue.size >= 16) throw unavailable(`${label} is busy.`);
    await new Promise<void>((resolve, reject) => {
      function start() {
        signal.removeEventListener("abort", cancel);
        resolve();
      }
      function cancel() {
        queue.delete(start);
        reject(signal.reason);
      }
      queue.add(start);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  function retire(process: ChildProcess) {
    if (child !== process) return;
    child = undefined;
    if (process.exitCode !== null || process.signalCode !== null || !process.pid) return;
    closing = process;
    process.ref();
    // On Windows a parent-initiated IPC disconnect can be followed by
    // "exit" without "close". A spawned reader's exit proves it stopped.
    process.once("exit", () => { if (closing === process) closing = undefined; });
    // Termination can fail synchronously in an abort, message or idle-timer
    // callback. Close IPC so a cooperative reader can finish, but keep the
    // replacement fenced until the original process actually closes.
    try { if (process.kill("SIGKILL")) return; } catch { /* Try IPC shutdown. */ }
    try { if (process.connected) process.disconnect(); } catch { /* Already closing. */ }
    process.unref();
  }

  function run(process: ChildProcess, job: Job, signal: AbortSignal, batches?: Iterator<unknown>): Promise<Result> {
    process.ref();
    process.channel?.ref();
    return new Promise((resolve, reject) => {
      let settled = false;
      function cleanup() {
        settled = true;
        signal.removeEventListener("abort", abort);
        process.off("error", fail);
        process.off("exit", lost);
        process.off("disconnect", lost);
        process.off("message", receive);
        process.unref();
        process.channel?.unref();
      }
      function fail(error: unknown) {
        if (settled) return;
        cleanup();
        retire(process);
        reject(error);
      }
      function abort() { fail(signal.reason); }
      function lost() { fail(unavailable(`${label} worker disconnected.`)); }
      function receive(reply: Reply<Result> | { nextBatch: true }) {
        if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
          return fail(unavailable(`${label} worker returned an invalid response.`));
        }
        if ("nextBatch" in reply) {
          if (reply.nextBatch !== true || !batches) {
            return fail(unavailable(`${label} worker requested unexpected input.`));
          }
          try {
            // Only serialize another batch after the worker finishes the previous one.
            const batch = batches.next();
            signal.throwIfAborted();
            process.send(batch.done ? { done: true } : { batch: batch.value }, error => { if (error) fail(error); });
          } catch (error) { fail(error); }
          return;
        }
        if ("error" in reply && typeof reply.error === "string") {
          cleanup();
          reject(Object.assign(new Error(reply.error), { code: reply.code, status: reply.status }));
        } else if ("result" in reply) {
          cleanup();
          resolve(reply.result);
        } else {
          fail(unavailable(`${label} worker returned an invalid response.`));
        }
      }
      process.once("error", fail);
      process.once("exit", lost);
      process.once("disconnect", lost);
      process.on("message", receive);
      signal.addEventListener("abort", abort, { once: true });
      try { process.send(job, error => { if (error) fail(error); }); }
      catch (error) { fail(error); }
    });
  }

  return async (job: Job, requestSignal?: AbortSignal, source?: BatchSource<Result>): Promise<Result> => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline;
    try {
      await acquire(signal);
      try {
        clearTimeout(idle);
        // A queued index request must not load a Garden into memory while another one is being written.
        const batches = typeof source === "function" ? await source(signal) : source;
        signal.throwIfAborted();
        if (batches && "cached" in batches) return batches.cached;
        if (child && !child.connected) retire(child);
        if (closing) await once(closing, "exit", { signal });
        signal.throwIfAborted();
        if (!child?.connected) {
          child = fork(workerEntryPath(entry), [], {
            execArgv: ["--experimental-strip-types"], serialization: "advanced",
            stdio: ["ignore", "ignore", "inherit", "ipc"],
          });
          // A failed kill can emit an error after its request has already
          // settled. Keep that event on the child instead of crashing Next.
          child.on("error", () => {});
        }
        return await run(child, job, signal, batches);
      } finally {
        const next = queue.values().next().value;
        if (next) { queue.delete(next); next(); }
        else {
          busy = false;
          if (child) {
            const current = child;
            idle = setTimeout(() => retire(current), idleMs).unref();
          }
        }
      }
    } catch (error) {
      if (deadline.aborted) throw unavailable(`${label} timed out.`);
      throw error;
    }
  };
}
