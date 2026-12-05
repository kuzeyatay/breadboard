import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

export interface ServiceStartup {
  signal: AbortSignal;
  own(child: ChildProcess): void;
}

/** Serialize configuration changes. Stop cancels every request already admitted,
 * including requests queued behind a different configuration. Later requests
 * wait until both startup cleanup and shutdown of the published service finish. */
export class ServiceLifecycle<T> {
  private controller = new AbortController();
  private tail: Promise<void> = Promise.resolve();
  private last?: { key: string; result: Promise<T> };
  private retiring = new Set<ChildProcess>();

  async retire(children: (ChildProcess | undefined)[], force = false): Promise<void> {
    const results = await Promise.allSettled(children.map(async child => {
      if (!child) return;
      this.retiring.add(child);
      await stopServiceChild(child, force);
      this.retiring.delete(child);
    }));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  ensure(key: string, operation: (startup: ServiceStartup) => Promise<T>): Promise<T> {
    if (this.last?.key === key) return this.last.result;
    const { signal } = this.controller;
    const result = this.tail.then(async () => {
      signal.throwIfAborted();
      if (this.retiring.size) {
        await this.retire([...this.retiring], true);
        signal.throwIfAborted();
      }
      const children: ChildProcess[] = [];
      try {
        return await operation({ signal, own: child => children.push(child) });
      } catch (error) {
        await this.retire(children, true);
        throw error;
      }
    }).finally(() => {
      if (this.last?.result === result) this.last = undefined;
    });
    this.last = { key, result };
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  stop(release: () => Promise<void>): Promise<void> {
    this.controller.abort(new DOMException("Service startup was stopped.", "AbortError"));
    this.controller = new AbortController();
    this.last = undefined;
    const stopped = Promise.allSettled([this.tail, release()]).then(async results => {
      for (const result of results) if (result.status === "rejected") throw result.reason;
      if (this.retiring.size) await this.retire([...this.retiring], true);
    });
    this.tail = stopped.catch(() => {});
    return stopped;
  }
}

async function stopServiceChild(child: ChildProcess, force: boolean): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const failure = new AbortController();
  const signal = AbortSignal.any([failure.signal, AbortSignal.timeout(force ? 3_000 : 8_000)]);
  const exited = once(child, "exit", { signal });
  function terminate(killSignal: NodeJS.Signals) {
    try {
      child.kill(killSignal);
    } catch (error) {
      failure.abort(error);
    }
  }
  const escalate = force ? undefined : setTimeout(() => terminate("SIGKILL"), 5_000);
  try {
    terminate(force ? "SIGKILL" : "SIGTERM");
    await exited;
  } catch (error) {
    if (failure.signal.aborted) throw failure.signal.reason;
    throw new Error("Could not confirm the service process exited.", { cause: error });
  } finally {
    clearTimeout(escalate);
  }
}

/** Interrupt an in-flight HTTP probe when the process exits, Stop arrives, or
 * the overall readiness deadline expires. The probe must consume this signal. */
export async function waitForServiceReady(
  child: ChildProcess, signal: AbortSignal, timeoutMs: number, intervalMs: number,
  label: string, log: () => string, probe: (signal: AbortSignal) => Promise<boolean>,
): Promise<void> {
  const interrupted = new AbortController();
  const active = AbortSignal.any([signal, interrupted.signal]);
  const onExit = () => interrupted.abort(new Error(`${label} exited before readiness (${child.exitCode ?? child.signalCode}). ${log().trim().slice(-400)}`.trim()));
  const onError = (error: Error) => interrupted.abort(error);
  const timer = setTimeout(() => interrupted.abort(new Error(`${label} did not become ready in time. ${log().trim().slice(-400)}`.trim())), timeoutMs);
  child.once("exit", onExit);
  child.once("error", onError);
  try {
    if (child.exitCode !== null || child.signalCode !== null) onExit();
    for (;;) {
      active.throwIfAborted();
      try {
        if (await probe(active)) {
          active.throwIfAborted();
          return;
        }
      } catch {
        active.throwIfAborted();
      }
      await delay(intervalMs, undefined, { signal: active }).catch(() => active.throwIfAborted());
    }
  } finally {
    clearTimeout(timer);
    child.removeListener("exit", onExit);
    child.removeListener("error", onError);
  }
}
