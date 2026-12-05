import {
  usageLimitRowsWithFiveHour,
  usageLimitResetAt,
  usageReserveModelLabel,
  usageReserveRows,
  type DisplayUsageLimitReserve,
  type DisplayUsageLimitWindow,
} from "./usage-limit-display.ts";
import type { ChatgptResetAccount, ChatgptResetResult, ChatgptResetsPayload } from "./chatgpt-resets.ts";

export type NotchProviderId = "anthropic" | "chatgpt" | "google";
export interface NotchProvider { id: NotchProviderId; label: string; models: string[] }
export type NotchActivityState = "working" | "waiting" | "complete" | "idle";
export interface NotchActivitySession {
  id: string;
  name: string;
  detail: string;
  state: NotchActivityState;
  waiting_for?: string;
  since: string;
  /** Breadboard can send this session a message (see lib/agent-sessions). */
  can_message?: boolean;
}
export interface NotchActivityPayload {
  captured_at: string;
  providers: Partial<Record<NotchProviderId, NotchActivitySession[]>>;
}
export interface NotchUsagePayload {
  provider?: NotchProviderId;
  available?: boolean;
  captured_at?: string;
  stale?: boolean;
  error?: string;
  refresh_error?: string;
  retry_at?: string;
  model_unavailable?: boolean;
  unavailable_model?: string;
  recovery_required?: boolean;
  auth_required?: boolean;
  primary?: DisplayUsageLimitWindow;
  secondary?: DisplayUsageLimitWindow;
  source?: "headers" | "report";
  account?: string;
  plan?: string;
  reserve?: DisplayUsageLimitReserve | null;
  limits?: { key: string; label: string; limit: DisplayUsageLimitWindow }[];
  accounts?: { account: string; limit: DisplayUsageLimitWindow }[];
}
export interface NotchUsageRow { key: string; label: string; limit: DisplayUsageLimitWindow; used: number | null }

/** Codenotch resolves simultaneous sessions by attention cost, not recency. */
export function notchActivitySummary(sessions: readonly NotchActivitySession[]): NotchActivityState {
  if (sessions.some((session) => session.state === "waiting")) return "waiting";
  if (sessions.some((session) => session.state === "working")) return "working";
  if (sessions.some((session) => session.state === "complete")) return "complete";
  return "idle";
}

export function notchActivityLabel(state: NotchActivityState): string {
  return state === "working" ? "working" : state === "waiting" ? "waiting" : state === "complete" ? "complete" : "idle";
}

export function notchActivityElapsed(since: string, now: number): string {
  const started = Date.parse(since);
  if (!Number.isFinite(started)) return "";
  const seconds = Math.max(0, Math.floor((now - started) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** Include live subscriptions even while the Intelligence catalog is awaiting sync. */
export function notchProviders(modelIds: string[], subscriptionModelIds: string[] = []): NotchProvider[] {
  const groups: NotchProvider[] = [
    { id: "anthropic", label: "Claude", models: [] },
    { id: "chatgpt", label: "ChatGPT", models: [] },
    { id: "google", label: "Gemini", models: [] },
  ];
  const subscriptions = subscriptionModelIds.map((model) => `cliproxy/${model}`);
  for (const model of new Set([...modelIds, ...subscriptions])) {
    const id = /^cliproxy\/claude-[a-z0-9._-]+$/i.test(model) ? "anthropic"
      : /^cliproxy\/(gemini|gemma)[a-z0-9._-]*$/i.test(model) ? "google"
      : model && !model.includes("/") && model !== "default" ? "chatgpt" : null;
    if (id) groups.find((group) => group.id === id)!.models.push(model);
  }
  return groups.filter((group) => group.models.length > 0);
}

export function notchPercent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}

export function notchRemaining(used: unknown): number | null {
  const percent = notchPercent(used);
  return percent === null ? null : 100 - percent;
}

export function notchUsageRows(provider: NotchProviderId, data?: NotchUsagePayload): NotchUsageRow[] {
  if (!data?.available || (data.provider && data.provider !== provider)) return [];
  if (provider === "anthropic") return (data.limits ?? []).map((row) => ({
    ...row, label: row.key === "seven_day" ? "All models" : row.label, used: notchPercent(row.limit.used_percent),
  })).sort((a, b) => Number(b.key === "five_hour") - Number(a.key === "five_hour"));
  if (provider === "google") return (data.accounts ?? []).map((row, index) => ({
    key: `${row.account}-${index}`, label: data.accounts?.length === 1 ? "Model quota" : row.account,
    limit: row.limit, used: notchPercent(row.limit.used_percent),
  }));
  return [...usageLimitRowsWithFiveHour(data), ...(data.source === "report" ? usageReserveRows(data) : [])].map((row) => ({
    key: row.key, label: row.window.window_minutes === 300 ? "Current session" : row.label,
    limit: row.window, used: row.reported ? notchPercent(row.window.used_percent) : null,
  }));
}

/**
 * One line for the card when OpenAI has moved the account onto its reserve
 * pool: the ring then shows the reserve, and this says why the plan reads 0%.
 */
export function notchReserveCopy(data?: NotchUsagePayload): string | null {
  const reserve = data?.reserve;
  if (!data?.available || !reserve?.active) return null;
  return `Plan limit reached — ChatGPT is answering with ${usageReserveModelLabel(reserve.model)} from its reserve pool. Ring shows the reserve.`;
}

export function notchAvailabilityCopy(data?: NotchUsagePayload): string | null {
  if (!data?.model_unavailable) return null;
  const model = data.unavailable_model?.trim() || "The selected Gemini model";
  return `${model} is temporarily unavailable even though Google reports quota remaining. This usually means a short-term rate or capacity limit.`;
}

/**
 * Prefer current-session usage; ChatGPT can report only a weekly allowance.
 * While the plan is spent and the reserve is serving, the reserve is the
 * allowance actually being drawn on, so the ring follows it.
 */
export function notchHeadlineRow(provider: NotchProviderId, rows: NotchUsageRow[], data?: NotchUsagePayload): NotchUsageRow | undefined {
  const reported = rows.filter((row) => row.used !== null);
  if (provider === "anthropic") return reported.find((row) => row.key === "five_hour");
  if (provider === "chatgpt") return (data?.reserve?.active ? reported.find((row) => row.key === "reserve") : undefined)
    ?? reported.find((row) => row.limit.window_minutes === 300)
    ?? reported.find((row) => row.limit.window_minutes === 10080);
  // Each Google account is a separate quota; the ring shows the most-used one.
  return reported.sort((a, b) => b.used! - a.used!)[0];
}

export function notchHeadline(provider: NotchProviderId, rows: NotchUsageRow[]): number | null {
  return notchHeadlineRow(provider, rows)?.used ?? null;
}

/** Accounts holding a banked reset, the one answering requests first. */
export function notchResetAccounts(payload?: ChatgptResetsPayload | null): ChatgptResetAccount[] {
  return (payload?.accounts ?? []).filter((row) => row.available > 0)
    .sort((a, b) => Number(b.serving) - Number(a.serving));
}

/** "kurtulusmesli" reads better in a 240px card than the whole address. */
export function notchResetAccountName(row: Pick<ChatgptResetAccount, "account">): string {
  return row.account.includes("@") ? row.account.slice(0, row.account.indexOf("@")) || row.account : row.account;
}

export function notchResetCountCopy(row: ChatgptResetAccount, now: number): string {
  const count = `${row.available} ${row.available === 1 ? "reset" : "resets"}`;
  const expiry = Date.parse(row.credits[0]?.expires_at ?? "");
  if (!Number.isFinite(expiry)) return count;
  const hours = (expiry - now) / 3_600_000;
  const when = hours <= 0 ? "expiring" : hours < 24 ? "expires today"
    : `expires ${new Date(expiry).toLocaleDateString([], { day: "numeric", month: "short" })}`;
  return `${count} · ${row.available > 1 ? "first " : ""}${when}`;
}

/** What a reset would restore: how much of each plan window this account has left. */
export function notchResetWindowsCopy(row: ChatgptResetAccount): string {
  const parts = [row.primary, row.secondary].flatMap((window) => {
    const remaining = notchRemaining(window?.used_percent);
    if (!window || remaining === null) return [];
    const label = window.window_minutes === 300 ? "Session" : window.window_minutes === 10080 ? "Weekly" : "Limit";
    return [`${label} ${Math.round(remaining)}% left`];
  });
  return parts.join(" · ") || row.error || "Usage not reported";
}

export function notchResetOutcomeCopy(result: ChatgptResetResult, name: string): string {
  if (result.consumed) return `Reset used — ${name}’s limits are restored.`;
  const outcome = result.outcome.toLowerCase().replace(/_/g, "");
  if (outcome === "nothingtoreset") return `${name} doesn’t need a reset right now. The reset was kept.`;
  if (outcome === "nocredit") return `${name} has no reset left to use.`;
  return result.error ?? "Couldn’t use the reset. Nothing was spent.";
}

/** Codenotch's screenshot uses green <50%, yellow <70%, then orange. */
export function notchColor(used: number | null): string {
  return used === null ? "#808080" : used >= 70 ? "#ff3f00" : used >= 50 ? "#f2ff00" : "#00ff88";
}

export function notchResetCopy(capturedAt: string | undefined, limit: DisplayUsageLimitWindow, now: number): string {
  const reset = usageLimitResetAt(capturedAt, limit);
  if (reset === null) return "Reset not reported";
  const minutes = Math.ceil((reset - now) / 60000);
  if (minutes <= 0) return "Reset due";
  if (minutes < 60) return `Resets in ${minutes} min`;
  if (minutes < 24 * 60) return `Resets in ${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  return `Resets ${new Date(reset).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
}
