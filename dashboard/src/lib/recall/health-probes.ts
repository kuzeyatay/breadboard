import type { RecallHealth } from "./client.ts";
import type { RecallConfig } from "./config.ts";

interface Probe {
  url: string;
  key: string;
  timeoutMs: number;
  started: number;
  request: Promise<RecallHealth>;
}

let active = new WeakMap<RecallConfig, Map<number, Probe>>();

// Starting or stopping capture changes the single recorder for all observers.
// Existing callers still receive their own response. The next poll starts fresh.
export function invalidateRecorderProbes() {
  active = new WeakMap();
}

/** Join only simultaneous status polls for one owner and server configuration.
 * Never cache a result or share history, control requests or startup checks.
 * A file-backed key can rotate independently, so it always uses its own probe. */
export async function statusHealth(
  owner: number, config: RecallConfig, load: () => Promise<RecallHealth>,
): Promise<RecallHealth> {
  if (!Number.isSafeInteger(owner) || owner < 1 || !config.apiKey ||
      process.env.BREADBOARD_RECALL_SHARE_HEALTH === "0") return load();
  const byOwner = active.get(config) ?? new Map<number, Probe>();
  const current = byOwner.get(owner);
  const started = performance.now();
  if (current && current.url === config.baseUrl && current.key === config.apiKey &&
      current.timeoutMs === config.healthTimeoutMs && started - current.started < 100) {
    const result = await current.request;
    return { ...result, monitors: result.monitors?.slice() };
  }
  if (byOwner.size >= 64 && !current) return load();
  active.set(config, byOwner);
  const request = load();
  byOwner.set(owner, {
    url: config.baseUrl, key: config.apiKey, timeoutMs: config.healthTimeoutMs, request, started,
  });
  try {
    return await request;
  } finally {
    if (byOwner.get(owner)?.request === request) byOwner.delete(owner);
  }
}
