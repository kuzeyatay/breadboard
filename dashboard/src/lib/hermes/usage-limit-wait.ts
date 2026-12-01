// A provider that has run out of allowance is not a failed task. The work is
// unfinished and the cause fixes itself at a known time, so Breadboard says
// which provider is spent, when it comes back, and continues on its own then.
//
// This file is the policy only: recognising the failure, naming the provider,
// reading the reset time, and wording the notice. It touches no database and
// no network, so the pump can call it from its synchronous finalizer.

export type UsageLimitProviderId = "anthropic" | "chatgpt" | "google" | "other";

export interface UsageLimitProvider {
  id: UsageLimitProviderId;
  /** The name the person picked the provider by: "Claude", "ChatGPT". */
  label: string;
}

/** Saved on the run so a restart knows what it was waiting for. */
export interface UsageLimitWait {
  providerId: UsageLimitProviderId;
  providerLabel: string;
  /** When the provider said (or its meter says) the allowance returns. */
  resetAt?: number;
  /** Earliest moment Breadboard continues or looks again. */
  resumeAt: number;
  /** How many times this task has already waited on a limit. */
  waits: number;
  notice: string;
}

/** After the reset, leave the provider a moment to open the window. */
export const USAGE_LIMIT_RESUME_MARGIN_MS = 60_000;
/** A minute after a five-hour window, a couple of seconds after a 20-second rate limit. */
export function usageLimitResumeAt(resetAt: number, now: number): number {
  return resetAt + Math.max(2_000, Math.min(USAGE_LIMIT_RESUME_MARGIN_MS, Math.round((resetAt - now) / 10)));
}
/** Without a reset time, look again after an hour, then less often. */
export const USAGE_LIMIT_UNKNOWN_RESET_WAIT_MS = 60 * 60_000;
export const USAGE_LIMIT_MAX_UNKNOWN_RESET_WAIT_MS = 8 * 60 * 60_000;
/** A task that hit limits this many times in a row needs a person. */
export const MAX_USAGE_LIMIT_WAITS = 12;
/** No real allowance window is longer; a later date is a misparse. */
const MAX_RESET_AHEAD_MS = 35 * 24 * 60 * 60_000;

const USAGE_LIMIT_SHAPE = /\b(?:usage[ _-]?limits?|rate[ _-]?limit(?:ed|s)?|quota (?:exceeded|exhausted|reached)|(?:exceeded|exhausted|out of) (?:your |the )?(?:current )?quota|insufficient[ _-](?:quota|credits)|out of credits|too many requests|resource has been exhausted|usage window is spent|limit (?:has been |was )?reached|HTTP\s*429)\b/i;

/**
 * Is this failure a spent allowance rather than a broken request?
 * The bare code RESOURCE_EXHAUSTED is deliberately absent: Breadboard reports
 * its own memory and disk exhaustion with it, and time does not fix that.
 * Google's sentence for a spent quota, "Resource has been exhausted", is in.
 */
export function isUsageLimitFailure(failure: { code?: string; message?: string } | string | undefined): boolean {
  if (!failure) return false;
  const text = typeof failure === "string" ? failure : `${failure.code ?? ""} ${failure.message ?? ""}`;
  return USAGE_LIMIT_SHAPE.test(text.replaceAll("_", " "));
}

/** Breadboard's own notice, so a saved one is recognised without re-parsing. */
export function isUsageLimitNotice(text: unknown): boolean {
  return typeof text === "string" && /^Your .{1,40} usage limit was reached\. /.test(text);
}

function titleCase(value: string): string {
  return value.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());
}

/**
 * Which provider a model id belongs to, by the same rules as the usage notch:
 * Claude Code and Gemini subscriptions route through `cliproxy/`, and a bare
 * id is the ChatGPT subscription.
 */
export function usageLimitProvider(modelId: string | null | undefined, failureText = ""): UsageLimitProvider {
  const model = (modelId ?? "").trim();
  const lower = model.toLowerCase();
  if (/^cliproxy\/claude-/.test(lower) || /^anthropic\//.test(lower)) return { id: "anthropic", label: "Claude" };
  if (/^cliproxy\/(?:gemini|gemma)/.test(lower) || /^(?:googleweb|google|gemini)\//.test(lower)) return { id: "google", label: "Gemini" };
  if (/^openaiweb\//.test(lower) || /^openai\//.test(lower)) return { id: "chatgpt", label: "ChatGPT" };
  if (model && !model.includes("/") && lower !== "default") return { id: "chatgpt", label: "ChatGPT" };
  if (model.includes("/")) {
    const prefix = lower.slice(0, lower.indexOf("/"));
    const known: Record<string, string> = { openrouter: "OpenRouter", groq: "Groq", xai: "xAI", deepseek: "DeepSeek",
      mistral: "Mistral", ollama: "Ollama", together: "Together", fireworks: "Fireworks", cerebras: "Cerebras" };
    if (prefix && prefix !== "cliproxy") return { id: "other", label: known[prefix] ?? titleCase(prefix) };
  }
  // The default model hides its provider; the refusal usually names it.
  if (/\b(?:codex|chatgpt|openai)\b/i.test(failureText)) return { id: "chatgpt", label: "ChatGPT" };
  if (/\b(?:claude|anthropic)\b/i.test(failureText)) return { id: "anthropic", label: "Claude" };
  if (/\b(?:gemini|google)\b/i.test(failureText)) return { id: "google", label: "Gemini" };
  return { id: "other", label: "model provider" };
}

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const DURATION_PART = /(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:(?:ou)?rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b/gi;

function durationMs(text: string): number | null {
  let total = 0;
  let matched = false;
  for (const part of text.matchAll(DURATION_PART)) {
    total += Number(part[1]) * UNIT_MS[part[2][0].toLowerCase()];
    matched = true;
  }
  return matched && total > 0 ? total : null;
}

/** "3pm", "3:30 pm" or "15:30" as the next time the local clock shows it. */
function nextClockTime(hours: number, minutes: number, now: number): number | null {
  if (hours > 23 || minutes > 59) return null;
  const at = new Date(now);
  at.setHours(hours, minutes, 0, 0);
  if (at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/**
 * When the provider said the allowance returns, read from its own refusal.
 * Each upstream words this differently ("it resets in 2d 3h", "try again in
 * 20s", `resets_in_seconds: 900`, "resets at 3pm", a Unix time after a bar),
 * so every shape seen so far is tried, most exact first.
 */
export function usageLimitResetFromText(text: string | undefined, now = Date.now()): number | null {
  if (!text) return null;
  const plausible = (at: number | null) => at !== null && Number.isFinite(at) && at > now - 60_000 && at - now <= MAX_RESET_AHEAD_MS ? Math.max(at, now) : null;

  const seconds = /\bresets?[ _]in[ _]seconds\b["'\s:=]*(\d+(?:\.\d+)?)/i.exec(text) ?? /\bretry[ -]after\b["'\s:=]*(\d+(?:\.\d+)?)\b(?!\s*[a-z])/i.exec(text);
  if (seconds) { const at = plausible(now + Number(seconds[1]) * 1_000); if (at !== null) return at; }

  const epoch = /\bresets?[ _]at\b["'\s:=]*(\d{10}(?:\d{3})?)\b/i.exec(text) ?? /\blimit reached\s*\|\s*(\d{10}(?:\d{3})?)\b/i.exec(text);
  if (epoch) { const raw = Number(epoch[1]); const at = plausible(raw < 1e12 ? raw * 1_000 : raw); if (at !== null) return at; }

  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(text);
  if (iso) { const at = plausible(Date.parse(iso[1])); if (at !== null) return at; }

  if (/\bresets? within the hour\b/i.test(text)) return now + 60 * 60_000;
  const relative = /\b(?:resets?|try again|retry|available(?: again)?|wait|back)\s+(?:in|after)\s+(?:about\s+|approximately\s+|around\s+|~\s*)?((?:\d+(?:\.\d+)?\s*(?:d(?:ays?)?|h(?:(?:ou)?rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b[\s,]*(?:and\s+)?)+)/i.exec(text);
  if (relative) { const span = durationMs(relative[1]); const at = span === null ? null : plausible(now + span); if (at !== null) return at; }

  const clock = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  if (clock) {
    const hours = (Number(clock[1]) % 12) + (clock[3].toLowerCase() === "pm" ? 12 : 0);
    const at = plausible(nextClockTime(hours, Number(clock[2] ?? 0), now));
    if (at !== null) return at;
  }
  const clock24 = /\bresets?\s+at\s+(\d{1,2}):(\d{2})\b/i.exec(text);
  if (clock24) { const at = plausible(nextClockTime(Number(clock24[1]), Number(clock24[2]), now)); if (at !== null) return at; }
  return null;
}

export interface UsageLimitClock { locale?: string; timeZone?: string }

/** "14:30" today, "tomorrow at 09:00", otherwise "Thursday 3 December at 09:00". */
export function formatUsageLimitTime(at: number, now = Date.now(), clock: UsageLimitClock = {}): string {
  const zone = clock.timeZone ? { timeZone: clock.timeZone } : {};
  const time = new Intl.DateTimeFormat(clock.locale, { hour: "2-digit", minute: "2-digit", ...zone }).format(at);
  const day = (value: number) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", ...zone }).format(value);
  if (day(at) === day(now)) return time;
  if (day(at) === day(now + 86_400_000)) return `tomorrow at ${time}`;
  const date = new Intl.DateTimeFormat(clock.locale, { weekday: "long", day: "numeric", month: "long", ...zone }).format(at);
  return `${date} at ${time}`;
}

/** The one sentence every provider's spent allowance is reported with. */
export function usageLimitNotice(input: { providerLabel: string; resumeAt?: number; resetKnown: boolean; now?: number; clock?: UsageLimitClock; automatic?: boolean }): string {
  const lead = `Your ${input.providerLabel} usage limit was reached. Please select a different provider to continue`;
  // Nothing will continue this one (a direct reply, a side branch), so the
  // sentence gives the time without promising to act on it.
  if (input.automatic === false) {
    return input.resumeAt !== undefined && input.resetKnown
      ? `${lead}, or try again after ${formatUsageLimitTime(input.resumeAt, input.now, input.clock)}.`
      : `${lead}, or try again once the limit has reset.`;
  }
  if (input.resumeAt === undefined) return `${lead}, or wait for the limit to reset and Breadboard will continue automatically.`;
  const when = formatUsageLimitTime(input.resumeAt, input.now, input.clock);
  return input.resetKnown
    ? `${lead}, or wait until ${when} for Breadboard to continue automatically.`
    : `${lead}, or wait for the limit to reset. Breadboard will check again at ${when} and continue automatically.`;
}

/** Later looks at a limit with no stated reset: 1h, 2h, 4h, then every 8h. */
export function unknownResetWaitMs(waits: number): number {
  return Math.min(USAGE_LIMIT_MAX_UNKNOWN_RESET_WAIT_MS, USAGE_LIMIT_UNKNOWN_RESET_WAIT_MS * 2 ** Math.max(0, Math.min(waits, 6)));
}

/**
 * Decide the wait for one usage-limit failure. `meterResetAt` is the reset
 * the provider's own usage meter reports, when the caller could read it; the
 * later of the two wins, because a refusal can name the five-hour window while
 * the weekly one is also spent.
 */
export function planUsageLimitWait(input: {
  modelId?: string | null;
  failureText?: string;
  meterResetAt?: number | null;
  previousWaits?: number;
  now?: number;
  clock?: UsageLimitClock;
}): UsageLimitWait {
  const now = input.now ?? Date.now();
  const provider = usageLimitProvider(input.modelId, input.failureText);
  const stated = usageLimitResetFromText(input.failureText, now);
  const meter = typeof input.meterResetAt === "number" && input.meterResetAt > now ? input.meterResetAt : null;
  const resetAt = stated !== null && meter !== null ? Math.max(stated, meter) : stated ?? meter;
  const waits = Math.max(0, input.previousWaits ?? 0);
  const resumeAt = resetAt !== null ? usageLimitResumeAt(resetAt, now) : now + unknownResetWaitMs(waits);
  return {
    providerId: provider.id, providerLabel: provider.label,
    ...(resetAt !== null ? { resetAt } : {}),
    resumeAt, waits: waits + 1,
    notice: usageLimitNotice({ providerLabel: provider.label, resumeAt: resetAt ?? resumeAt, resetKnown: resetAt !== null, now, clock: input.clock }),
  };
}

export const USAGE_LIMIT_CONTINUATION_NOTE =
  "The previous turn stopped only because the model provider's usage limit was reached. That limit has now reset and nothing else failed. Continue the user's task from where it stopped: inspect the saved progress first, do not repeat finished steps, and do not mention the limit unless it matters to the answer.";
