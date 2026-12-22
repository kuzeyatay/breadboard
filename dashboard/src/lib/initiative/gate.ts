// Whether Breadboard may speak, decided in code.
//
// Check the owner's quiet hours, spacing and preferences before sending.
//
// Pure, so every rule can be tested without a clock, a database or a model.

export const INITIATIVE_MODES = ["off", "practice", "on"] as const;
export type InitiativeMode = (typeof INITIATIVE_MODES)[number];

// Existing source permissions cover previews. Reading documents and personal
// work queues is independently opt-in, including for previously saved profiles.
export const EXTRA_SOURCES = ["mailFiles", "outlookWeb", "drive", "github", "teamMessages", "connectedTasks", "outlookCalendar"] as const;
export type ExtraSource = (typeof EXTRA_SOURCES)[number];
export const INITIATIVE_SOURCES = [
  "chats",
  "memory",
  "projects",
  "tasks",
  "calendar",
  "mail",
  "recall",
  "web",
  "appIdeas",
  ...EXTRA_SOURCES,
] as const;
export type InitiativeSource = (typeof INITIATIVE_SOURCES)[number];
type SourceChoice = Partial<Record<InitiativeSource, boolean>>;

export function sourceEnabled(sources: SourceChoice, key: InitiativeSource): boolean {
  if (key === "appIdeas") return sources.projects !== false && sources.appIdeas !== false;
  if (key === "mailFiles") return sources.mail !== false && sources.mailFiles === true;
  if (key === "outlookWeb") return sources.mail !== false && sources.web !== false && sources.outlookWeb === true;
  if (key === "teamMessages") return sources.chats !== false && sources.teamMessages === true;
  if (key === "connectedTasks") return sources.tasks !== false && sources.connectedTasks === true;
  if (key === "outlookCalendar") return sources.calendar !== false && sources.outlookCalendar === true;
  if (key === "drive" || key === "github") return sources.projects !== false && sources[key] === true;
  return sources[key] !== false;
}

export function sourcesRestricted(before: SourceChoice, after: SourceChoice) {
  return INITIATIVE_SOURCES.some(key => sourceEnabled(before, key) && !sourceEnabled(after, key));
}

export function sourceDefault(key: InitiativeSource) {
  return !(EXTRA_SOURCES as readonly string[]).includes(key);
}

export function sourcePreferences(raw: unknown): SourceChoice {
  const values = raw && typeof raw === "object" ? raw as Record<string,unknown> : {};
  return Object.fromEntries(INITIATIVE_SOURCES.filter(key => values[key] === !sourceDefault(key)).map(key=>[key,values[key]]));
}

export interface InitiativeSettings {
  mode: InitiativeMode;
  /** "HH:MM", local time. */
  quietStart: string;
  quietEnd: string;
  minGapMinutes: number;
  /** Only choices that differ from the default for this source are stored. */
  sources: Partial<Record<InitiativeSource, boolean>>;
  pausedUntil: number | null;
  /** Open the day with what it holds. */
  morningBrief: boolean;
  /** Only a confirmed start today can bring the brief into quiet hours. */
  briefOnActivity: boolean;
  callFirst: boolean;
}

export const DEFAULT_INITIATIVE_SETTINGS: InitiativeSettings = {
  // On unless the owner says otherwise (their decision, 2026-12-04).
  mode: "on",
  quietStart: "23:00",
  quietEnd: "08:00",
  minGapMinutes: 90,
  sources: {},
  pausedUntil: null,
  morningBrief: true,
  briefOnActivity: false,
  callFirst: false,
};

/** Do not mistake a late-night session or the first afternoon launch for a morning. */
export const MORNING_START_HOUR = 3;
export const MORNING_END_HOUR = 12;
export const BRIEF_WINDOW_MS = 4 * 60 * 60_000;

export function localDay(now: Date): string {
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
}

/** Whether `now` is in the stretch after quiet hours end when a brief belongs. */
export function inBriefWindow(now: Date, quietEnd: string): boolean {
  const end = minutesOfDay(quietEnd);
  if (end === null) return false;
  const at = now.getHours() * 60 + now.getMinutes();
  const since = (at - end + 24 * 60) % (24 * 60);
  return since * 60_000 < BRIEF_WINDOW_MS;
}

export function morningHours(now: Date): boolean {
  return now.getHours() >= MORNING_START_HOUR && now.getHours() < MORNING_END_HOUR;
}

/** Never infer permission to wake someone from their historical average. */
function confirmedMorning(now: Date, seen: number | null | undefined): seen is number {
  if (seen == null || !Number.isFinite(seen) || seen > now.getTime()) return false;
  const start = new Date(seen);
  return morningHours(now) && morningHours(start) && localDay(start) === localDay(now);
}

/** With "when I start" selected, wait even on mornings they sleep in.
 * The ordinary schedule still estimates a start if no activity is visible. */
export function briefDue(input: {
  now: Date;
  quietStart: string;
  quietEnd: string;
  briefOnActivity?: boolean;
  typicalStartMinutes: number | null;
  firstSeenTodayAt: number | null;
}): boolean {
  const { now, firstSeenTodayAt: seen } = input;
  if (!morningHours(now)) return false;
  const confirmed = confirmedMorning(now, seen);
  if (input.briefOnActivity) return confirmed && now.getTime() - seen < BRIEF_WINDOW_MS;
  if (inQuietHours(now, input.quietStart, input.quietEnd)) return false;
  const start = minutesOfDay(input.quietStart);
  const end = minutesOfDay(input.quietEnd);
  const overnight = start !== null && end !== null && start > end;
  const from = new Date(now);
  const expected = input.typicalStartMinutes ?? (overnight ? end : 8 * 60);
  from.setHours(Math.floor(expected / 60), expected % 60, 0, 0);
  if (confirmed) from.setTime(seen);
  if (overnight && from.getHours() * 60 + from.getMinutes() < end) {
    from.setHours(Math.floor(end / 60), end % 60, 0, 0);
  }
  const elapsed = now.getTime() - from.getTime();
  return elapsed >= 0 && elapsed < BRIEF_WINDOW_MS;
}

/** Above this share of a usage window, background work stops for now. */
export const ALLOWANCE_PAUSE_PERCENT = 85;
/** A finding nobody answered is "ignored" after this long. */
export const IGNORED_AFTER_MS = 48 * 60 * 60_000;
/** An ignored subject is left alone for this long. */
export const PARK_AFTER_IGNORED_MS = 7 * 24 * 60 * 60_000;
/** One "annoyed", or this many ignored in a row, mutes a category. */
export const IGNORED_STREAK_TO_MUTE = 3;
export const CATEGORY_MUTE_MS = 30 * 24 * 60 * 60_000;
/** The owner writing this recently means they are mid-conversation. */
export const OWNER_ACTIVE_MINUTES = 20;

/**
 * Client ids of "user" rows that Breadboard or someone else wrote: a routine
 * firing, a goal or task continuing, a hand-back, an inbound email, another
 * person in a shared room, its own background research. None of them is the
 * owner at the keyboard, so none of them may hold back a message as if the
 * owner were mid-conversation.
 */
export const MACHINE_MESSAGE_PREFIXES: readonly string[] = [
  "schedule-",
  "recovery:",
  "goal:",
  "initiative-",
  "hook-",
  "server-handback-",
  "team:",
  "crumbs:",
  "meeting:",
  "annotation:",
  "external-outbound-",
  "email-",
  "music-recognition-",
  "usage-limit-check-",
  "openui-gallery",
  "buzz_",
];

/** Whether a "user" row was typed by the owner rather than written for them. */
export function typedByOwner(clientMessageId: string | null | undefined): boolean {
  const id = clientMessageId ?? "";
  return !MACHINE_MESSAGE_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/** The same rule as SQL over `conversation_messages` aliased `alias`. */
export function typedByOwnerSql(alias = "m"): string {
  return MACHINE_MESSAGE_PREFIXES
    .map((prefix) => `COALESCE(${alias}.client_message_id, '') NOT LIKE '${prefix.replace(/[%_\\']/g, (char) => (char === "'" ? "''" : `\\${char}`))}%' ESCAPE '\\'`)
    .join(" AND ");
}

/** Multiple people may be allowed to talk to a linked bot. Only messages
 * in the private owner thread establish the owner's own activity. */
export function ownerChatSql(message = "m", chat = "c"): string {
  return `${typedByOwnerSql(message)} AND (
    ${chat}.origin_label IS 'Primary' OR (COALESCE(${message}.client_message_id, '') NOT LIKE 'telegram-%'
      AND COALESCE(${message}.client_message_id, '') NOT LIKE 'whatsapp-%'))`;
}

export type SkipReason =
  | "off"
  | "paused"
  | "no_telegram"
  | "leased"
  | "quiet_hours"
  | "min_gap"
  | "owner_active"
  | "allowance_low"
  | "nothing_new"
  | "runtime_off";

function minutesOfDay(value: string): number | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** Whether `now` (local) falls in the quiet window, which may span midnight. */
export function inQuietHours(now: Date, start: string, end: string): boolean {
  const from = minutesOfDay(start);
  const to = minutesOfDay(end);
  if (from === null || to === null || from === to) return false;
  const at = now.getHours() * 60 + now.getMinutes();
  return from < to ? at >= from && at < to : at >= from || at < to;
}

/** Local midnight that started the day `now` is in. */
export function startOfLocalDay(now: Date): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

export interface SendGateInput {
  /** Supplied only by the morning brief, never by suggestions or notices. */
  briefStart?: number | null;
  now: Date;
  settings: InitiativeSettings;
  lastSentAt: number | null;
  ownerActive: boolean;
  /** Highest used share of any usage window, 0-100, or null when unknown. */
  allowanceUsedPercent: number | null;
  telegramReady: boolean;
}

/**
 * The checks that need no model. They run before anything else in a pass, so
 * a pass that cannot speak anyway costs nothing.
 */
export function sendGate(input: SendGateInput): { ok: true } | { ok: false; reason: SkipReason } {
  const { settings, now } = input;
  if (settings.mode === "off") return { ok: false, reason: "off" };
  if (settings.pausedUntil !== null && settings.pausedUntil > now.getTime()) {
    return { ok: false, reason: "paused" };
  }
  if (!input.telegramReady) return { ok: false, reason: "no_telegram" };
  if (inQuietHours(now, settings.quietStart, settings.quietEnd) &&
      !(settings.morningBrief && settings.briefOnActivity && confirmedMorning(now, input.briefStart))) {
    return { ok: false, reason: "quiet_hours" };
  }
  if (
    input.lastSentAt !== null &&
    now.getTime() - input.lastSentAt < Math.max(0, settings.minGapMinutes) * 60_000
  ) {
    return { ok: false, reason: "min_gap" };
  }
  if (input.ownerActive) return { ok: false, reason: "owner_active" };
  if (
    input.allowanceUsedPercent !== null &&
    input.allowanceUsedPercent >= ALLOWANCE_PAUSE_PERCENT
  ) {
    return { ok: false, reason: "allowance_low" };
  }
  return { ok: true };
}

// ------------------------------------------------------------- the finding

export interface FindingScores {
  /** About this owner's actual situation, not advice anyone could be given. */
  specific: number;
  /** Something they are unlikely to know already. */
  fresh: number;
  /** Backed by a source that was actually read. */
  sourced: number;
  /** There is a concrete next step, ideally one Breadboard can take. */
  actionable: number;
  /** Worth hearing now rather than whenever. */
  timely: number;
}

export const SCORE_KEYS = ["specific", "fresh", "sourced", "actionable", "timely"] as const;
/** Each score is 0-2. A finding needs this total, and no zero where it counts. */
export const MIN_SCORE_TOTAL = 7;

export function normalizeScores(value: unknown): FindingScores {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const score = (key: string) => {
    const number = Number(raw[key]);
    return Number.isFinite(number) ? Math.max(0, Math.min(2, Math.round(number))) : 0;
  };
  return {
    specific: score("specific"),
    fresh: score("fresh"),
    sourced: score("sourced"),
    actionable: score("actionable"),
    timely: score("timely"),
  };
}

export function scoreTotal(scores: FindingScores): number {
  return SCORE_KEYS.reduce((sum, key) => sum + scores[key], 0);
}

/** Compare links without their tracking noise. */
export function normalizeUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|ref$|fbclid$|gclid$|mc_)/i.test(key)) url.searchParams.delete(key);
    }
    const path = url.pathname.replace(/\/+$/, "");
    const query = url.searchParams.toString();
    return `${url.hostname.replace(/^www\./, "").toLowerCase()}${path}${query ? `?${query}` : ""}`;
  } catch {
    return "";
  }
}

export interface FindingCandidate {
  discovery?: boolean;
  unsolicited?: boolean;
  unverified?: string;
  subjectKey: string;
  category: string;
  claim: string;
  sourceUrls: readonly string[];
  scores: FindingScores;
  expiresAt: number | null;
  protected: boolean;
  /**
   * Established from the owner's own mail, files or calendar ("the invoice
   * was paid"), so there is no web page to cite.
   */
  ownData?: boolean;
}

export interface LedgerView {
  /** Findings already told to the owner, or turned down by them. */
  told: ReadonlyArray<{ subjectKey: string; claim: string; sourceUrls: readonly string[] }>;
  mutedCategories: ReadonlySet<string>;
}

export type FindingRejection =
  | "no_source"
  | "weak"
  | "generic"
  | "already_known"
  | "expired"
  | "already_told"
  | "category_muted";

function words(value: string): Set<string> {
  return new Set(
    value.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((word) => word.length > 3),
  );
}

/** Share of the smaller claim's distinctive words that the other also has. */
export function claimOverlap(left: string, right: string): number {
  const a = words(left);
  const b = words(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / Math.min(a.size, b.size);
}

/**
 * Whether a researched finding has earned a message. "No source, no message":
 * a claim with nothing read behind it is a guess, however useful it sounds.
 */
export function findingGate(
  finding: FindingCandidate,
  ledger: LedgerView,
  now: number,
): { ok: true } | { ok: false; reason: FindingRejection } {
  const urls = finding.sourceUrls.map(normalizeUrl).filter(Boolean);
  if (finding.discovery && (!urls.length || (finding.scores.sourced === 1 && !finding.unverified?.trim()))) return { ok: false, reason: "no_source" };
  if ((finding.discovery || finding.unsolicited) &&
      (finding.scores.specific < 2 || finding.scores.actionable < 2 || finding.scores.timely === 0)) {
    return { ok: false, reason: "weak" };
  }
  if ((urls.length === 0 && !finding.ownData) || finding.scores.sourced === 0) {
    return { ok: false, reason: "no_source" };
  }
  if (finding.scores.specific === 0) return { ok: false, reason: "generic" };
  if (finding.scores.fresh === 0) return { ok: false, reason: "already_known" };
  // A directly evidenced, personal development can merit an update before
  // there is a complete answer or an immediate next action.
  const threshold = finding.scores.specific === 2 && finding.scores.sourced === 2
    ? MIN_SCORE_TOTAL - 1 : MIN_SCORE_TOTAL;
  if (scoreTotal(finding.scores) < threshold) return { ok: false, reason: "weak" };
  if (finding.expiresAt !== null && finding.expiresAt <= now) return { ok: false, reason: "expired" };
  if (!finding.protected && ledger.mutedCategories.has(finding.category)) {
    return { ok: false, reason: "category_muted" };
  }
  for (const prior of ledger.told) {
    const priorUrls = new Set(prior.sourceUrls.map(normalizeUrl).filter(Boolean));
    const sameLink = urls.some((url) => priorUrls.has(url));
    const sameSubject = prior.subjectKey === finding.subjectKey;
    const overlap = claimOverlap(prior.claim, finding.claim);
    // The same link, or the same subject saying much the same thing, is a
    // repeat. The same subject with genuinely new information is not.
    if ((sameLink && overlap >= 0.4) || (sameSubject && overlap >= 0.6) || overlap >= 0.85) {
      return { ok: false, reason: "already_told" };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------- feedback

export const FEEDBACK_LABELS = ["accepted", "more", "less", "annoyed", "useless"] as const;
export type FeedbackLabel = (typeof FEEDBACK_LABELS)[number];

/** What one piece of feedback does to its category. */
export function categoryAfterFeedback(
  state: { ignoredStreak: number; mutedUntil: number | null },
  feedback: FeedbackLabel | "ignored",
  now: number,
): { ignoredStreak: number; mutedUntil: number | null } {
  if (feedback === "accepted" || feedback === "more") return { ignoredStreak: 0, mutedUntil: null };
  if (feedback === "annoyed" || feedback === "less") {
    return { ignoredStreak: 0, mutedUntil: now + CATEGORY_MUTE_MS };
  }
  const streak = state.ignoredStreak + 1;
  return streak >= IGNORED_STREAK_TO_MUTE
    ? { ignoredStreak: 0, mutedUntil: now + CATEGORY_MUTE_MS }
    : { ignoredStreak: streak, mutedUntil: state.mutedUntil };
}
