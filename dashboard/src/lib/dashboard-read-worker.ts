import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { externalRuntimePath as path } from "./external-runtime-path.ts";
import { externalRuntimeFork as fork } from "./external-runtime-process.ts";
import { externalRuntimeFilesystem as fs } from "./external-runtime-filesystem.ts";

// Packaged builds stage dashboard/src beside the standalone server as worker-src;
// development runs the checkout's src. Keep both paths opaque to the tracer.
function workerEntryPath(entry: string): string {
  const root = Reflect.apply(process.cwd, process, []) as string;
  const staged = path.join(root, "worker-src", entry.replace(/^src[\/]/, ""));
  return fs.existsSync(staged) ? staged : path.join(root, entry);
}

type Reply<T> = { result: T } | { error: string; code?: string; status?: number };

/** One reusable, cancellable process per reader. A full queue or a blocked
 * native call cannot occupy the HTTP event loop or spawn unlimited workers. */
export function dashboardReadWorker<Job extends object, Result>(entry: string, label: string, timeoutMs = 45_000) {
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
    process.once("close", () => { if (closing === process) closing = undefined; });
    if (!process.kill("SIGKILL")) process.unref();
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
        if ("nextBatch" in reply) {
          try {
            if (!batches) throw new Error(`${label} requested unexpected input.`);
            // Only serialize another batch after the worker finishes the previous one.
            const batch = batches.next();
            signal.throwIfAborted();
            process.send(batch.done ? { done: true } : { batch: batch.value }, error => { if (error) fail(error); });
          } catch (error) { fail(error); }
          return;
        }
        cleanup();
        if ("error" in reply) reject(Object.assign(new Error(reply.error), { code: reply.code, status: reply.status }));
        else resolve(reply.result);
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

  return async (job: Job, requestSignal?: AbortSignal, batches?: Iterator<unknown>): Promise<Result> => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = requestSignal ? AbortSignal.any([requestSignal, deadline]) : deadline;
    try {
      await acquire(signal);
      try {
        clearTimeout(idle);
        if (child && !child.connected) retire(child);
        if (closing) await once(closing, "close", { signal });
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
            idle = setTimeout(() => retire(current), 60_000).unref();
          }
        }
      }
    } catch (error) {
      if (deadline.aborted) throw unavailable(`${label} timed out.`);
      throw error;
    }
  };
}
