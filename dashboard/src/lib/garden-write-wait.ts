import { setTimeout as delay } from "node:timers/promises";

/** Retry admission only. A writer that has started must never be replayed. */
export async function waitForGardenWrite<T>(
  acquire: () => T,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<T> {
  const start = Date.now();
  let backoff = 15;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return acquire();
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "GARDEN_MUTATION_BUSY") throw error;
      // A protected Learn output can be reserved for hours. Let the editor
      // keep the draft and retry between requests instead of timing out.
      const owner = (error as { conflict?: { scope?: string } }).conflict;
      const budget = owner?.scope === "learn-output" ? Math.min(timeoutMs, 1_000) : timeoutMs;
      const remaining = start + budget - Date.now();
      if (remaining <= 0) throw error;
      // Workers in other processes release their filesystem leases independently.
      await delay(Math.min(remaining, backoff + Math.random() * backoff), undefined, { signal });
      backoff = Math.min(250, backoff * 2);
    }
  }
}
