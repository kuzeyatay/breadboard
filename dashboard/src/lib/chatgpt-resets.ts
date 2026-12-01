import { forgetCodexUsageReport } from "./chatgpt-codex-usage.ts";
import type { UsageLimitWindow } from "./usage-limits.ts";

/**
 * Banked rate-limit resets — the "1 reset available" OpenAI shows in the
 * ChatGPT and Codex apps. A reset is a one-time credit on one account that
 * restores its spent plan windows at once. ChatMock reads and redeems them
 * per signed-in account (`/v1/settings/resets`, `/v1/accounts/<key>/resets/consume`);
 * this is the dashboard's side of that.
 */

export interface ChatgptResetCredit {
  id: string;
  title: string | null;
  expires_at: string | null;
}

export interface ChatgptResetAccount {
  key: string;
  account: string;
  plan: string | null;
  /** The account requests are being served from right now. */
  serving: boolean;
  /** OpenAI's own count; it can exceed the detail rows in `credits`. */
  available: number;
  credits: ChatgptResetCredit[];
  primary?: UsageLimitWindow;
  secondary?: UsageLimitWindow;
  error?: string;
}

export interface ChatgptResetsPayload {
  available: boolean;
  captured_at?: string;
  accounts: ChatgptResetAccount[];
  error?: string;
}

export interface ChatgptResetResult {
  /** True when a credit was spent and the account's limits were restored. */
  consumed: boolean;
  /** OpenAI's code: `reset`, `nothing_to_reset`, `no_credit`, … */
  outcome: string;
  account?: string;
  error?: string;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function windowFrom(value: unknown): UsageLimitWindow | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.used_percent !== "number" || !Number.isFinite(record.used_percent)) return undefined;
  const window: UsageLimitWindow = { used_percent: Math.min(100, Math.max(0, record.used_percent)) };
  for (const key of ["window_minutes", "resets_in_seconds", "resets_at"] as const) {
    const number = record[key];
    if (typeof number === "number" && Number.isFinite(number)) window[key] = number;
  }
  return window;
}

/** Shape ChatMock's answer; anything malformed is dropped rather than drawn. */
export function chatgptResetsPayload(raw: unknown): ChatgptResetsPayload {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rows = Array.isArray(record.accounts) ? record.accounts : [];
  const accounts = rows.flatMap((value): ChatgptResetAccount[] => {
    if (!value || typeof value !== "object") return [];
    const row = value as Record<string, unknown>;
    const key = text(row.key);
    if (!key) return [];
    const credits = (Array.isArray(row.credits) ? row.credits : []).flatMap((entry): ChatgptResetCredit[] => {
      const credit = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      const id = text(credit.id);
      const expires = text(credit.expires_at);
      return id ? [{
        id,
        title: text(credit.title),
        expires_at: expires && Number.isFinite(Date.parse(expires)) ? expires : null,
      }] : [];
    });
    const count = typeof row.available === "number" && Number.isFinite(row.available)
      ? Math.max(0, Math.trunc(row.available)) : credits.length;
    const primary = windowFrom(row.primary);
    const secondary = windowFrom(row.secondary);
    const error = text(row.error);
    return [{
      key,
      account: text(row.account) ?? key,
      plan: text(row.plan),
      serving: row.serving === true,
      available: count,
      credits,
      ...(primary ? { primary } : {}),
      ...(secondary ? { secondary } : {}),
      ...(error ? { error } : {}),
    }];
  });
  return { available: true, captured_at: text(record.captured_at) ?? undefined, accounts };
}

function upstreamMessage(raw: unknown): string | null {
  const error = raw && typeof raw === "object" ? (raw as { error?: unknown }).error : null;
  return error && typeof error === "object" ? text((error as { message?: unknown }).message) : text(error);
}

export async function readChatgptResets(baseURL: string): Promise<ChatgptResetsPayload> {
  try {
    const response = await fetch(`${baseURL}/settings/resets`, {
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await response.json().catch(() => null);
    if (!response.ok) {
      return { available: false, accounts: [], error: upstreamMessage(raw) ?? "Could not read resets." };
    }
    return chatgptResetsPayload(raw);
  } catch {
    return { available: false, accounts: [], error: "Could not read resets." };
  }
}

/**
 * Spend one reset on `account`. `requestId` is the idempotency key for this
 * attempt — retrying with the same one cannot spend a second credit.
 */
export async function consumeChatgptReset(
  baseURL: string,
  account: string,
  options: { creditId?: string; requestId: string },
): Promise<{ status: number; result: ChatgptResetResult }> {
  try {
    const response = await fetch(`${baseURL}/accounts/${encodeURIComponent(account)}/resets/consume`, {
      method: "POST",
      cache: "no-store",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ credit_id: options.creditId ?? "", request_id: options.requestId }),
      signal: AbortSignal.timeout(45_000),
    });
    const raw = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok) {
      return {
        status: response.status === 404 || response.status === 409 ? response.status : 502,
        result: { consumed: false, outcome: "error", error: upstreamMessage(raw) ?? "Could not use the reset." },
      };
    }
    const consumed = raw?.consumed === true;
    // The usage report is cached briefly; a spent reset makes it wrong at once.
    if (consumed) forgetCodexUsageReport(baseURL);
    return {
      status: 200,
      result: { consumed, outcome: text(raw?.outcome) ?? "reset", account: text(raw?.account) ?? undefined },
    };
  } catch (error) {
    return {
      status: 502,
      result: {
        consumed: false,
        outcome: "error",
        error: error instanceof Error && error.name === "TimeoutError"
          ? "OpenAI did not answer in time. Try again — a retry cannot spend a second reset."
          : "Could not use the reset.",
      },
    };
  }
}
