// One pass of Breadboard deciding, on its own, whether it has something worth
// telling the owner.
//
// The order is the design. Everything that costs nothing runs first, and a
// pass that could not speak anyway stops there. Then the background model the
// owner chose looks at what is new and at what they care about, and names a
// few subjects worth looking into. Only the best of those gets real research,
// on the main model, and only a finding that is specific to this owner, backed
// by a source that was read, and not already told gets written up and sent.
// Most passes end in silence, and that is the intended outcome.
//
// Every model and side effect comes in through `InitiativeDeps`, so the whole
// decision path is tested with no model, no network and no Telegram.

import {
  briefDue,
  EXTRA_SOURCES,
  findingGate,
  localDay,
  morningHours,
  normalizeScores,
  normalizeUrl,
  OWNER_ACTIVE_MINUTES,
  scoreTotal,
  sendGate,
  sourceEnabled,
  sourcesRestricted,
  startOfLocalDay,
  type FindingScores,
  type InitiativeSettings,
  type SkipReason,
} from "./gate.ts";
import { reviewedSuggestion, SCOUT_REVISION, unsolicited } from "./minds.ts";
import { timelyResearchLead } from "./opportunities.ts";
import { CONNECTED_KEY, type ConnectedLead } from "./connected-opportunities.ts";
import { discoveryContext, discoveryLead, discoveryObservations, discoveryProfile, discoveryStillGrounded, discoveryTriggers, type DiscoveryInput } from "./discovery.ts";
import type { DailyRhythm } from "./places.ts";
import type { ReaderInput } from "./reader.ts";
import type { InitiativeFinding, InitiativeItem, InitiativeStore } from "./store.ts";

/** How often a pass may start, per owner. */
export const TICK_INTERVAL_MS = 10 * 60_000;
/** Research can run long; the lease outlives it. */
export const LEASE_TTL_MS = 30 * 60_000;
/** Passes that spend model work are spaced at least this far apart. */
export const WORK_INTERVAL_MS = 2 * 60 * 60_000;
/** A cold runtime at first activity should not cost the owner the morning. */
const BRIEF_RETRY_MS = 5 * 60_000;
/** The owner's interests are re-read at most this often. */
export const INTEREST_MAP_TTL_MS = 24 * 60 * 60_000;
/** Daily ceilings on model work, whatever the passes find. */
export const DAILY_BACKGROUND_CALLS = 28;
export const DAILY_RESEARCH_TURNS = 8;
/** How often something the owner asked to be watched is checked again. */
export const WATCH_RECHECK_MS = 6 * 60 * 60_000;
/** A watch nobody settled is closed after this long. */
export const WATCH_MAX_AGE_MS = 21 * 24 * 60 * 60_000;
/** Subjects waiting to be researched before no more are thought of. */
export const SUBJECT_BACKLOG = 6;
/** Subjects researched in one pass, best first, until one earns a message. */
export const RESEARCH_PER_PASS = 2;

export interface Signal {
  id: string;
  source: string;
  title: string;
  summary: string;
  timestamp?: string;
  relatedIds?: string[];
  check?: { kind: "failed-routine" | "overlap"; at: string };
}

export interface ScoutCandidate {
  key: string;
  title: string;
  kind?: string;
  category?: string;
  situation?: string;
  goal?: string;
  question?: string;
  alternateQuery?: string;
  sourceQuote?: string;
  priority?: number;
  protected?: boolean;
}

export interface ScoutInput {
  now: Date;
  ownerModel: string;
  interestMap: string | null;
  refreshInterestMap: boolean;
  newSignals: Signal[];
  /** Previously seen observations that may change the meaning of a new signal. */
  relatedSignals?: Signal[];
  openItems: InitiativeItem[];
  /** What was already told or turned down, so it is not proposed again. */
  told: Array<{ key: string; claim: string }>;
  closedKeys: string[];
  mutedCategories: string[];
  facts: Array<{ key: string; answer: string }>;
}

export interface ResearchFinding {
  worthTelling: boolean;
  /** Set by the engine only. Preserve the wording across judge retries. */
  editedForReader?: boolean;
  /** A sendable reminder of what prompted an unsolicited suggestion. */
  opening?: string;
  claim: string;
  evidence: string;
  sourceUrls: string[];
  sourceTitles?: string[];
  whyItMatters: string;
  offer: string;
  condition?: string;
  /** A send-ready sentence naming the specific fact Bread couldn't confirm. */
  unverified?: string;
  expiresAt: number | null;
  /** Read in the owner's own mail, files or accounts; no web page to cite. */
  ownData?: boolean;
  /** The subject is finished and needs no more watching. */
  resolved?: boolean;
  /** What the turn already did about it, in the owner's own systems. */
  did?: string;
  /** The research answer in full, kept with the finding. */
  raw: string;
}

/** Recovered from the currently permitted sources, never saved on a queued item. */
export type ResearchSubject = InitiativeItem & {
  triggers?: Array<Pick<Signal, "source" | "title" | "timestamp"> & { quote: string }>;
};

export interface InitiativeDeps {
  now: () => Date;
  store: InitiativeStore;
  telegramReady: (userId: number) => boolean;
  ownerActive: (userId: number, minutes: number) => boolean;
  allowanceUsedPercent: (userId: number) => Promise<number | null>;
  signals: (userId: number, settings: InitiativeSettings) => Promise<Signal[]>;
  connected?: (userId: number, settings: InitiativeSettings, signals: Signal[], now: Date) => Promise<ConnectedLead[]>;
  readConnected?: (userId: number, lead: ConnectedLead, now: Date, alreadyTold: string[], claimRetry: () => boolean) => Promise<ResearchFinding | null>;
  ownerModel: (userId: number) => Promise<string>;
  scout: (userId: number, input: ScoutInput, claimRetry?: () => boolean) => Promise<{
    candidates: ScoutCandidate[];
    interestMap?: string;
  } | null>;
  research: (
    userId: number,
    item: InitiativeItem,
    ownerModel: string,
    alreadyTold: readonly string[],
    readOnly?: boolean,
  ) => Promise<ResearchFinding | "runtime_off" | "turn_not_started" | null>;
  planDiscovery?: (userId: number, input: DiscoveryInput, claimRetry: () => boolean) => Promise<unknown>;
  discover?: (userId: number, item: ResearchSubject, owner: string, prior: string[], now: Date,
    claimCall: () => boolean) => Promise<ResearchFinding | null>;
  editSuggestion?: (userId: number, input: ReaderInput, claimRetry: () => boolean) => Promise<ResearchFinding | null>;
  judge: (userId: number, input: {
    now: Date;
    item: ResearchSubject;
    finding: ResearchFinding;
    readerMessage: string | null;
    ownerModel: string;
    told: Array<{ key: string; claim: string }>;
  }, claimRetry?: () => boolean) => Promise<FindingScores | null>;
  compose: (userId: number, item: InitiativeItem, finding: ResearchFinding, claimRetry?: () => boolean) => Promise<string>;
  /**
   * The day's opening message, from a turn that looked at the day first.
   * "" means today holds nothing worth a message.
   */
  brief: (userId: number, ownerModel: string, watching: readonly string[], claimCall?: () => boolean) => Promise<
    string | "runtime_off" | null
  >;
  /**
   * Confirmed activity and the owner's recent local start times.
   */
  rhythm?: (userId: number) => Promise<DailyRhythm | null>;
  /** `findingId` is null for a morning brief. */
  send: (userId: number, text: string, findingId: number | null) => Promise<void>;
  leaseOwner?: string;
}

export interface PassTrace {
  newSignals: number;
  scoutUnavailable?: boolean;
  candidates: ScoutCandidate[];
  researched: Array<{
    key: string;
    worthTelling: boolean;
    claim: string;
    scores: FindingScores | null;
    total: number | null;
    rejected: string | null;
  }>;
}

export interface PassResult {
  outcome: "quiet" | "raised" | "skipped" | "practice" | "throttled";
  reason?: SkipReason | string;
  /** The message sent, or in practice the one that would have been. */
  message?: string;
  finding?: InitiativeFinding;
  backgroundCalls: number;
  researchTurns: number;
  trace: PassTrace;
}

export interface PassOptions {
  /** Find and record, never send, whatever the mode. */
  dryRun?: boolean;
  /** Ignore pacing between passes (the dry-run script, tests). */
  force?: boolean;
  /** Choose subjects afresh even if nothing new came in (the dry-run script). */
  rescout?: boolean;
}

function latest(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  return right === null ? left : Math.max(left, right);
}

/**
 * The morning brief: once a day, when the owner starts their day, an agent
 * turn looks at what the day holds and opens it with one message.
 */
export async function runMorningBrief(
  userId: number,
  deps: InitiativeDeps,
  options: PassOptions = {},
): Promise<{ outcome: "sent" | "practice" | "nothing" | "skipped"; reason?: string; message?: string }> {
  const { store } = deps;
  const now = deps.now();
  const at = now.getTime();
  const settings = store.settings(userId);
  const practice = options.dryRun === true || settings.mode === "practice";
  if (settings.mode === "off" && !options.dryRun) return { outcome: "skipped", reason: "off" };
  if (!settings.morningBrief && !options.dryRun) return { outcome: "skipped", reason: "brief_off" };
  const today = localDay(now);
  let briefStart: number | null = null;
  if (!options.force) {
    if (store.briefState(userId).day === today) return { outcome: "skipped", reason: "done_today" };
    if (!morningHours(now)) return { outcome: "skipped", reason: "not_morning" };
    const rhythm = deps.rhythm ? await deps.rhythm(userId).catch(() => null) : null;
    briefStart = rhythm?.firstSeenTodayAt ?? null;
    if (!briefDue({
      now,
      briefOnActivity: settings.briefOnActivity,
      quietStart: settings.quietStart,
      quietEnd: settings.quietEnd,
      typicalStartMinutes: rhythm?.typicalStartMinutes ?? null,
      firstSeenTodayAt: briefStart,
    })) return { outcome: "skipped", reason: "not_morning" };
  }
  const gate = sendGate({
    now,
    settings: { ...settings, mode: settings.mode === "off" ? "practice" : settings.mode },
    lastSentAt: null,
    briefStart,
    // Starting a conversation is a reason to greet them, not to wait 20 minutes.
    ownerActive: false,
    allowanceUsedPercent: await deps.allowanceUsedPercent(userId),
    telegramReady: deps.telegramReady(userId),
  });
  if (!gate.ok && !(practice && SPEAKING_ONLY.has(gate.reason))) {
    return { outcome: "skipped", reason: gate.reason };
  }
  let backgroundCalls = 0;
  let remaining = DAILY_BACKGROUND_CALLS;
  if (!options.dryRun) {
    const since = startOfLocalDay(now);
    const spent = store.spentSince(userId, since);
    if (spent.researchTurns >= DAILY_RESEARCH_TURNS) return { outcome: "skipped", reason: "daily_budget" };
    remaining -= spent.backgroundCalls;
    const failed = store.briefFailuresSince(userId, since);
    // Let discoveries use the remaining turns after one retry. Check before
    // taking the shared lease so the normal discovery pass can start now.
    if (failed.count >= 2 || (failed.last !== null && at - failed.last < BRIEF_RETRY_MS)) {
      return { outcome: "skipped", reason: "brief_incomplete" };
    }
  }
  const owner = deps.leaseOwner ?? `${process.pid}-brief-${at}`;
  if (!store.claimLease(userId, owner, at, LEASE_TTL_MS)) return { outcome: "skipped", reason: "leased" };
  try {
    // The attendance check and the background tick can both finish reading
    // activity between the first receipt check and the lease acquisition.
    if (!options.force && store.briefState(userId).day === today) return { outcome: "skipped", reason: "done_today" };
    const text = await deps.brief(
      userId,
      await deps.ownerModel(userId),
      store.listItems(userId, "open").filter(item => item.origin === "agent").map(item => item.title),
      () => {
        if (backgroundCalls >= remaining) return false;
        backgroundCalls++;
        return true;
      },
    );
    if (text === "runtime_off") return { outcome: "skipped", reason: "runtime_off" };
    if (text === null || text === "turn_not_started") {
      const reason = text === null ? "brief_incomplete" : "brief_not_started";
      store.recordRun(userId, { startedAt: at, backgroundCalls, outcome: "skipped", reason, researchTurns: text === null ? 1 : 0 });
      return { outcome: "skipped", reason };
    }
    const message = text.trim();
    if (!message) {
      store.markBrief(userId, today, null);
      store.recordRun(userId, { startedAt: at, backgroundCalls, outcome: "quiet", reason: "brief_nothing", researchTurns: 1 });
      return { outcome: "nothing" };
    }
    if (practice) {
      store.markBrief(userId, today, null);
      store.recordRun(userId, { startedAt: at, backgroundCalls, outcome: "practice", reason: "brief", researchTurns: 1, detail: message });
      return { outcome: "practice", message };
    }
    const finished = deps.now();
    if (!options.force && (!morningHours(finished) || localDay(finished) !== today)) {
      store.recordRun(userId, { startedAt: at, backgroundCalls, outcome: "skipped", reason: "not_morning", researchTurns: 1 });
      return { outcome: "skipped", reason: "not_morning" };
    }
    // A long-running check may have used a source that is now disabled.
    const current = store.settings(userId);
    if (sourcesRestricted(settings.sources, current.sources)) {
      store.recordRun(userId, { startedAt: at, backgroundCalls, outcome: "skipped", reason: "sources_changed", researchTurns: 1 });
      return { outcome: "skipped", reason: "sources_changed" };
    }
    const delivery = await deliveryGate(userId, deps, "brief", briefStart);
    if (!delivery.ok) {
      store.recordRun(userId, { startedAt: at, backgroundCalls, outcome: "skipped", reason: delivery.reason, researchTurns: 1 });
      return { outcome: "skipped", reason: delivery.reason };
    }
    try {
      await deps.send(userId, message, null);
    } catch {
      // An unavailable phone must not start another research turn on every
      // heartbeat. Count an attempted delivery against the same retry limit.
      store.recordRun(userId, { startedAt: at, backgroundCalls, outcome: "skipped", reason: "brief_delivery_failed", researchTurns: 1 });
      return { outcome: "skipped", reason: "brief_delivery_failed" };
    }
    store.markBrief(userId, today, deps.now().getTime());
    store.recordRun(userId, { startedAt: at, backgroundCalls, outcome: "raised", reason: "brief", researchTurns: 1, detail: message });
    return { outcome: "sent", message };
  } finally {
    store.releaseLease(userId, owner);
  }
}

/** Rules about speaking do not apply to a pass that will not speak. */
const SPEAKING_ONLY: ReadonlySet<SkipReason> = new Set([
  "no_telegram",
  "quiet_hours",
  "min_gap",
  "owner_active",
]);

/** Recheck the owner's switches and local time after a potentially long turn. */
async function deliveryGate(userId: number, deps: InitiativeDeps, kind: "brief" | "discovery" | "notice", briefStart?: number | null) {
  const now = deps.now();
  const settings = deps.store.settings(userId);
  const brief = kind === "brief";
  if (settings.mode !== "on" || (brief && !settings.morningBrief)) return { ok: false, reason: "off" } as const;
  return sendGate({
    now, settings, briefStart,
    lastSentAt: brief ? null : latest(deps.store.lastSentAt(userId), deps.store.briefState(userId).sentAt),
    ownerActive: kind === "notice" && deps.ownerActive(userId, OWNER_ACTIVE_MINUTES),
    allowanceUsedPercent: await deps.allowanceUsedPercent(userId),
    telegramReady: deps.telegramReady(userId),
  });
}

export async function runInitiativePass(
  userId: number,
  deps: InitiativeDeps,
  options: PassOptions = {},
): Promise<PassResult> {
  const { store } = deps;
  const now = deps.now();
  const at = now.getTime();
  const trace: PassTrace = { newSignals: 0, candidates: [], researched: [] };
  const result = (
    outcome: PassResult["outcome"],
    extra: Partial<PassResult> = {},
  ): PassResult => ({ outcome, backgroundCalls: 0, researchTurns: 0, trace, ...extra });

  const settings = store.settings(userId);
  const practice = options.dryRun === true || settings.mode === "practice";
  if (settings.mode === "off" && !options.dryRun) return result("skipped", { reason: "off" });
  if (!options.force && at - store.lastTickAt(userId) < TICK_INTERVAL_MS) return result("throttled");

  const owner = deps.leaseOwner ?? `${process.pid}-${at}`;
  if (!store.claimLease(userId, owner, at, LEASE_TTL_MS)) {
    return result("skipped", { reason: "leased" });
  }

  let backgroundCalls = 0;
  let researchTurns = 0;
  const finish = (
    outcome: "quiet" | "raised" | "skipped" | "practice",
    extra: Partial<PassResult> = {},
  ): PassResult => {
    store.recordRun(userId, {
      startedAt: at,
      outcome,
      reason: extra.reason ?? null,
      backgroundCalls,
      researchTurns,
      detail: JSON.stringify({
        newSignals: trace.newSignals,
        candidates: trace.candidates.map((candidate) => candidate.key),
        researched: trace.researched,
      }),
    });
    return { outcome, backgroundCalls, researchTurns, trace, ...extra };
  };

  async function deliver(finding: InitiativeFinding): Promise<PassResult> {
    let currentChecks: Set<string> | undefined;
    if (finding.subjectKey.startsWith("timed-check-")) {
      // Research, composing or a failed delivery can outlast the condition
      // that prompted it. Drop a recovered check or a moved appointment.
      const currentSignals = await deps.signals(userId, store.settings(userId));
      const now = deps.now().getTime();
      currentChecks = new Set(currentSignals.flatMap(signal => {
        const lead = timelyResearchLead(signal, now);
        return lead ? [lead.candidate.key] : [];
      }));
      if (finding.subjectKey.startsWith(CONNECTED_KEY) && deps.connected) {
        const fresh = await deps.connected(userId, store.settings(userId), currentSignals, deps.now());
        for (const lead of fresh) currentChecks.add(lead.candidate.key);
      }
    }
    const discovery = store.itemByKey(userId, finding.subjectKey)?.origin === "discovery";
    const delivery = await deliveryGate(userId, deps, discovery ? "discovery" : "notice");
    if (!delivery.ok) return finish("skipped", { reason: delivery.reason, finding });
    const current = store.pendingDelivery(userId, deps.now().getTime(), currentChecks);
    if (current?.id !== finding.id || !finding.messageText) return finish("quiet", { reason: "no_subject" });
    try {
      await deps.send(userId, finding.messageText, finding.id);
    } catch {
      return finish("skipped", { reason: "delivery_failed", finding });
    }
    store.finishDelivery(userId, finding, deps.now().getTime(), WATCH_RECHECK_MS);
    return finish("raised", { message: finding.messageText, finding: store.finding(finding.id) ?? finding });
  }

  try {
    // Silence is feedback: settle what nobody answered before deciding anything.
    store.sweepIgnored(userId, at);

    // A verified discovery is new information even during a desktop chat.
    // Keep the existing pause on other work without consuming its signals.
    const webDiscovery = Boolean(deps.discover && deps.planDiscovery) && settings.sources.web !== false;
    const discoveryOnly = !practice && deps.ownerActive(userId, OWNER_ACTIVE_MINUTES);
    const gate = sendGate({
      now,
      settings: options.dryRun && settings.mode === "off" ? { ...settings, mode: "practice" } : settings,
      lastSentAt: latest(store.lastSentAt(userId), store.briefState(userId).sentAt),
      ownerActive: discoveryOnly && !webDiscovery,
      allowanceUsedPercent: await deps.allowanceUsedPercent(userId),
      telegramReady: deps.telegramReady(userId),
    });
    if (!gate.ok && !(practice && SPEAKING_ONLY.has(gate.reason))) {
      return finish("skipped", { reason: gate.reason });
    }

    const waiting = !practice ? store.pendingDelivery(userId, at) : null;
    if (waiting) return await deliver(waiting);
    const day = localDay(now);
    const discoveryMarker = `discovery-plan:${day}`;
    if (discoveryOnly && !store.newSignalIds(userId, [discoveryMarker]).size &&
        !store.researchable(userId, at).some(item => item.origin === "discovery")) {
      return finish("skipped", { reason: "owner_active" });
    }

    // A dry run is the owner asking for one pass on purpose: it spends from
    // their allowance knowingly, so the daily ceiling on unattended work
    // does not hold it back (its own run still counts against later passes).
    const spent = options.dryRun
      ? { backgroundCalls: 0, researchTurns: 0 }
      : store.spentSince(userId, startOfLocalDay(now));
    let pending = practice ? null : store.pendingJudgment(userId, settings, at);
    const claimBackgroundCall = () => {
      if (spent.backgroundCalls + backgroundCalls >= DAILY_BACKGROUND_CALLS) return false;
      backgroundCalls += 1;
      return true;
    };
    if (
      spent.backgroundCalls >= DAILY_BACKGROUND_CALLS ||
      (spent.researchTurns >= DAILY_RESEARCH_TURNS && !pending)
    ) {
      return finish("skipped", { reason: "daily_budget" });
    }

    // ------------------------------------------------ is there anything new?
    const lastWork = store.lastWork(userId);
    const retryIncomplete = pending || (lastWork && ["scout_incomplete", "research_incomplete", "judgment_incomplete", "runtime_off", "turn_not_started"].includes(lastWork.reason ?? ""));
    const rested = options.force || !lastWork || at - lastWork.at >= (retryIncomplete ? TICK_INTERVAL_MS : WORK_INTERVAL_MS);
    if (pending && !rested) return finish("skipped", { reason: "resting" });
    const signals = await deps.signals(userId, settings);
    const timely = new Map(signals.flatMap(signal => {
      const lead = timelyResearchLead(signal, at);
      return lead ? [[lead.candidate.key, lead] as const] : [];
    }));
    // Keep private excerpts out of the web planner, generic agent turns,
    // interest map, search terms and the durable queue.
    const connected = new Map<string, ConnectedLead>();
    if (rested && !discoveryOnly && deps.connected && deps.readConnected &&
        EXTRA_SOURCES.some(key => sourceEnabled(settings.sources,key))) {
      // When nothing needs work, don't redownload an unchanged inbox on every
      // heartbeat. Manual checks, retries and final verification always read fresh.
      const lastRead = store.lastConnectedRead(userId);
      const due = options.force || options.dryRun || retryIncomplete || lastRead === undefined ||
        at < lastRead || at - lastRead >= 30 * 60_000;
      const leads = due ? await deps.connected(userId, settings, signals, now) : [];
      if (due && !options.dryRun) store.markConnectedRead(userId,at);
      for (const lead of leads) {
        const existing = store.itemByKey(userId, lead.candidate.key);
        if (existing && existing.status !== "open") continue;
        if (connected.size >= 5 && (!pending || existing?.id !== pending.itemId)) continue;
        connected.set(lead.candidate.key, lead);
        timely.set(lead.candidate.key, { candidate:lead.candidate, expiresAt:lead.expiresAt });
      }
    }
    const fresh = store.newSignalIds(userId, signals.map((signal) => signal.id));
    const newSignals = discoveryObservations(signals.filter(signal => fresh.has(signal.id)));
    const related = new Set(newSignals.flatMap(signal => signal.relatedIds ?? []));
    const relatedSignals = signals.filter(signal => related.has(signal.id) && !newSignals.includes(signal)).slice(0, 10);
    trace.newSignals = newSignals.length;
    // A scout whose idea of a good subject has since changed: what it queued
    // and nobody looked into goes, and its note on the owner is rewritten.
    const outdatedScout = store.scoutRevision(userId) < SCOUT_REVISION;
    if (outdatedScout) store.retireScoutItems(userId, at);
    const map = outdatedScout ? null : store.interestMap(userId);
    const mapStale = options.rescout === true || !map || at - map.at >= INTEREST_MAP_TTL_MS;
    const availableSubjects = () => store.researchable(userId, at)
      .filter(item => item.origin !== "discovery" || webDiscovery)
      .filter(item => item.origin !== "scout" || !item.key.startsWith("timed-check-") || timely.has(item.key));
    let researchable = availableSubjects();
    const seekDiscovery = webDiscovery && store.newSignalIds(userId, [discoveryMarker]).size > 0 &&
      !researchable.some(item => item.origin === "discovery");
    // An active-owner pass deliberately skipped the private reads. Their
    // absence here says nothing about whether a pending finding is current.
    if (discoveryOnly && pending && !researchable.some(item => item.id === pending?.itemId && item.origin === "discovery")) {
      return finish("skipped", { reason: "owner_active" });
    }
    if (pending && !researchable.some(item => item.id === pending?.itemId)) {
      store.clearPendingJudgment(userId, pending.itemId);
      pending = null;
    }
    const newChecks = discoveryOnly ? [] : [...timely.values()].filter(({ candidate }) => !store.itemByKey(userId, candidate.key));

    if (researchable.length === 0 && newSignals.length === 0 && newChecks.length === 0 && !mapStale && !seekDiscovery) {
      return finish("skipped", { reason: "nothing_new" });
    }
    if (!rested) return finish("skipped", { reason: "resting" });

    // ----------------------------------------- what is worth looking into?
    const ownerModel = await deps.ownerModel(userId);
    const observations = discoveryContext(ownerModel, signals);
    const ledger = store.ledgerView(userId, at);
    // Keep the full ledger for local duplicate checks. A sent message about
    // an attachment is still private when the web planner runs tomorrow.
    const publicHistory = ledger.told.filter(entry => !entry.subjectKey.startsWith(CONNECTED_KEY)).slice(0,40);
    const told = publicHistory.map((entry) => ({ key: entry.subjectKey, claim: entry.claim }));
    const facts = store.facts(userId).filter(fact => !fact.key.startsWith(CONNECTED_KEY));
    for (const { candidate } of newChecks) {
      store.upsertItem(userId, { ...candidate, origin: "scout" }, at);
      trace.candidates.push(candidate);
    }
    if (newChecks.length) researchable = availableSubjects();

    // With plenty already waiting to be looked into, work through those
    // before thinking of more; the signals stay new for the next pass.
    const scoutNeeded = (newSignals.length > 0 || mapStale) && (researchable.length < SUBJECT_BACKLOG || options.rescout);
    if (!pending && seekDiscovery && deps.planDiscovery && claimBackgroundCall()) {
      const plan = await deps.planDiscovery(userId, {
        today: day, profile: discoveryProfile(ownerModel, 9_000),
        observations: discoveryObservations(signals).map(({ source, title, summary, timestamp }) => ({
          source, title, summary: summary.slice(0, 400), timestamp,
        })),
        previousInvestigations: store.recentDiscoveryTopics(userId), previouslyTold: told.map(entry => entry.claim),
        mutedCategories: [...ledger.mutedCategories], ownerCorrections: facts,
      }, claimBackgroundCall);
      if (plan && typeof plan === "object" && "direction" in plan) {
        const lead = discoveryLead(plan.direction, observations, day);
        if (lead && !ledger.mutedCategories.has(lead.category.toLowerCase())) {
          store.upsertItem(userId, { ...lead, origin: "discovery" }, at);
          trace.candidates.push(lead);
          researchable = availableSubjects();
        }
        if (lead || plan.direction === null) store.markSignalsSeen(userId, [discoveryMarker], at);
        else trace.scoutUnavailable = true;
      } else trace.scoutUnavailable = true;
    }
    if (!discoveryOnly && !pending && scoutNeeded && claimBackgroundCall()) {
      const scouted = await deps.scout(userId, {
        now,
        ownerModel,
        interestMap: map?.text ?? null,
        refreshInterestMap: mapStale,
        newSignals,
        relatedSignals,
        openItems: store.listItems(userId, "open").filter(item => !item.key.startsWith(CONNECTED_KEY)),
        told,
        closedKeys: [
          ...store.listItems(userId, "closed"),
          ...store.listItems(userId, "muted"),
        ].map((item) => item.key).filter(key => !key.startsWith(CONNECTED_KEY)),
        mutedCategories: [...ledger.mutedCategories],
        facts,
      }, claimBackgroundCall);
      if (!scouted) trace.scoutUnavailable = true;
      if (scouted) {
        // Only now have these signals actually been weighed.
        store.markSignalsSeen(userId, newSignals.map(signal => signal.id), at);
        if (scouted.interestMap?.trim()) store.saveInterestMap(userId, scouted.interestMap.trim(), at);
        else if (mapStale && map) store.saveInterestMap(userId, map.text, at);
        store.markScoutRevision(userId, SCOUT_REVISION);
        const candidates = scouted.candidates.slice(0, 6);
        trace.candidates.push(...candidates);
        for (const candidate of candidates) {
          store.upsertItem(userId, { ...candidate, origin: "scout" }, at);
        }
        researchable = availableSubjects();
      }
    }

    const picks = researchable
      .filter(item => !discoveryOnly || item.origin === "discovery")
      .filter((item) => item.protected || !ledger.mutedCategories.has(item.category))
      .sort((left, right) =>
        Number(right.id === pending?.itemId) - Number(left.id === pending?.itemId) ||
        Number(right.origin === "agent" && right.protected) - Number(left.origin === "agent" && left.protected) ||
        Number(timely.has(right.key)) - Number(timely.has(left.key)) ||
        Number(right.origin === "discovery") - Number(left.origin === "discovery") || right.priority - left.priority ||
        (connected.get(right.key)?.score ?? 0) - (connected.get(left.key)?.score ?? 0))
      .slice(0, RESEARCH_PER_PASS);
    if (picks.length === 0) {
      return trace.scoutUnavailable ? finish("skipped", { reason: "scout_incomplete" }) : finish("quiet", { reason: "no_subject" });
    }

    // ------------------------------------------------- look into the best
    for (const picked of picks) {
      const link = connected.get(picked.key);
      const item: ResearchSubject = link ? {
        ...picked, title:link.record.title, sourceQuote:link.anchor.title,
        triggers:(link.record.related.length ? link.record.related : [link.anchor]).map(observation => ({
          source:observation.source, title:observation.title, timestamp:observation.timestamp,
          quote:observation.summary.slice(0,350) || observation.title,
        })),
      } : picked.origin === "discovery" || picked.origin === "scout"
        ? { ...picked, triggers: discoveryTriggers(picked, signals) } : picked;
      const savedResearch = item.id === pending?.itemId ? pending.finding : null;
      if (!savedResearch && spent.researchTurns + researchTurns >= DAILY_RESEARCH_TURNS) break;
      if (item.origin === "discovery" && !discoveryStillGrounded(observations, item)) {
        if (!options.dryRun) store.setItemStatus(userId, item.key, "closed", at);
        continue;
      }
      if (link && !savedResearch && !claimBackgroundCall()) break;
      if (!savedResearch) researchTurns += 1;
      const research = savedResearch ?? (link && deps.readConnected
        ? await deps.readConnected(userId, link, now, told.map(entry => entry.claim), claimBackgroundCall)
        : item.origin === "discovery" && deps.discover
        ? await deps.discover(userId, item, ownerModel, publicHistory.map(entry => [entry.claim, ...entry.sourceUrls].join(" ")), now, claimBackgroundCall)
        : await deps.research(
          userId, item, ownerModel,
          ledger.told.filter((entry) => entry.subjectKey === item.key).map((entry) => entry.claim),
          practice || Boolean(retryIncomplete),
        ));
      if (research === "runtime_off" || research === "turn_not_started") {
        researchTurns -= 1;
        return finish("skipped", { reason: research });
      }
      if (research === null) {
        // A failed turn or unreadable answer is still an open question. Stop
        // this pass so a broken runtime cannot consume the next subject too.
        return finish("skipped", { reason: "research_incomplete" });
      }
      // Something Breadboard thought of is looked into once. Something the
      // owner asked it to watch is checked again until it is settled, or
      // until it has plainly gone stale.
      let researched = research;
      const watched = item.origin === "agent";
      const closeAfterResearch = timely.has(item.key) || item.origin === "recheck" || item.origin === "discovery" || !!researched.resolved ||
        (watched && at - item.createdAt > WATCH_MAX_AGE_MS);
      const settleItem = () => {
        if (options.dryRun) return;
        if (closeAfterResearch) {
          store.markResearched(item.id, at);
          store.setItemStatus(userId, item.key, "closed", at);
        } else store.markResearched(item.id, at, watched ? at + WATCH_RECHECK_MS : null);
      };
      const sourceExpiry = timely.get(item.key)?.expiresAt;
      const expiresAt = sourceExpiry === undefined ? researched.expiresAt : Math.min(sourceExpiry, researched.expiresAt ?? sourceExpiry);
      const defer = (reason: string) => {
        if (!practice && researched !== savedResearch) {
          // A successful rewrite can replace the pending raw research, but
          // retrying a model must never extend the original delivery window.
          const until = Math.min(expiresAt ?? Infinity, pending?.expiresAt ?? at + WORK_INTERVAL_MS);
          store.savePendingJudgment(userId, item.id, researched, settings, until);
        }
        return finish("skipped", { reason });
      };
      if (researched.worthTelling && !researched.editedForReader && deps.editSuggestion && unsolicited(item)) {
        // The extra writing pass uses the same daily budget. Preserve the
        // source research if a model is temporarily unavailable.
        if (!claimBackgroundCall()) return defer("daily_budget");
        const draft = await deps.editSuggestion(userId, { now: deps.now(), item, finding: researched, ownerModel }, claimBackgroundCall);
        if (!draft) return defer("judgment_incomplete");
        researched = { ...draft, editedForReader: true };
      }
      if (!researched.worthTelling || !researched.claim.trim()) {
        if (savedResearch) store.clearPendingJudgment(userId, item.id);
        if (item.origin === "discovery" && !options.dryRun) store.noteDiscoveryResult(userId, item.id,
          researched.claim || "These searches did not establish a useful opening. Explore a different connection.");
        settleItem();
        trace.researched.push({
          key: item.key,
          worthTelling: false,
          claim: researched.claim,
          scores: null,
          total: null,
          rejected: "nothing_solid",
        });
        continue;
      }

      const sourceUrls = [...new Set(researched.sourceUrls.filter((url) => normalizeUrl(url)))];
      if (!claimBackgroundCall()) return defer("daily_budget");
      const readerMessage = reviewedSuggestion(item, researched);
      const judgment = await deps.judge(userId, { now: deps.now(), item, finding: researched, readerMessage, ownerModel, told }, claimBackgroundCall);
      if (!judgment) return defer("judgment_incomplete");
      const scores = normalizeScores(judgment);
      // No link that was read means nothing is sourced, whatever was scored,
      // unless it was read in the owner's own mail or files.
      if (sourceUrls.length === 0 && !researched.ownData) scores.sourced = 0;
      const verdict = findingGate(
        {
          subjectKey: item.key,
          category: item.category,
          claim: researched.claim,
          sourceUrls,
          scores,
          expiresAt,
          protected: item.protected,
          ownData: researched.ownData === true,
          discovery: item.origin === "discovery",
          unsolicited: readerMessage !== null,
          unverified: researched.unverified,
        },
        ledger,
        deps.now().getTime(),
      );
      trace.researched.push({
        key: item.key,
        worthTelling: true,
        claim: researched.claim,
        scores,
        total: scoreTotal(scores),
        rejected: verdict.ok ? null : verdict.reason,
      });
      const record = {
        itemId: item.id,
        subjectKey: item.key,
        category: item.category,
        claim: researched.claim,
        evidence: researched.evidence,
        sourceUrls,
        whyItMatters: researched.whyItMatters,
        offer: researched.offer,
        scores,
        expiresAt,
        researchText: researched.raw,
        unverified: researched.unverified,
      };
      if (item.origin === "discovery" && !options.dryRun) {
        // A rejected claim alone can look like a promising lead tomorrow.
        // Remember why it fell short without carrying the judge's free text.
        const gaps = [
          scores.sourced === 0 && "evidence did not establish the claim or fit",
          scores.sourced === 1 && !researched.unverified && "only a secondary source, no uncertainty given",
          scores.actionable < 2 && "no concrete step available to this person",
          scores.specific < 2 && "unclear link to their activity",
          scores.timely === 0 && "wrong timing",
          scores.fresh === 0 && "already known",
        ].filter(Boolean);
        const outcome = verdict.ok ? researched.claim
          : [`Rejected (${verdict.reason})`, ...gaps, researched.claim].join(" · ");
        store.noteDiscoveryResult(userId, item.id, outcome);
      }
      if (!verdict.ok) {
        settleItem();
        store.recordFinding(userId, { ...record, status: "rejected", rejectReason: verdict.reason }, at);
        if (savedResearch) store.clearPendingJudgment(userId, item.id);
        continue;
      }

      if (readerMessage === null && !claimBackgroundCall()) return defer("daily_budget");
      const message = readerMessage ?? (await deps.compose(userId, item, { ...researched, sourceUrls }, claimBackgroundCall)).trim();
      if (!message) {
        settleItem();
        if (savedResearch) store.clearPendingJudgment(userId, item.id);
        store.recordFinding(userId, { ...record, status: "rejected", rejectReason: "no_wording" }, at);
        continue;
      }
      const candidate = { ...record, status: "candidate" as const, messageText: message };
      if (practice) {
        const finding = store.recordFinding(userId, candidate, at);
        settleItem();
        return finish("practice", { message, finding });
      }
      const finding = store.queueDelivery(userId, candidate, at, closeAfterResearch, settings.sources);
      if (savedResearch) store.clearPendingJudgment(userId, item.id);
      return await deliver(finding);
    }
    return finish("quiet", { reason: "nothing_worth_saying" });
  } finally {
    store.releaseLease(userId, owner);
  }
}
