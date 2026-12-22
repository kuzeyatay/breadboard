import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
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
  // A failed termination stays here until a later forced attempt confirms exit.
  private retiring = new Map<ChildProcess, Promise<void> | null>();

  async retire(children: (ChildProcess | undefined)[], force = false): Promise<void> {
    const results = await Promise.allSettled(children.map(child => {
      if (!child) return;
      const pending = this.retiring.get(child);
      if (pending) return pending;
      const stopped = Promise.resolve().then(() => stopServiceChild(child, force)).then(
        () => { this.retiring.delete(child); },
        error => { this.retiring.set(child, null); throw error; },
      );
      this.retiring.set(child, stopped);
      return stopped;
    }));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  ensure(key: string, operation: (startup: ServiceStartup) => Promise<T>): Promise<T> {
    if (this.last?.key === key) return this.last.result;
    const { signal } = this.controller;
    const result = this.tail.then(async () => {
      signal.throwIfAborted();
      if (this.retiring.size) {
        await this.retire([...this.retiring.keys()], true);
        signal.throwIfAborted();
      }
      const children: ChildProcess[] = [];
      try {
        const result = await operation({
          signal,
          own: child => {
            children.push(child);
            // These are optional diagnostic pipes. A read error can arrive
            // even after readiness or while the child is being reaped.
            child.stdout?.on("error", ignoreLogFailure);
            child.stderr?.on("error", ignoreLogFailure);
          },
        });
        signal.throwIfAborted();
        return result;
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
    const previous = this.controller;
    this.controller = new AbortController();
    this.last = undefined;
    const stopped = Promise.allSettled([this.tail, Promise.resolve().then(release)]).then(async results => {
      for (const result of results) if (result.status === "rejected") throw result.reason;
      if (this.retiring.size) await this.retire([...this.retiring.keys()], true);
    });
    // Abort listeners can request another start synchronously. Publish the
    // shutdown barrier first so that request cannot join the cancelled one.
    this.tail = stopped.catch(() => {});
    previous.abort(new DOMException("Service startup was stopped.", "AbortError"));
    return stopped;
  }
}

function ignoreLogFailure() {}

/** Some adapters only expose slow application endpoints. Check their local
 * listener without submitting work or relying on a provider. A refusal is
 * evidence of a lost listener. A busy host or local socket failure is not. */
async function acceptingConnections(origin: string, signal: AbortSignal): Promise<boolean> {
  const { hostname, port, protocol } = new URL(origin);
  if (hostname !== "127.0.0.1" || protocol !== "http:") throw new Error("Expected a local service listener.");
  const socket = createConnection({ host: hostname, port: Number(port || 80) });
  try {
    await once(socket, "connect", { signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]) });
    return true;
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") return false;
    throw new Error("Could not verify the local service listener. Try again.", { cause: error });
  } finally {
    socket.destroy();
  }
}

/** Recheck a failed health probe before disturbing a running service. */
export async function canReuseService(
  child: ChildProcess, signal: AbortSignal, probe: string | (() => Promise<boolean>),
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) return false;
    const healthy = typeof probe === "string" ? await acceptingConnections(probe, signal) : await probe();
    signal.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null) return false;
    if (healthy) return true;
    if (attempt === 0) await delay(300, undefined, { signal }).catch(() => signal.throwIfAborted());
  }
  return false;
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
 * the overall readiness deadline expires. Race the deadline as well so that a
 * probe slow to observe cancellation cannot stall the whole start queue. */
export async function waitForServiceReady(
  child: ChildProcess, signal: AbortSignal, timeoutMs: number, intervalMs: number,
  label: string, log: () => string, probe: (signal: AbortSignal) => Promise<boolean>,
): Promise<void> {
  const interrupted = new AbortController();
  const active = AbortSignal.any([signal, interrupted.signal]);
  const diagnostic = (message: string) => {
    try { return new Error(`${message} ${log().trim().slice(-400)}`.trim()); }
    catch { return new Error(message); }
  };
  const onExit = () => interrupted.abort(diagnostic(`${label} exited before readiness (${child.exitCode ?? child.signalCode}).`));
  const onError = (error: Error) => interrupted.abort(error);
  const timer = setTimeout(() => interrupted.abort(diagnostic(`${label} did not become ready in time.`)), timeoutMs);

  async function poll() {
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
  }

  child.once("exit", onExit);
  child.once("error", onError);
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(active.reason);
  try {
    if (child.exitCode !== null || child.signalCode !== null) onExit();
    active.throwIfAborted();
    active.addEventListener("abort", onAbort, { once: true });
    await Promise.race([cancelled.promise, poll()]);
    active.throwIfAborted();
  } finally {
    clearTimeout(timer);
    active.removeEventListener("abort", onAbort);
    child.removeListener("exit", onExit);
    child.removeListener("error", onError);
  }
}
