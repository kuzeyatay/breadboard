// What the provider's own usage meter says about a spent allowance. Only the
// subscriptions Breadboard can read a meter for (Claude, ChatGPT) answer here;
// every other provider is "unknown" and is handled by the wait policy alone.
// Reading a meter never sends a billable model request.

import { localChatmockBaseUrl } from "../chatmock-server.ts";
import { refreshChatgptUsage } from "../chatgpt-usage-refresh.ts";
import { usageLimitResetAt } from "../usage-limit-display.ts";
import { readClaudeUsageStatus } from "./usage-status.ts";
import type { UsageLimitProviderId } from "./usage-limit-wait.ts";

export interface UsageLimitMeterReading {
  /** true: a window is used up. false: the meter shows room. null: no meter. */
  spent: boolean | null;
  /** When the last spent window reopens, if the meter says. */
  resetAt: number | null;
}

const UNKNOWN: UsageLimitMeterReading = { spent: null, resetAt: null };
const FULL = 100;

async function claudeReading(now: number): Promise<UsageLimitMeterReading> {
  const status = await readClaudeUsageStatus();
  if (!status.available || !status.windows.length || ("stale" in status && status.stale)) return UNKNOWN;
  const spent = status.windows.filter(window => (window.used_percent ?? 0) >= FULL);
  if (!spent.length) return { spent: false, resetAt: null };
  const resets = spent.map(window => Date.parse(window.resets_at ?? "")).filter(at => Number.isFinite(at) && at > now);
  return { spent: true, resetAt: resets.length ? Math.max(...resets) : null };
}

async function chatgptReading(now: number): Promise<UsageLimitMeterReading> {
  const { payload } = await refreshChatgptUsage(localChatmockBaseUrl());
  if (!payload.available || payload.stale || !payload.refreshed) return UNKNOWN;
  const windows = [payload.primary, payload.secondary].filter(window => window !== undefined);
  if (!windows.length) return UNKNOWN;
  const spent = windows.filter(window => window.used_percent >= FULL);
  // A plan moved onto its reserve pool still serves requests.
  if (!spent.length || payload.reserve?.active) return { spent: payload.limit_reached === true && !payload.reserve?.active, resetAt: null };
  const resets = spent.map(window => usageLimitResetAt(payload.captured_at, window))
    .filter((at): at is number => at !== null && at > now);
  return { spent: true, resetAt: resets.length ? Math.max(...resets) : null };
}

export type UsageLimitMeter = (providerId: UsageLimitProviderId, now?: number) => Promise<UsageLimitMeterReading>;

/** Bounded: a slow meter must never hold a failing turn or the recovery sweep. */
export const readUsageLimitMeter: UsageLimitMeter = async (providerId, now = Date.now()) => {
  if (providerId !== "anthropic" && providerId !== "chatgpt") return UNKNOWN;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      providerId === "anthropic" ? claudeReading(now) : chatgptReading(now),
      new Promise<UsageLimitMeterReading>(resolve => { timer = setTimeout(() => resolve(UNKNOWN), 6_000); timer.unref?.(); }),
    ]);
  } catch {
    return UNKNOWN;
  } finally {
    clearTimeout(timer);
  }
};

async function usedPercent(providerId: UsageLimitProviderId): Promise<number | null> {
  if (providerId === "anthropic") {
    const status = await readClaudeUsageStatus();
    if (!status.available || !status.windows.length || ("stale" in status && status.stale)) return null;
    return Math.max(...status.windows.map(window => window.used_percent ?? 0));
  }
  if (providerId === "chatgpt") {
    const { payload } = await refreshChatgptUsage(localChatmockBaseUrl());
    if (!payload.available || payload.stale || !payload.refreshed) return null;
    const windows = [payload.primary, payload.secondary].filter(window => window !== undefined);
    return windows.length ? Math.max(...windows.map(window => window.used_percent)) : null;
  }
  return null;
}

/**
 * How much of the fullest usage window is spent, 0-100, or null when there is
 * no meter to read. Lets optional background work stop well before the
 * allowance the owner needs for their own chats runs out. Costs no quota.
 */
export async function readUsageUsedPercent(providerId: UsageLimitProviderId): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      usedPercent(providerId),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 6_000); timer.unref?.(); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
