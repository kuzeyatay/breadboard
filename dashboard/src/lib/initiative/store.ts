// SQLite-backed ledger for Breadboard's own initiative. A plain class over an
// injected handle (matching src/lib/telegram/store.ts) so it can be tested
// against an in-memory database.

import type DatabaseType from "better-sqlite3";

import {
  categoryAfterFeedback,
  DEFAULT_INITIATIVE_SETTINGS,
  FEEDBACK_LABELS,
  IGNORED_AFTER_MS,
  INITIATIVE_MODES,
  INITIATIVE_SOURCES,
  sourceDefault,
  sourcePreferences,
  sourcesRestricted,
  PARK_AFTER_IGNORED_MS,
  normalizeScores,
  type FeedbackLabel,
  type FindingScores,
  type InitiativeMode,
  type InitiativeSettings,
  type LedgerView,
  type SkipReason,
} from "./gate.ts";
import { SCOUT_REVISION } from "./minds.ts";
import { ensureInitiativeSchema } from "./schema.ts";
import type { ResearchFinding } from "./engine.ts";

type Db = DatabaseType.Database;

export const ITEM_KINDS = ["utility", "care", "risk", "curiosity"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export interface InitiativeItem {
  id: number;
  userId: number;
  key: string;
  kind: ItemKind;
  origin: string;
  category: string;
  title: string;
  situation: string;
  goal: string;
  question: string;
  alternateQuery?: string;
  sourceQuote: string;
  priority: number;
  protected: boolean;
  revisitAt: number | null;
  parkedUntil: number | null;
  status: "open" | "closed" | "muted";
  researchedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type FindingStatus =
  | "candidate"
  | "sent"
  | "acted"
  | "dismissed"
  | "ignored"
  | "expired"
  | "superseded"
  | "rejected";

export interface InitiativeFinding {
  id: number;
  unverified?: string;
  userId: number;
  itemId: number | null;
  subjectKey: string;
  category: string;
  claim: string;
  evidence: string;
  sourceUrls: string[];
  whyItMatters: string;
  offer: string;
  scores: FindingScores;
  status: FindingStatus;
  rejectReason: string | null;
  messageText: string | null;
  sentAt: number | null;
  telegramMessageId: number | null;
  expiresAt: number | null;
  feedback: string | null;
  createdAt: number;
}

export interface InitiativeRun {
  id: number;
  startedAt: number;
  outcome: "quiet" | "raised" | "skipped" | "practice";
  reason: string | null;
  backgroundCalls: number;
  researchTurns: number;
  detail: string | null;
}

function slug(value: unknown, max = 80): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max);
}

function text(value: unknown, max: number): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string" || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function clock(value: unknown, fallback: string): string {
  const candidate = String(value ?? "").trim();
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(candidate) ? candidate.padStart(5, "0") : fallback;
}

function presentItem(row: Record<string, unknown>): InitiativeItem {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    key: String(row.key),
    kind: (ITEM_KINDS as readonly string[]).includes(String(row.kind)) ? (row.kind as ItemKind) : "utility",
    origin: String(row.origin),
    category: String(row.category),
    title: String(row.title),
    situation: String(row.situation),
    goal: String(row.goal),
    question: String(row.question),
    ...(typeof row.alternate_query === "string" ? { alternateQuery: row.alternate_query } : {}),
    sourceQuote: String(row.source_quote),
    priority: Number(row.priority),
    protected: row.protected === 1,
    revisitAt: row.revisit_at === null ? null : Number(row.revisit_at),
    parkedUntil: row.parked_until === null ? null : Number(row.parked_until),
    status: row.status as InitiativeItem["status"],
    researchedAt: row.researched_at === null ? null : Number(row.researched_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function presentFinding(row: Record<string, unknown>): InitiativeFinding {
  return {
    ...(typeof row.unverified === "string" && row.unverified ? { unverified: row.unverified } : {}),
    id: Number(row.id),
    userId: Number(row.user_id),
    itemId: row.item_id === null ? null : Number(row.item_id),
    subjectKey: String(row.subject_key),
    category: String(row.category),
    claim: String(row.claim),
    evidence: String(row.evidence),
    sourceUrls: parseJson<string[]>(row.source_urls, []).filter((url) => typeof url === "string"),
    whyItMatters: String(row.why_it_matters),
    offer: String(row.offer),
    scores: normalizeScores(parseJson(row.scores, {})),
    status: row.status as FindingStatus,
    rejectReason: (row.reject_reason as string | null) ?? null,
    messageText: (row.message_text as string | null) ?? null,
    sentAt: row.sent_at === null ? null : Number(row.sent_at),
    telegramMessageId: row.telegram_message_id === null ? null : Number(row.telegram_message_id),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    feedback: (row.feedback as string | null) ?? null,
    createdAt: Number(row.created_at),
  };
}

export class InitiativeStore {
  private readonly db: Db;

  constructor(db: Db) {
    this.db = db;
    ensureInitiativeSchema(db);
  }

  // ------------------------------------------------------------- settings

  private row(userId: number): Record<string, unknown> {
    // A new owner has nothing an older scout queued; a row from before a
    // revision keeps the column's default of 0 and is brought up to date.
    this.db.prepare("INSERT OR IGNORE INTO initiative_settings (user_id, scout_revision) VALUES (?, ?)")
      .run(userId, SCOUT_REVISION);
    return this.db.prepare("SELECT * FROM initiative_settings WHERE user_id = ?").get(userId) as Record<string, unknown>;
  }

  settings(userId: number): InitiativeSettings {
    const row = this.row(userId);
    const sources = parseJson<Record<string, unknown>>(row.sources, {});
    return {
      mode: row.mode_chosen === 1 && (INITIATIVE_MODES as readonly string[]).includes(String(row.mode))
        ? (row.mode as InitiativeMode)
        : DEFAULT_INITIATIVE_SETTINGS.mode,
      quietStart: String(row.quiet_start),
      quietEnd: String(row.quiet_end),
      minGapMinutes: Number(row.min_gap_minutes),
      sources: sourcePreferences(sources),
      pausedUntil: row.paused_until === null ? null : Number(row.paused_until),
      morningBrief: row.morning_brief !== 0,
      briefOnActivity: row.brief_on_activity === 1,
      callFirst: row.call_first === 1,
    };
  }

  /** Desktop-only accounts start background passes after choosing a mode. */
  optedInOwners(): number[] {
    return this.db.prepare("SELECT user_id FROM initiative_settings WHERE mode_chosen=1 AND mode IN ('on','practice')").pluck().all() as number[];
  }

  /** The local day a morning brief was last attempted, and when one last went out. */
  briefState(userId: number): { day: string | null; sentAt: number | null } {
    const row = this.row(userId);
    return {
      day: typeof row.last_brief_day === "string" ? row.last_brief_day : null,
      sentAt: row.last_brief_at === null || row.last_brief_at === undefined ? null : Number(row.last_brief_at),
    };
  }

  /** One brief a day: record the attempt, and the send time if it went out. */
  markBrief(userId: number, day: string, sentAt: number | null): void {
    this.row(userId);
    this.db.prepare(`
      UPDATE initiative_settings
         SET last_brief_day = ?, last_brief_at = COALESCE(?, last_brief_at)
       WHERE user_id = ?
    `).run(day, sentAt, userId);
  }

  updateSettings(userId: number, input: Record<string, unknown>): InitiativeSettings {
    const current = this.settings(userId);
    const mode = (INITIATIVE_MODES as readonly string[]).includes(String(input.mode))
      ? (input.mode as InitiativeMode)
      : current.mode;
    const bounded = (value: unknown, fallback: number, min: number, max: number) => {
      const number = Number(value);
      return value === undefined || !Number.isFinite(number)
        ? fallback
        : Math.max(min, Math.min(max, Math.round(number)));
    };
    const sources = { ...current.sources };
    if (input.sources && typeof input.sources === "object") {
      for (const source of INITIATIVE_SOURCES) {
        const value = (input.sources as Record<string, unknown>)[source];
        if (typeof value !== "boolean") continue;
        if (value === sourceDefault(source)) delete sources[source];
        else sources[source] = value;
      }
    }
    const pausedUntil =
      input.pausedUntil === undefined
        ? current.pausedUntil
        : input.pausedUntil === null
          ? null
          : bounded(input.pausedUntil, 0, 0, Number.MAX_SAFE_INTEGER) || null;
    this.db.prepare(`
      UPDATE initiative_settings
         SET mode = ?, mode_chosen = MAX(mode_chosen, ?), quiet_start = ?,
             quiet_end = ?, min_gap_minutes = ?,
             sources = ?, paused_until = ?, morning_brief = ?, brief_on_activity = ?, call_first = ?, updated_at = datetime('now')
       WHERE user_id = ?
    `).run(
      mode,
      (INITIATIVE_MODES as readonly string[]).includes(String(input.mode)) ? 1 : 0,
      clock(input.quietStart, current.quietStart),
      clock(input.quietEnd, current.quietEnd),
      bounded(input.minGapMinutes, current.minGapMinutes, 0, 24 * 60),
      JSON.stringify(sources),
      pausedUntil,
      (input.morningBrief === undefined ? current.morningBrief : input.morningBrief !== false) ? 1 : 0,
      (typeof input.briefOnActivity === "boolean" ? input.briefOnActivity : current.briefOnActivity) ? 1 : 0,
      (typeof input.callFirst === "boolean" ? input.callFirst : current.callFirst) ? 1 : 0,
      userId,
    );
    return this.settings(userId);
  }

  /**
   * Users whose initiative is on in any form: everyone with a row who has not
   * chosen "off". `ensure` gives an account its row, so an owner who never
   * opened Settings still gets the default.
   */
  activeUserIds(ensure: readonly number[] = []): number[] {
    for (const userId of ensure) this.row(userId);
    return (this.db.prepare(
      "SELECT user_id FROM initiative_settings WHERE mode_chosen = 0 OR mode <> 'off'",
    ).all() as Array<{ user_id: number }>).map((row) => row.user_id);
  }

  // ---------------------------------------------------- pacing and leasing

  lastTickAt(userId: number): number {
    return Number(this.row(userId).last_tick_at);
  }

  /**
   * Take the pass for this user, or learn that another process has it. A
   * compare-and-set inside one immediate transaction, so two background ticks
   * can never both research and both send.
   */
  claimLease(userId: number, owner: string, now: number, ttlMs: number): boolean {
    this.row(userId);
    return this.db.transaction(() => {
      const result = this.db.prepare(`
        UPDATE initiative_settings
           SET lease_owner = ?, lease_expires_at = ?, last_tick_at = ?
         WHERE user_id = ? AND lease_expires_at <= ?
      `).run(owner, now + ttlMs, now, userId, now);
      return result.changes === 1;
    }).immediate();
  }

  releaseLease(userId: number, owner: string): void {
    this.db.prepare(`
      UPDATE initiative_settings SET lease_owner = NULL, lease_expires_at = 0
       WHERE user_id = ? AND lease_owner = ?
    `).run(userId, owner);
  }

  interestMap(userId: number): { text: string; at: number } | null {
    const row = this.row(userId);
    return typeof row.interest_map === "string" && row.interest_map
      ? { text: row.interest_map, at: Number(row.interest_map_at ?? 0) }
      : null;
  }

  /** Which revision of the scout last chose this owner's subjects. */
  scoutRevision(userId: number): number {
    return Number(this.row(userId).scout_revision ?? 0);
  }

  markScoutRevision(userId: number, revision: number): void {
    this.row(userId);
    this.db.prepare("UPDATE initiative_settings SET scout_revision = ? WHERE user_id = ?").run(revision, userId);
  }

  /**
   * Close what an older scout chose. A scout's subject is looked into once and
   * then only sits in the "watching" list, so all of them go; what was found
   * stays in the findings ledger, and what the owner asked to be watched is
   * kept.
   */
  retireScoutItems(userId: number, now: number): number {
    return this.db.prepare(`
      UPDATE initiative_items SET status = 'closed', updated_at = ?
       WHERE user_id = ? AND status = 'open' AND origin = 'scout' AND key NOT GLOB 'timed-check-*'
    `).run(now, userId).changes;
  }

  saveInterestMap(userId: number, map: string, now: number): void {
    this.row(userId);
    this.db.prepare("UPDATE initiative_settings SET interest_map = ?, interest_map_at = ? WHERE user_id = ?")
      .run(map.slice(0, 6_000), now, userId);
  }

  // ----------------------------------------------------------------- signals

  recentDiscoveryTopics(userId: number): string[] {
    const rows = this.db.prepare("SELECT question, alternate_query, discovery_result FROM initiative_items WHERE user_id = ? AND origin = 'discovery' ORDER BY id DESC LIMIT 8")
      .all(userId) as { question: string; alternate_query: string | null; discovery_result: string | null }[];
    return rows.map(row => [row.question, row.alternate_query, row.discovery_result].filter(Boolean).join(" • "));
  }

  noteDiscoveryResult(userId: number, itemId: number, result: string): void {
    this.db.prepare("UPDATE initiative_items SET discovery_result=? WHERE user_id=? AND id=? AND origin='discovery'")
      .run(text(result, 400), userId, itemId);
  }

  /** The ids not considered before. Nothing is marked. */
  newSignalIds(userId: number, ids: readonly string[]): Set<string> {
    const seen = this.db.prepare("SELECT 1 FROM initiative_signals_seen WHERE user_id = ? AND signal_id = ?");
    return new Set(ids.filter((id) => id && !seen.get(userId, id)));
  }

  /** Marked only once a pass has actually weighed them. */
  markSignalsSeen(userId: number, ids: Iterable<string>, now: number): void {
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO initiative_signals_seen (user_id, signal_id, seen_at) VALUES (?, ?, ?)",
    );
    this.db.transaction(() => {
      for (const id of ids) if (id) insert.run(userId, id, now);
    })();
  }

  /** When a pass last spent model work, to space the next one. */
  lastWork(userId: number): { at: number; reason: string | null } | null {
    const row = this.db.prepare(
      `SELECT started_at AS at, reason FROM initiative_runs WHERE user_id = ? AND (background_calls > 0 OR research_turns > 0)
       ORDER BY started_at DESC, id DESC LIMIT 1`,
    ).get(userId) as { at: number; reason: string | null } | undefined;
    return row ?? null;
  }

  /** One timestamp per account. Never cache message bodies or document bytes. */
  lastConnectedRead(userId: number): number | undefined {
    return this.db.prepare("SELECT seen_at FROM initiative_signals_seen WHERE user_id = ? AND signal_id = 'connected:read'")
      .pluck().get(userId) as number | undefined;
  }

  markConnectedRead(userId: number, at: number) {
    this.db.prepare("INSERT OR REPLACE INTO initiative_signals_seen(user_id,signal_id,seen_at) VALUES (?, 'connected:read', ?)")
      .run(userId, at);
  }

  briefFailuresSince(userId: number, since: number): { count: number; last: number | null } {
    return this.db.prepare(`SELECT COUNT(*) AS count, MAX(started_at) AS last FROM initiative_runs
      WHERE user_id = ? AND started_at >= ? AND reason IN ('brief_incomplete','brief_not_started','brief_delivery_failed')`)
      .get(userId, since) as { count: number; last: number | null };
  }

  // ------------------------------------------------------------------- items

  savePendingJudgment(userId: number, itemId: number, finding: ResearchFinding, settings: InitiativeSettings, until: number) {
    this.db.prepare(`INSERT OR REPLACE INTO initiative_pending_judgments(user_id,item_id,research,sources,expires_at)
      VALUES(?,?,?,?,?)`).run(userId, itemId, JSON.stringify(finding), JSON.stringify(settings.sources), until);
  }

  clearPendingJudgment(userId: number, itemId: number) {
    this.db.prepare("DELETE FROM initiative_pending_judgments WHERE user_id = ? AND item_id = ?").run(userId, itemId);
  }

  pendingJudgment(userId: number, settings: InitiativeSettings, now: number): { itemId: number; finding: ResearchFinding; expiresAt: number } | null {
    const row = this.db.prepare(`SELECT j.*, i.status FROM initiative_pending_judgments j
      JOIN initiative_items i ON i.id = j.item_id AND i.user_id = j.user_id WHERE j.user_id = ?`).get(userId) as
      { item_id: number; research: string; sources: string; expires_at: number; status: string } | undefined;
    if (!row) return null;
    const sources = parseJson<InitiativeSettings["sources"]>(row.sources, {});
    const restricted = sourcesRestricted(sources, settings.sources);
    const finding = parseJson<ResearchFinding | null>(row.research, null);
    if (finding?.worthTelling && row.status === "open" && !restricted && row.expires_at > now) {
      return { itemId: row.item_id, finding, expiresAt: row.expires_at };
    }
    this.clearPendingJudgment(userId, row.item_id);
    return null;
  }

  /**
   * Start or refresh a watched subject. A key the owner closed or muted stays
   * that way: asking again under the same key never reopens it.
   */
  upsertItem(userId: number, input: {
    key: unknown;
    title: unknown;
    kind?: unknown;
    origin?: string;
    category?: unknown;
    situation?: unknown;
    goal?: unknown;
    question?: unknown;
    alternateQuery?: string;
    sourceQuote?: unknown;
    priority?: unknown;
    protected?: unknown;
    revisitAt?: number | null;
  }, now: number): InitiativeItem | null {
    const key = slug(input.key);
    const title = text(input.title, 160);
    if (!key || !title) return null;
    const kind = (ITEM_KINDS as readonly string[]).includes(String(input.kind)) ? String(input.kind) : "utility";
    const priority = Math.max(0, Math.min(10, Math.round(Number(input.priority) || 0)));
    const existing = this.itemByKey(userId, key);
    if (existing) {
      if (existing.status !== "open") return existing;
      this.db.prepare(`
        UPDATE initiative_items
           SET title = ?, situation = ?, goal = ?, question = ?, priority = ?,
               alternate_query = COALESCE(?, alternate_query), revisit_at = COALESCE(?, revisit_at), updated_at = ?
         WHERE id = ?
      `).run(
        title,
        text(input.situation, 600) || existing.situation,
        text(input.goal, 300) || existing.goal,
        text(input.question, 400) || existing.question,
        Math.max(priority, existing.priority),
        input.alternateQuery ?? null,
        input.revisitAt ?? null,
        now,
        existing.id,
      );
      return this.itemByKey(userId, key);
    }
    this.db.prepare(`
      INSERT INTO initiative_items
        (user_id, key, kind, origin, category, title, situation, goal, question, source_quote,
         priority, protected, revisit_at, created_at, updated_at, alternate_query)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      key,
      kind,
      input.origin ?? "scout",
      slug(input.category, 40) || "general",
      title,
      text(input.situation, 600),
      text(input.goal, 300),
      text(input.question, 400),
      text(input.sourceQuote, 400),
      priority,
      input.protected === true ? 1 : 0,
      input.revisitAt ?? null,
      now,
      now,
      input.alternateQuery ?? null,
    );
    return this.itemByKey(userId, key);
  }

  itemByKey(userId: number, key: string): InitiativeItem | null {
    const row = this.db.prepare("SELECT * FROM initiative_items WHERE user_id = ? AND key = ?")
      .get(userId, slug(key)) as Record<string, unknown> | undefined;
    return row ? presentItem(row) : null;
  }

  listItems(userId: number, status: InitiativeItem["status"] | "all" = "open"): InitiativeItem[] {
    const rows = (status === "all"
      ? this.db.prepare("SELECT * FROM initiative_items WHERE user_id = ? ORDER BY updated_at DESC LIMIT 100").all(userId)
      : this.db.prepare("SELECT * FROM initiative_items WHERE user_id = ? AND status = ? ORDER BY priority DESC, updated_at DESC LIMIT 100").all(userId, status)
    ) as Array<Record<string, unknown>>;
    return rows.map(presentItem);
  }

  /** Open subjects worth looking into now: not parked, due or never researched. */
  researchable(userId: number, now: number): InitiativeItem[] {
    return this.listItems(userId, "open").filter((item) =>
      (item.parkedUntil === null || item.parkedUntil <= now) &&
      (item.revisitAt === null ? item.researchedAt === null : item.revisitAt <= now));
  }

  setItemStatus(userId: number, key: string, status: InitiativeItem["status"], now: number): InitiativeItem | null {
    this.db.prepare("UPDATE initiative_items SET status = ?, updated_at = ? WHERE user_id = ? AND key = ?")
      .run(status, now, userId, slug(key));
    return this.itemByKey(userId, key);
  }

  markResearched(itemId: number, now: number, revisitAt: number | null = null): void {
    this.db.prepare("UPDATE initiative_items SET researched_at = ?, revisit_at = ?, updated_at = ? WHERE id = ?")
      .run(now, revisitAt, now, itemId);
  }

  parkItem(itemId: number, until: number, now: number): void {
    this.db.prepare("UPDATE initiative_items SET parked_until = ?, updated_at = ? WHERE id = ?")
      .run(until, now, itemId);
  }

  // ---------------------------------------------------------------- findings

  recordFinding(userId: number, input: {
    unverified?: string;
    itemId: number | null;
    subjectKey: string;
    category: string;
    claim: string;
    evidence?: string;
    sourceUrls?: readonly string[];
    whyItMatters?: string;
    offer?: string;
    scores?: FindingScores;
    status: FindingStatus;
    rejectReason?: string | null;
    messageText?: string | null;
    expiresAt?: number | null;
    researchText?: string | null;
  }, now: number): InitiativeFinding {
    const result = this.db.prepare(`
      INSERT INTO initiative_findings
        (user_id, item_id, subject_key, category, claim, evidence, source_urls, why_it_matters,
         offer, scores, status, reject_reason, message_text, expires_at, research_text, unverified, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      input.itemId,
      slug(input.subjectKey),
      slug(input.category, 40) || "general",
      text(input.claim, 1_200),
      text(input.evidence, 2_000),
      JSON.stringify([...(input.sourceUrls ?? [])].slice(0, 8)),
      text(input.whyItMatters, 800),
      text(input.offer, 500),
      JSON.stringify(input.scores ?? {}),
      input.status,
      input.rejectReason ?? null,
      input.messageText ?? null,
      input.expiresAt ?? null,
      input.researchText ? input.researchText.slice(0, 20_000) : null,
      input.unverified || null,
      now,
    );
    return this.finding(Number(result.lastInsertRowid))!;
  }

  finding(id: number): InitiativeFinding | null {
    const row = this.db.prepare("SELECT * FROM initiative_findings WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? presentFinding(row) : null;
  }

  /** A correction settles just this subject. A requested recheck reopens it
   * for a fresh read at the requested time without granting authority to act. */
  reviseSentFinding(userId: number, findingId: number, change: { correction: string } | { revisitAt: number }, now: number): boolean {
    return this.db.transaction(() => {
      const finding = this.finding(findingId);
      if (!finding || finding.userId !== userId || finding.sentAt === null || finding.itemId === null) return false;
      if ("correction" in change) {
        this.saveFact(userId, finding.subjectKey, change.correction, "owner", now);
        this.db.prepare("UPDATE initiative_items SET status='closed', updated_at=? WHERE id=? AND user_id=?").run(now, finding.itemId, userId);
        this.db.prepare("UPDATE initiative_findings SET status='superseded', feedback='corrected', feedback_at=? WHERE id=?").run(now, findingId);
      } else {
        this.db.prepare(`UPDATE initiative_items SET status='open', origin='recheck', priority=10,
          parked_until=NULL, revisit_at=?, updated_at=? WHERE id=? AND user_id=?`).run(change.revisitAt, now, finding.itemId, userId);
        this.db.prepare("UPDATE initiative_findings SET feedback='revisit', feedback_at=? WHERE id=?").run(now, findingId);
      }
      return true;
    }).immediate();
  }

  markSent(id: number, messageText: string, now: number, telegramMessageId: number | null = null): void {
    this.db.prepare(`
      UPDATE initiative_findings
         SET status = 'sent', message_text = ?, sent_at = ?, telegram_message_id = ?
       WHERE id = ?
    `).run(messageText, now, telegramMessageId, id);
  }

  queueDelivery(userId: number, candidate: Parameters<InitiativeStore["recordFinding"]>[1], now: number,
    closeItem: boolean, sources: InitiativeSettings["sources"]): InitiativeFinding {
    return this.db.transaction(() => {
      const finding = this.recordFinding(userId, candidate, now);
      this.db.prepare("INSERT INTO initiative_pending_deliveries(user_id,finding_id,close_item,sources) VALUES (?,?,?,?)")
        .run(userId, finding.id, Number(closeItem), JSON.stringify(sources));
      return finding;
    }).immediate();
  }

  pendingDelivery(userId: number, now: number, currentChecks?: ReadonlySet<string>): InitiativeFinding | null {
    const row = this.db.prepare("SELECT finding_id, sources FROM initiative_pending_deliveries WHERE user_id=?")
      .get(userId) as { finding_id: number; sources: string } | undefined;
    if (!row) return null;
    const finding = this.finding(row.finding_id);
    if (!finding) return null;
    const item = this.itemByKey(userId, finding.subjectKey);
    const sources = parseJson<InitiativeSettings["sources"]>(row.sources, {});
    const settings = this.settings(userId);
    const restricted = sourcesRestricted(sources, settings.sources);
    const expired = now >= Math.min(finding.expiresAt ?? Infinity, finding.createdAt + 24 * 60 * 60_000);
    const superseded = currentChecks !== undefined && finding.subjectKey.startsWith("timed-check-") && !currentChecks.has(finding.subjectKey);
    if (!restricted && !expired && !superseded && item?.status === "open" && !(item.parkedUntil && item.parkedUntil > now) &&
        (item.protected || !this.mutedCategories(userId, now).has(item.category))) return finding;
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM initiative_pending_deliveries WHERE user_id=? AND finding_id=?").run(userId, finding.id);
      this.db.prepare("UPDATE initiative_findings SET status=? WHERE id=? AND sent_at IS NULL").run(expired ? "expired" : "superseded", finding.id);
      if ((restricted || superseded) && item?.origin === "scout") this.setItemStatus(userId, item.key, "closed", now);
    })();
    return null;
  }

  finishDelivery(userId: number, finding: InitiativeFinding, now: number, watchInterval: number): void {
    this.db.transaction(() => {
      const row = this.db.prepare("DELETE FROM initiative_pending_deliveries WHERE user_id=? AND finding_id=? RETURNING close_item")
        .get(userId, finding.id) as { close_item: number } | undefined;
      if (!row) return;
      this.markSent(finding.id, finding.messageText!, now);
      const item = this.itemByKey(userId, finding.subjectKey);
      if (!item || item.status !== "open") return;
      this.markResearched(item.id, now, item.origin === "agent" && !row.close_item ? now + watchInterval : null);
      if (row.close_item) this.setItemStatus(userId, item.key, "closed", now);
    }).immediate();
  }

  sentSince(userId: number, since: number): number {
    return Number((this.db.prepare(
      "SELECT COUNT(*) AS n FROM initiative_findings WHERE user_id = ? AND sent_at IS NOT NULL AND sent_at >= ?",
    ).get(userId, since) as { n: number }).n);
  }

  lastSentAt(userId: number): number | null {
    const row = this.db.prepare(
      "SELECT MAX(sent_at) AS at FROM initiative_findings WHERE user_id = ? AND sent_at IS NOT NULL",
    ).get(userId) as { at: number | null };
    return row.at ?? null;
  }

  /** Recently sent findings, newest first: what a reply may be about. */
  recentlySent(userId: number, since: number, limit = 5): InitiativeFinding[] {
    return (this.db.prepare(`
      SELECT * FROM initiative_findings
       WHERE user_id = ? AND sent_at IS NOT NULL AND sent_at >= ?
       ORDER BY sent_at DESC LIMIT ?
    `).all(userId, since, limit) as Array<Record<string, unknown>>).map(presentFinding);
  }

  listFindings(userId: number, limit = 30): InitiativeFinding[] {
    return (this.db.prepare(
      "SELECT * FROM initiative_findings WHERE user_id = ? ORDER BY created_at DESC LIMIT ?",
    ).all(userId, limit) as Array<Record<string, unknown>>).map(presentFinding);
  }

  /** Everything the owner was told or turned down, for the repeat check. */
  ledgerView(userId: number, now: number): LedgerView {
    const told = (this.db.prepare(`
      SELECT subject_key, claim, source_urls FROM initiative_findings
       WHERE user_id = ? AND sent_at IS NOT NULL
       ORDER BY created_at DESC LIMIT 200
    `).all(userId) as Array<Record<string, unknown>>).map((row) => ({
      subjectKey: String(row.subject_key),
      claim: String(row.claim),
      sourceUrls: parseJson<string[]>(row.source_urls, []),
    }));
    return { told, mutedCategories: this.mutedCategories(userId, now) };
  }

  // ---------------------------------------------------------------- feedback

  mutedCategories(userId: number, now: number): Set<string> {
    return new Set((this.db.prepare(
      "SELECT category FROM initiative_category_state WHERE user_id = ? AND muted_until IS NOT NULL AND muted_until > ?",
    ).all(userId, now) as Array<{ category: string }>).map((row) => row.category));
  }

  private applyCategoryFeedback(userId: number, category: string, feedback: FeedbackLabel | "ignored", now: number): void {
    const row = this.db.prepare(
      "SELECT ignored_streak, muted_until FROM initiative_category_state WHERE user_id = ? AND category = ?",
    ).get(userId, category) as { ignored_streak: number; muted_until: number | null } | undefined;
    const next = categoryAfterFeedback(
      { ignoredStreak: row?.ignored_streak ?? 0, mutedUntil: row?.muted_until ?? null },
      feedback,
      now,
    );
    this.db.prepare(`
      INSERT INTO initiative_category_state (user_id, category, ignored_streak, muted_until)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, category) DO UPDATE SET
        ignored_streak = excluded.ignored_streak, muted_until = excluded.muted_until
    `).run(userId, category, next.ignoredStreak, next.mutedUntil);
  }

  /** The owner reacted to something Breadboard told them. */
  recordFeedback(userId: number, findingId: number, feedback: FeedbackLabel, now: number): InitiativeFinding | null {
    if (!(FEEDBACK_LABELS as readonly string[]).includes(feedback)) return null;
    const finding = this.finding(findingId);
    if (!finding || finding.userId !== userId || finding.sentAt === null) return null;
    const status: FindingStatus = feedback === "accepted" || feedback === "more" ? "acted" : "dismissed";
    return this.db.transaction(() => {
      this.db.prepare("UPDATE initiative_findings SET status = ?, feedback = ?, feedback_at = ? WHERE id = ?")
        .run(status, feedback, now, findingId);
      this.applyCategoryFeedback(userId, finding.category, feedback, now);
      if (status === "dismissed" && finding.itemId !== null) {
        this.db.prepare("UPDATE initiative_items SET status = 'closed', updated_at = ? WHERE id = ? AND protected = 0")
          .run(now, finding.itemId);
      }
      return this.finding(findingId);
    })();
  }

  /**
   * Silence is feedback too. A finding nobody answered in two days is marked
   * ignored and its subject is left alone for a week, so the same thing does
   * not come back tomorrow; "no reply" is never a reason to say it again.
   */
  sweepIgnored(userId: number, now: number): number {
    const stale = (this.db.prepare(`
      SELECT * FROM initiative_findings
       WHERE user_id = ? AND status = 'sent' AND feedback IS NULL
         AND sent_at IS NOT NULL AND sent_at <= ?
    `).all(userId, now - IGNORED_AFTER_MS) as Array<Record<string, unknown>>).map(presentFinding);
    if (stale.length === 0) return 0;
    this.db.transaction(() => {
      for (const finding of stale) {
        this.db.prepare("UPDATE initiative_findings SET status = 'ignored', feedback = 'ignored', feedback_at = ? WHERE id = ?")
          .run(now, finding.id);
        this.applyCategoryFeedback(userId, finding.category, "ignored", now);
        if (finding.itemId !== null) this.parkItem(finding.itemId, now + PARK_AFTER_IGNORED_MS, now);
      }
    })();
    return stale.length;
  }

  /**
   * The owner wrote back after this was sent. Whatever they said, it was not
   * ignored; what they thought of it is for the agent that read the reply.
   */
  markAnswered(userId: number, since: number, now: number): number {
    return this.db.prepare(`
      UPDATE initiative_findings SET feedback = 'replied', feedback_at = ?
       WHERE user_id = ? AND status = 'sent' AND feedback IS NULL
         AND sent_at IS NOT NULL AND sent_at >= ?
    `).run(now, userId, since).changes;
  }

  // ------------------------------------------------------------------- facts

  fact(userId: number, key: string): string | null {
    const row = this.db.prepare("SELECT answer FROM initiative_facts WHERE user_id = ? AND key = ?")
      .get(userId, slug(key)) as { answer: string } | undefined;
    return row?.answer ?? null;
  }

  saveFact(userId: number, key: string, answer: string, settledBy: string, now: number): void {
    const clean = slug(key);
    if (!clean || !answer.trim()) return;
    this.db.prepare(`
      INSERT INTO initiative_facts (user_id, key, answer, settled_by, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, key) DO UPDATE SET answer = excluded.answer, settled_by = excluded.settled_by
    `).run(userId, clean, text(answer, 600), settledBy, now);
  }

  facts(userId: number): Array<{ key: string; answer: string }> {
    return this.db.prepare(
      "SELECT key, answer FROM initiative_facts WHERE user_id = ? ORDER BY created_at DESC LIMIT 60",
    ).all(userId) as Array<{ key: string; answer: string }>;
  }

  // -------------------------------------------------------------------- runs

  recordRun(userId: number, run: {
    startedAt: number;
    outcome: InitiativeRun["outcome"];
    reason?: SkipReason | string | null;
    backgroundCalls?: number;
    researchTurns?: number;
    detail?: string | null;
  }): void {
    this.db.prepare(`
      INSERT INTO initiative_runs (user_id, started_at, outcome, reason, background_calls, research_turns, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      run.startedAt,
      run.outcome,
      run.reason ?? null,
      run.backgroundCalls ?? 0,
      run.researchTurns ?? 0,
      run.detail ? run.detail.slice(0, 2_000) : null,
    );
  }

  /** Model work already spent today, for the daily budget. */
  spentSince(userId: number, since: number): { backgroundCalls: number; researchTurns: number } {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(background_calls), 0) AS b, COALESCE(SUM(research_turns), 0) AS r
        FROM initiative_runs WHERE user_id = ? AND started_at >= ?
    `).get(userId, since) as { b: number; r: number };
    return { backgroundCalls: Number(row.b), researchTurns: Number(row.r) };
  }

  recentRuns(userId: number, limit = 20): InitiativeRun[] {
    return (this.db.prepare(
      "SELECT * FROM initiative_runs WHERE user_id = ? ORDER BY started_at DESC, id DESC LIMIT ?",
    ).all(userId, limit) as Array<Record<string, unknown>>).map((row) => ({
      id: Number(row.id),
      startedAt: Number(row.started_at),
      outcome: row.outcome as InitiativeRun["outcome"],
      reason: (row.reason as string | null) ?? null,
      backgroundCalls: Number(row.background_calls),
      researchTurns: Number(row.research_turns),
      detail: (row.detail as string | null) ?? null,
    }));
  }
}
