/** The URL and account are already held by the session. This record never
 * carries page text, draft contents, arbitrary selectors or network targets. */
export interface TabViewState {
  version: 1;
  revision: string;
  panel?: string;
  thread?: string;
  anchor?: string;
  offset?: number;
  page?: number;
  zoom?: number;
  focus?: string;
}

export function acceptsViewState(url: string, origin: string): boolean {
  try {
    const target = new URL(url, origin);
    if (!/^https?:$/.test(target.protocol) || target.username || target.password ||
        target.origin !== new URL(origin).origin) return false;
    const route = target.pathname.replace(/\/$/, "");
    return route === "/settings" || route === "/profile" ||
      /^\/gardens\/[^/]+\/pdf\/[^/]+$/.test(route) ||
      (/^\/gardens\/[^/]+$/.test(route) && !!target.searchParams.get("chat"));
  } catch { return false; }
}

const identifier = /^[a-zA-Z0-9._:-]{1,192}$/;
export function readViewState(input: unknown): TabViewState | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const data = input as Record<string, unknown>;
  if (data.version !== 1 || typeof data.revision !== "string" || !identifier.test(data.revision)) return;
  const result: TabViewState = { version: 1, revision: data.revision };
  for (const field of ["panel", "thread", "anchor", "focus"] as const) {
    const value = data[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || !identifier.test(value)) return;
    result[field] = value;
  }
  for (const field of ["offset", "page", "zoom"] as const) {
    const value = data[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) return;
    if (field === "offset" && Math.abs(value) > 1e8) return;
    if (field === "zoom" && (value < 0.1 || value > 20)) return;
    if (field === "page" && (!Number.isInteger(value) || value < 1 || value > 10_000_000)) return;
    result[field] = value;
  }
  return result;
}

export function savedViewState(url: string, origin: string, input: unknown): { viewState?: TabViewState } {
  const viewState = input && acceptsViewState(url, origin) ? readViewState(input) : undefined;
  return viewState ? { viewState } : {};
}

export interface ReturnCost {
  activations: number;
  unloadedAt?: number;
  reopenedAt?: number;
  restoreMs?: number;
  startedAt?: number;
}

export type SparePressure = "normal" | "small" | "empty";

/** Reuse the Windows document thresholds for optional, unused guests. Recovery
 * uses the same 256 MiB margin as the surface governor. No change to admission. */
export function sparePressure(previous: SparePressure, headroomMiB: number | null): SparePressure {
  if (headroomMiB === null) return "normal";
  if (headroomMiB < 4096 || (previous === "empty" && headroomMiB < 4352)) return "empty";
  if (headroomMiB < 8192 || (previous !== "normal" && headroomMiB < 8448)) return "small";
  return "normal";
}

export function evictionScore(tab: { backgroundSince?: number; returns?: ReturnCost }, now: number,
                              exclusiveKiB: number): number {
  const minutes = Math.min(60, Math.max(0, now - (tab.backgroundSince ?? now)) / 60_000);
  const uses = Math.min(50, tab.returns?.activations ?? 0);
  const cost = Math.min(10_000, tab.returns?.restoreMs ?? 250);
  return (exclusiveKiB + 1) * (1 + minutes) / ((1 + uses) * (100 + cost));
}

/** Process-private memory is an upper bound. Never assign a shared renderer's
 * private bytes to each document, including guests from other windows. */
export function exclusiveRendererKiB(owners: Iterable<number>, metrics: Iterable<{ pid: number; memory: { privateBytes?: number } }>): Map<number, number> {
  const counts = new Map<number, number>();
  for (const pid of owners) counts.set(pid, (counts.get(pid) ?? 0) + 1);
  const result = new Map<number, number>();
  for (const { pid, memory } of metrics) {
    if (pid > 0 && counts.get(pid) === 1 && memory.privateBytes && memory.privateBytes > 0) result.set(pid, memory.privateBytes);
  }
  return result;
}

/** One compact counter per outcome. No URLs, document or account identifiers. */
export function lifecycleCounts() {
  return { candidates: 0, predicted: 0, unloaded: 0, reopened30s: 0, reopened5m: 0,
    restored: 0, rejected: 0, cancelled: 0, sleeps: 0, wakes: 0, wakeFailures: 0,
    waitMs: 0, waits: 0, prepared: 0, preparationHits: 0, preparationMisses: 0 };
}

export async function boundedProbe<T>(probe: Promise<T>, timeoutMs = 1000): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
    timer.unref();
  });
  return Promise.race([probe.catch(() => undefined), timeout]).finally(() => clearTimeout(timer));
}

/** A route may finish loading just after the host tried to restore it.
 * The page's readiness hint permits one extra attempt between deadlines.
 * It never authorizes a restore. The host revalidates the current owner,
 * selection and document before every probe, including the early one. */
export class RestoreAttempt extends AbortController {
  private static sequence = 0;
  readonly ticket = ++RestoreAttempt.sequence;
  private ready = false;
  private used = false;
  private interrupt?: () => void;

  pageReady() {
    if (this.used || this.signal.aborted) return;
    this.ready = true;
    this.interrupt?.();
  }

  private wait(ms: number): Promise<void> {
    if (this.signal.aborted || this.ready || ms <= 0) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.signal.removeEventListener("abort", finish);
        this.interrupt = undefined;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.interrupt = finish;
      this.signal.addEventListener("abort", finish, { once: true });
    });
  }

  async *probes(delays: readonly number[] = [0, 40, 80, 160, 320, 500, 750, 1000, 1500]) {
    for (const delay of delays) {
      if (this.signal.aborted) return;
      if (delay) {
        const due = performance.now() + delay;
        await this.wait(delay);
        if (this.signal.aborted) return;
        if (this.ready) {
          this.ready = false;
          this.used = true;
          yield "progress";
          // A false signal must not shorten the original recovery window.
          const remaining = due - performance.now();
          if (remaining <= 0) continue;
          await this.wait(remaining);
        }
      }
      if (!this.signal.aborted) yield "scheduled";
    }
  }
}
