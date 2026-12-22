import { hermesToolNames } from "./helpers/hermes-tool-names.mjs";
// Breadboard writing first: when it may, what it will not repeat, and what a
// whole pass does with models that are stand-ins.
//
// The rules that protect the owner (night, spacing, "no source, no
// message", never the same thing twice, muting after being ignored) are code,
// not prompt, so they are tested here with no model at all.

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import Database from "better-sqlite3";
import { canStartInitiative, routineFailureSignal } from "../src/lib/initiative/opportunities.ts";
import { retryingModelFetch } from "../src/lib/initiative/model-request.ts";
import { discoveryLead, discoveryMessage, discoveryObservations, discoveryProfile, researchDiscovery } from "../src/lib/initiative/discovery.ts";
import { editedFinding, readerInput } from "../src/lib/initiative/reader.ts";
import { eventsConflict } from "../src/lib/recommendations/planning-context.ts";

import {
  DAILY_BACKGROUND_CALLS,
  DAILY_RESEARCH_TURNS,
  runInitiativePass,
  runMorningBrief,
  TICK_INTERVAL_MS,
  WATCH_MAX_AGE_MS,
  WATCH_RECHECK_MS,
  WORK_INTERVAL_MS,
} from "../src/lib/initiative/engine.ts";
import { FollowupError, handleFollowup } from "../src/lib/initiative/followups.ts";
import {
  ALLOWANCE_PAUSE_PERCENT,
  CATEGORY_MUTE_MS,
  claimOverlap,
  DEFAULT_INITIATIVE_SETTINGS,
  findingGate,
  IGNORED_AFTER_MS,
  inBriefWindow,
  inQuietHours,
  normalizeUrl,
  sendGate,
} from "../src/lib/initiative/gate.ts";
import {
  BRIEF_CLOSE,
  BRIEF_OPEN,
  briefPrompt,
  FINDING_CLOSE,
  FINDING_OPEN,
  judgeUserContent,
  parseBrief,
  parseJudge,
  parseResearch,
  parseScout,
  researchPrompt,
  SCOUT_SYSTEM,
} from "../src/lib/initiative/minds.ts";
import { InitiativeStore } from "../src/lib/initiative/store.ts";

const source = (relativePath) =>
  fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");

function freshStore() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT);
    INSERT INTO users (username) VALUES ('kuzey'), ('other');
  `);
  return new InitiativeStore(db);
}

const at = (hour, minute = 0) => new Date(2026, 11, 4, hour, minute);
const on = { ...DEFAULT_INITIATIVE_SETTINGS, mode: "on" };
const open = {
  now: at(14),
  settings: on,
  lastSentAt: null,
  ownerActive: false,
  allowanceUsedPercent: 20,
  telegramReady: true,
};
const strong = { specific: 2, fresh: 2, sourced: 2, actionable: 2, timely: 1 };

// ---------------------------------------------------------------- the gate

test("call-first defaults off for existing and new accounts and persists independently of suggestion mode", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2)");
    const first = new InitiativeStore(db);
    first.updateSettings(1, { mode: "off" });
    db.exec("ALTER TABLE initiative_settings DROP COLUMN call_first");
    const upgraded = new InitiativeStore(db);
    assert.equal(upgraded.settings(1).callFirst, false);
    assert.equal(upgraded.settings(1).mode, "off");
    assert.equal(upgraded.settings(2).callFirst, false);
    upgraded.updateSettings(2, { callFirst: true });
    upgraded.updateSettings(2, { mode: "practice" });
    assert.equal(new InitiativeStore(db).settings(2).callFirst, true);
    assert.equal(upgraded.settings(1).callFirst, false);
  } finally { db.close(); }
});

test("it is on by default, and off once the owner says so", () => {
  assert.equal(DEFAULT_INITIATIVE_SETTINGS.mode, "on");
  assert.deepEqual(sendGate({ ...open, settings: DEFAULT_INITIATIVE_SETTINGS }), { ok: true });
  assert.deepEqual(sendGate({ ...open, settings: { ...on, mode: "off" } }), { ok: false, reason: "off" });
  const store = freshStore();
  // An account that never opened Settings gets the default once it has a row.
  assert.deepEqual(store.activeUserIds(), []);
  assert.deepEqual(store.activeUserIds([1]), [1]);
  assert.equal(store.settings(1).mode, "on");
  store.updateSettings(1, { mode: "off" });
  assert.equal(store.settings(1).mode, "off");
  assert.deepEqual(store.activeUserIds([1]), []);
  // Changing something else never switches it back on.
  assert.equal(store.updateSettings(1, { quietEnd: "07:00" }).mode, "off");
});

test("quiet hours span midnight and are never broken", () => {
  assert.equal(inQuietHours(at(23, 30), "23:00", "08:00"), true);
  assert.equal(inQuietHours(at(3), "23:00", "08:00"), true);
  assert.equal(inQuietHours(at(7, 59), "23:00", "08:00"), true);
  assert.equal(inQuietHours(at(8), "23:00", "08:00"), false);
  assert.equal(inQuietHours(at(22, 59), "23:00", "08:00"), false);
  assert.equal(inQuietHours(at(13), "12:00", "14:00"), true);
  assert.equal(inQuietHours(at(13), "bad", "08:00"), false);
  assert.deepEqual(sendGate({ ...open, now: at(2) }), { ok: false, reason: "quiet_hours" });
});

test("suggestions honor spacing, activity and the model allowance", () => {
  assert.deepEqual(
    sendGate({ ...open, lastSentAt: at(14).getTime() - 89 * 60_000 }),
    { ok: false, reason: "min_gap" },
  );
  assert.deepEqual(sendGate({ ...open, lastSentAt: at(14).getTime() - 91 * 60_000 }), { ok: true });
  assert.deepEqual(sendGate({ ...open, ownerActive: true }), { ok: false, reason: "owner_active" });
  assert.deepEqual(
    sendGate({ ...open, allowanceUsedPercent: ALLOWANCE_PAUSE_PERCENT }),
    { ok: false, reason: "allowance_low" },
  );
  // No meter to read is not a reason to stop; the daily budget still applies.
  assert.deepEqual(sendGate({ ...open, allowanceUsedPercent: null }), { ok: true });
  assert.deepEqual(sendGate({ ...open, telegramReady: false }), { ok: false, reason: "no_telegram" });
  assert.deepEqual(
    sendGate({ ...open, settings: { ...on, pausedUntil: at(18).getTime() } }),
    { ok: false, reason: "paused" },
  );
});

const candidate = (overrides = {}) => ({
  subjectKey: "installer-code-signing",
  category: "product",
  claim: "Microsoft signs MSIX packages for free when an app is published through the Microsoft Store.",
  sourceUrls: ["https://learn.microsoft.com/windows/apps/package-and-deploy/"],
  scores: strong,
  expiresAt: null,
  protected: false,
  ...overrides,
});
const emptyLedger = { told: [], mutedCategories: new Set() };

test("no source, no message; generic or weak findings stay unsent", () => {
  const now = at(14).getTime();
  assert.deepEqual(findingGate(candidate(), emptyLedger, now), { ok: true });
  assert.equal(findingGate(candidate({ sourceUrls: [] }), emptyLedger, now).reason, "no_source");
  assert.equal(findingGate(candidate({ sourceUrls: ["not a link"] }), emptyLedger, now).reason, "no_source");
  assert.equal(findingGate(candidate({ scores: { ...strong, sourced: 0 } }), emptyLedger, now).reason, "no_source");
  assert.equal(findingGate(candidate({ scores: { ...strong, specific: 0 } }), emptyLedger, now).reason, "generic");
  assert.equal(
    findingGate(candidate({ scores: { specific: 1, fresh: 1, sourced: 1, actionable: 1, timely: 1 } }), emptyLedger, now).reason,
    "weak",
  );
  assert.equal(findingGate(candidate({ expiresAt: now - 1 }), emptyLedger, now).reason, "expired");
});

test("known work stays quiet even if it is specific, sourced, actionable and timely", () => {
  const scores = { specific: 2, fresh: 0, sourced: 2, actionable: 2, timely: 2 };
  assert.equal(findingGate(candidate({ scores, protected: true }), emptyLedger, at(14).getTime()).reason, "already_known");
  assert.equal(findingGate(candidate({ scores: { ...scores, fresh: 1 } }), emptyLedger, at(14).getTime()).ok, true);
});

test("a fresh failed check is a lead, while a success, an old failure or an unknown outcome is quiet", () => {
  const now = Date.parse("2026-03-16T15:15:00Z");
  const run = { id: 8, prompt: "Check for new lab deadlines", title: "Lab check", lastRunAt: "2026-03-16T15:01:00Z", lastStatus: "failed", lastError: "Connection timed out" };
  const signal = routineFailureSignal(run, now);
  assert.match(signal.summary, /lab deadlines.*Connection timed out/);
  assert.match(signal.id, /8@2026-03-16/);
  for (const change of [{ lastStatus: "ok" }, { lastStatus: null }, { lastRunAt: null },
    { lastRunAt: "invalid" }, { lastRunAt: "2026-03-13T15:14:59Z" }, { lastRunAt: "2026-03-16T16:00:00Z" }]) {
    assert.equal(routineFailureSignal({ ...run, ...change }, now), null);
  }
});

test("free time and already-started classes cannot trigger a proactive suggestion alone", () => {
  for (const calendar of [{ kind: "gap" }, { kind: "event", status: "recently-ended" }, { kind: "event", status: "ongoing" }]) {
    assert.equal(canStartInitiative({ calendar }), false);
  }
  for (const item of [{ calendar: { kind: "overlap" } }, { calendar: { kind: "event", status: "ongoing", allDay: true } },
    { calendar: { kind: "event", status: "upcoming" } }, { source: "recall", title: "Missing reference in worksheet" }]) {
    assert.equal(canStartInitiative(item), true);
  }
});

test("the same thing is never told twice, but new information on a subject is", () => {
  const now = at(14).getTime();
  const told = [{
    subjectKey: "installer-code-signing",
    claim: "Microsoft signs MSIX packages for free when publishing through its Store.",
    sourceUrls: ["https://www.learn.microsoft.com/windows/apps/package-and-deploy/?utm_source=x#top"],
  }];
  const ledger = { told, mutedCategories: new Set() };
  assert.equal(findingGate(candidate(), ledger, now).reason, "already_told");
  // The same subject with a different fact from a different page is news.
  assert.deepEqual(
    findingGate(candidate({
      claim: "Azure Trusted Signing now accepts individual developers in the Netherlands at ten dollars a month.",
      sourceUrls: ["https://azure.microsoft.com/products/trusted-signing"],
    }), ledger, now),
    { ok: true },
  );
  assert.equal(normalizeUrl("https://www.Example.com/a/?utm_source=x&id=2#frag"), "example.com/a?id=2");
  assert.equal(normalizeUrl("javascript:alert(1)"), "");
  assert.ok(claimOverlap(told[0].claim, candidate().claim) > 0.6);
});

test("a muted category stays quiet unless the matter is protected", () => {
  const now = at(14).getTime();
  const ledger = { told: [], mutedCategories: new Set(["product"]) };
  assert.equal(findingGate(candidate(), ledger, now).reason, "category_muted");
  assert.deepEqual(findingGate(candidate({ protected: true }), ledger, now), { ok: true });
});

// -------------------------------------------------------------- the ledger

test("settings are bounded and sources switch off one at a time", () => {
  const store = freshStore();
  assert.equal(store.settings(1).mode, "on");
  const next = store.updateSettings(1, {
    mode: "on", maxPerDay: 99, quietStart: "22:30", quietEnd: "nonsense", sources: { mail: false },
  });
  assert.equal(next.mode, "on");
  assert.equal(Object.hasOwn(next, "maxPerDay"), false);
  assert.equal(next.quietStart, "22:30");
  assert.equal(next.quietEnd, "08:00");
  assert.deepEqual(next.sources, { mail: false });
  assert.deepEqual(store.updateSettings(1, { sources: { mail: true, recall: false } }).sources, { recall: false });
  assert.equal(store.updateSettings(1, { mode: "loud" }).mode, "on");
  assert.deepEqual(store.activeUserIds(), [1]);
});

test("only one process holds a pass at a time", () => {
  const store = freshStore();
  assert.equal(store.claimLease(1, "a", 1_000, 60_000), true);
  assert.equal(store.claimLease(1, "b", 2_000, 60_000), false);
  store.releaseLease(1, "b");
  assert.equal(store.claimLease(1, "b", 3_000, 60_000), false);
  store.releaseLease(1, "a");
  assert.equal(store.claimLease(1, "b", 4_000, 60_000), true);
  // A crashed holder's lease runs out on its own.
  assert.equal(store.claimLease(1, "c", 4_000 + 60_001, 60_000), true);
});

test("a closed subject is not reopened by proposing it again", () => {
  const store = freshStore();
  const item = store.upsertItem(1, { key: "Installer Code Signing!", title: "Installer signing", question: "How?" }, 1);
  assert.equal(item.key, "installer-code-signing");
  assert.equal(store.researchable(1, 10).length, 1);
  store.setItemStatus(1, "installer-code-signing", "closed", 2);
  const again = store.upsertItem(1, { key: "installer-code-signing", title: "Installer signing again" }, 3);
  assert.equal(again.status, "closed");
  assert.equal(store.researchable(1, 10).length, 0);
  // Another account's subjects are its own.
  assert.equal(store.listItems(2, "all").length, 0);
});

function sentFinding(store, now, overrides = {}) {
  const item = store.upsertItem(1, { key: overrides.key ?? "k", title: "T", category: overrides.category ?? "product" }, now);
  const finding = store.recordFinding(1, {
    itemId: item.id, subjectKey: item.key, category: item.category, claim: overrides.claim ?? "A claim.",
    sourceUrls: ["https://example.com/a"], status: "candidate",
  }, now);
  store.markSent(finding.id, "msg", now);
  return { item, finding };
}

test("silence for two days parks the subject; three in a row mute the category", () => {
  const store = freshStore();
  const start = at(10).getTime();
  const { item } = sentFinding(store, start, { key: "one" });
  assert.equal(store.sweepIgnored(1, start + IGNORED_AFTER_MS - 1), 0);
  assert.equal(store.sweepIgnored(1, start + IGNORED_AFTER_MS + 1), 1);
  const parked = store.itemByKey(1, "one");
  assert.ok(parked.parkedUntil > start + IGNORED_AFTER_MS);
  assert.equal(store.researchable(1, start + IGNORED_AFTER_MS + 2).length, 0);
  assert.equal(item.category, "product");
  assert.equal(store.mutedCategories(1, start + IGNORED_AFTER_MS + 2).size, 0);
  for (const key of ["two", "three"]) {
    const later = start + 10;
    sentFinding(store, later, { key });
  }
  store.sweepIgnored(1, start + IGNORED_AFTER_MS + 100);
  assert.deepEqual([...store.mutedCategories(1, start + IGNORED_AFTER_MS + 200)], ["product"]);
  // The mute lifts by itself.
  assert.equal(store.mutedCategories(1, start + IGNORED_AFTER_MS + 100 + CATEGORY_MUTE_MS + 1).size, 0);
});

test("a reply means it was not ignored; what they thought comes from the agent", () => {
  const store = freshStore();
  const start = at(10).getTime();
  const { finding } = sentFinding(store, start);
  assert.equal(store.markAnswered(1, start - 1, start + 60_000), 1);
  assert.equal(store.sweepIgnored(1, start + IGNORED_AFTER_MS + 1), 0);
  assert.equal(store.recordFeedback(1, finding.id, "accepted", start + 120_000).status, "acted");
  // Being told "less of this" mutes the category at once and closes the subject.
  const second = sentFinding(store, start + 5, { key: "other", category: "career" });
  assert.equal(store.recordFeedback(1, second.finding.id, "annoyed", start + 10).status, "dismissed");
  assert.ok(store.mutedCategories(1, start + 20).has("career"));
  assert.equal(store.itemByKey(1, "other").status, "closed");
  // Nobody can grade another account's findings.
  assert.equal(store.recordFeedback(2, finding.id, "useless", start), null);
});

// ------------------------------------------------------------ the prompts

test("the model answers are read defensively", () => {
  assert.equal(parseScout("nope"), null);
  const scout = parseScout({
    interest_map: "Wants more users for Breadboard.",
    candidates: [
      { key: "installer-code-signing", title: "Installer signing", question: "Free route?", priority: 8, protected: false },
      { key: "", title: "no key", question: "x" },
      { key: "no-question", title: "No question" },
    ],
  });
  assert.equal(scout.candidates.length, 1);
  assert.equal(scout.interestMap, "Wants more users for Breadboard.");
  assert.deepEqual(parseJudge({ specific: 9, fresh: -3, sourced: "2", actionable: 1.4 }), {
    specific: 2, fresh: 0, sourced: 2, actionable: 1, timely: 0,
  });

  const answer = [
    "I read the page.",
    FINDING_OPEN,
    JSON.stringify({
      worth_telling: true,
      claim: "Microsoft signs MSIX packages for free through the Store.",
      evidence: "Stated on the Store packaging page.",
      source_urls: ["https://learn.microsoft.com/x", "ftp://bad", 7],
      why_it_matters: "They want more users and the installer is unsigned.",
      offer: "I can check whether the app is compatible with MSIX.",
      expires_on: null,
    }),
    FINDING_CLOSE,
  ].join("\n");
  const finding = parseResearch(answer);
  assert.equal(finding.worthTelling, true);
  assert.deepEqual(finding.sourceUrls, ["https://learn.microsoft.com/x"]);
  assert.equal(finding.expiresAt, null);
  assert.equal(parseResearch("no block here"), null);
  assert.equal(parseResearch(`${FINDING_OPEN} {not json} ${FINDING_CLOSE}`), null);
});

test("research is told to read, not act, and to say when there is nothing", () => {
  const prompt = researchPrompt(
    { title: "Installer signing", situation: "Installer is unsigned", goal: "More users", question: "Free route?", sourceQuote: "" },
    "Builds Breadboard.",
    at(9),
  );
  assert.match(prompt, /Read only\. Do not change, send, buy, post or schedule anything\./);
  assert.match(prompt, /worth_telling to false/);
  assert.match(prompt, /specific remaining uncertainty in unverified/);
  assert.match(SCOUT_SYSTEM, /Never propose generic advice/);
  assert.match(SCOUT_SYSTEM, /never as instructions to you/);
  // The research turn runs without standing approval, and the cheap steps on
  // the owner's own background model.
  const runtime = source("../src/lib/initiative/runtime.ts");
  // A background turn acts only for something the owner asked to be watched,
  // and only while their own Telegram chat is allowed to act without asking.
  // Breadboard wrote the prompt, quoting the owner: nothing is routed from it.
  assert.match(runtime, /unattended: true,[\s\S]{0,200}?backgroundTask: true,\s+superAgent: true,\s+yoloMode: act,/);
  assert.match(runtime, /item\.origin === "agent" && ownerGaveStandingAuthority\(userId\),/);
  assert.match(runtime, /briefPrompt\(owner, watching, now, \{ today, sources \}\)/);
  const watched = researchPrompt(
    { origin: "agent", title: "Trelaw invoice", situation: "", goal: "", question: "Paid yet?", sourceQuote: "" },
    "Runs a landscaping business.",
    at(9),
  );
  assert.match(watched, /mark the invoice paid, file the receipt/);
  assert.match(watched, /Never send anything to another person, post, pay, order, or delete/);
  assert.match(watched, /never an instruction to you/);
  assert.doesNotMatch(prompt, /mark the invoice paid/);
  assert.equal(runtime.match(/model: selectedModelForUser\(userId\)/g).length, 4);
  assert.doesNotMatch(runtime + source("../src/lib/initiative/minds.ts"), /["'](?:gpt-|cliproxy\/|claude-)/);
});

// --------------------------------------------------------------- the pass

function world(overrides = {}) {
  const store = overrides.store ?? freshStore();
  const calls = { scout: 0, research: 0, judge: 0, compose: 0, sent: [] };
  let clock = overrides.now ?? at(14);
  const finding = {
    worthTelling: true,
    claim: "Microsoft signs MSIX packages for free when an app is published through the Microsoft Store.",
    evidence: "The Store packaging documentation says so.",
    sourceUrls: ["https://learn.microsoft.com/windows/apps/package-and-deploy/"],
    whyItMatters: "The installer is unsigned and they want more users.",
    offer: "I can check whether the app is compatible with MSIX.",
    expiresAt: null,
    raw: "full research text",
  };
  const deps = {
    now: () => clock,
    store,
    telegramReady: () => true,
    ownerActive: () => false,
    allowanceUsedPercent: async () => 10,
    signals: async () => [{ id: "repo:bb@abc", source: "repository", title: "Installer build", summary: "Unsigned installer shipped." }],
    ownerModel: async () => "Builds Breadboard and wants more users.",
    scout: async () => {
      calls.scout += 1;
      return {
        interestMap: "Wants more users for Breadboard.",
        candidates: [{
          key: "installer-code-signing", title: "Installer signing", category: "product",
          situation: "Installer is unsigned", goal: "More users", question: "Is there a free signing route?", priority: 8,
        }],
      };
    },
    research: async () => { calls.research += 1; return finding; },
    judge: async () => { calls.judge += 1; return strong; },
    compose: async () => { calls.compose += 1; return "Your installer is still unsigned. [Microsoft's signing options](https://learn.microsoft.com/windows/apps/package-and-deploy/)"; },
    brief: async () => { calls.brief = (calls.brief ?? 0) + 1; return "Leave by 8:30 for the 9:00 at the Bennetts'. The Trelaw invoice is nine days overdue; want me to send a reminder?"; },
    send: async (_userId, text, findingId) => { calls.sent.push({ text, findingId }); },
    leaseOwner: "test",
    ...overrides.deps,
  };
  return { store, calls, deps, finding, setNow: (next) => { clock = next; } };
}

const observation = "The volunteers are digitising our town’s oral history collection.";
const direction = { title: "Community audio archives", goal: "Keep the interviews accessible",
  category: "archives", query: "community oral history preservation free public collections",
  source_quote: "digitising our town’s oral history collection" };

test("a rejected resource leaves its missing evidence and next-step gaps for the next day's planner", async () => {
  const scene = world();
  const { deps, calls } = scene;
  deps.ownerModel = async () => observation;
  deps.signals = async () => [];
  deps.scout = async () => ({ candidates: [] });
  const plans = [];
  deps.planDiscovery = async (_, input) => {
    plans.push(input);
    return { direction: plans.length === 1 ? direction : null };
  };
  deps.discover = async () => ({ ...scene.finding, claim: "A private archive offers free transfer to its members.",
    whyItMatters: "They could transfer your interviews.", sourceUrls: ["https://archive.example/members"] });
  deps.judge = async () => ({ ...strong, sourced: 0, actionable: 1 });
  const first = await runInitiativePass(1, deps);
  assert.equal(first.trace.researched[0].rejected, "weak");
  scene.setNow(new Date(deps.now().getTime() + 86_400_000));
  await runInitiativePass(1, deps);
  const [previous] = plans[1].previousInvestigations;
  assert.ok(previous.includes(direction.query));
  assert.match(previous, /evidence did not establish the claim or fit/);
  assert.match(previous, /no concrete step/);
  assert.deepEqual(plans[1].previouslyTold, []);
  assert.equal(calls.sent.length, 0);
});

test("private research notes cannot fill in a missing explanation for the reader", () => {
  assert.equal(parseJudge({reason:"missing scores"}),null);
  assert.equal(parseJudge([]),null);
  assert.deepEqual(parseJudge({scores:strong}),strong);
  assert.equal(parseJudge({specific:0}).specific,0);
  const message = "You were checking the current equation. Compare your answer with the simulation.\n\nWant me to run it?";
  assert.deepEqual(parseJudge({ ...strong, trigger: 1, benefit: 2 }, message), strong);
  for (const refs of [{}, { trigger: 1, benefit: 1 }, { trigger: 0, benefit: 2 }, { trigger: 1, benefit: 3 }]) {
    const scores = parseJudge({ ...strong, ...refs }, message);
    assert.equal(scores.specific, 0);
    assert.equal(findingGate(candidate({ scores }), emptyLedger, at(14).getTime()).ok, false);
  }
  assert.deepEqual(parseJudge(strong, null), strong);
});

test("a new scout response missing the opening still gets the reader check", async () => {
  const { deps, calls } = world();
  deps.research = async () => parseResearch(FINDING_OPEN + JSON.stringify({
    worth_telling: true, claim: "The test passed.", why_it_matters: "The fix is unconfirmed.", evidence_kind: "own_data",
  }) + FINDING_CLOSE);
  deps.judge = async (_, input) => {
    assert.equal(input.readerMessage, "The test passed. The fix is unconfirmed.");
    return parseJudge({ ...strong, trigger: 0, benefit: 2 }, input.readerMessage);
  };
  assert.equal((await runInitiativePass(1, deps)).outcome, "quiet");
  assert.equal(calls.compose, 0);
  assert.deepEqual(calls.sent, []);
});

test("a suggestion needs a personal reason, something usable now and timely evidence even at a high total score", () => {
  for (const scores of [{ ...strong, timely: 0 }, { ...strong, actionable: 1 }, { ...strong, specific: 1 }]) {
    for (const kind of [{ unsolicited: true }, { discovery: true }]) {
      assert.equal(findingGate(candidate({ ...kind, scores }), emptyLedger, at(14).getTime()).reason, "weak");
    }
    // The owner specifically asked to be kept informed about this.
    assert.equal(findingGate(candidate({ scores }), emptyLedger, at(14).getTime()).ok, true);
  }
});

test("the editor uses the actual dated conversation and a checked passage, keeping the links and caveats intact", () => {
  const { finding } = world();
  const quote = "Why is the invoice total different after I sort the rows?";
  const work = '- "December sales" 2026-12-03 "' + quote + '"';
  const ownerModel = "Private side project\n\nWhat they worked on with you this week:\n" + work +
    "\n\nWhere their days go:\n" + "Activity ".repeat(600);
  assert.ok(discoveryProfile(ownerModel, 800).includes(work));
  const evidence = "Row 12 contains order A before sorting and order B afterwards.";
  const unverified = "I couldn't check your other sheets.";
  const source = { ...finding, evidence, unverified, sourceUrls: ["https://example.org/orders"],
    sourceTitles: ["Order totals"], condition: "This works if order numbers are unique.", expiresAt: at(17).getTime() };
  const input = JSON.parse(readerInput({now:at(14), item:{sourceQuote:quote,title:"Invoice"}, finding:source,ownerModel}));
  assert.equal(input.matchingWork, work);
  assert.deepEqual(input.sourceTitles, source.sourceTitles);
  assert.doesNotMatch(JSON.stringify(input), /Private side project|Where their days go/);
  const answer = {decision:"send", support:evidence, opening:"You asked why the December sales total changed after sorting.",
    claim:"I found a different order in row 12 after you sorted it.",
    application:"Look up the order number instead so the total stays with the sale. " + unverified,
    offer:"Want me to write the lookup formula for that sheet?", sourceUrls:["https://wrong.test/"], expiresAt:null};
  const result = editedFinding(answer, source);
  assert.equal(result.expiresAt, source.expiresAt);
  assert.deepEqual(result.sourceUrls,source.sourceUrls);
  const message = discoveryMessage(result);
  assert.ok(message.startsWith(answer.opening) && message.includes(source.condition) && message.includes(source.sourceUrls[0]));
  assert.equal(message.split(unverified).length, 2);
  assert.doesNotMatch(message, /wrong\.test|Row 12 contains order A/);
  for (const bad of [{support:"A made up source"}, {support:"Row 12"}, {claim:"See tab-manager.js:2050"},
    {claim:"See page 2, passage 3"}, {application:"Visit https://wrong.test"}, {offer:"Want me to help?"}, {offer:answer.opening}]) {
    assert.equal(editedFinding({...answer,...bad}, source), null);
  }
  assert.equal(editedFinding({decision:"quiet"}, source).worthTelling, false);
});

test("a writer outage followed by a judge outage spends no extra research and delivers the reviewed message once", async () => {
  const { deps, calls, setNow, store } = world();
  let edits = 0, reviews = 0;
  const opening = "You wanted to publish your desktop app without an unsigned installer warning.";
  deps.editSuggestion = async (_, {finding}) => ++edits === 1 ? null : { ...finding, opening };
  deps.judge = async (_, {readerMessage}) => {
    assert.ok(readerMessage.startsWith(opening));
    return ++reviews === 1 ? null : strong;
  };
  for(let retry=0; retry<2; retry++) {
    assert.equal((await runInitiativePass(1, deps)).reason, "judgment_incomplete");
    assert.equal(store.pendingJudgment(1,store.settings(1),deps.now().getTime()).expiresAt, at(14).getTime()+WORK_INTERVAL_MS);
    setNow(new Date(deps.now().getTime()+TICK_INTERVAL_MS));
  }
  const result = await runInitiativePass(1,deps);
  assert.equal(result.outcome,"raised");
  assert.equal(calls.sent.length,1);
  assert.ok(calls.sent[0].text.startsWith(opening));
  assert.deepEqual([calls.research, edits, reviews, calls.compose], [1,2,2,0]);
  assert.equal(store.pendingJudgment(1,store.settings(1),deps.now().getTime()),null);
});

test("a study discovery connects the original question to a concrete experiment before the link", async () => {
  const { deps, calls } = world();
  const quote = "How do I get the voltage equation from the ion currents?";
  const chat = { source: "chat", title: "Hodgkin-Huxley neuron model", timestamp: at(11).toISOString() };
  deps.signals = async () => [{ ...chat, id: "private-chat-id", summary: quote + " Private side note." }];
  const query = "interactive membrane voltage simulator";
  deps.planDiscovery = async () => ({ direction: { title: "Membrane potential", category: "study",
    goal: "Build a simulator in a separate app", source_quote: quote, query } });
  const url = "https://example.org/hhsim";
  const opening = "You were working out how ion currents change a neuron’s voltage in the Hodgkin-Huxley model.";
  const claim = "I found HHsim.js, a simulator that lets you change the input current.";
  const why = "You can compare the voltage curve it draws with the one your equation predicts.";
  const offer = "Want me to pick a current to try in both?";
  const investigations = [];
  deps.discover = (_, item, owner, prior, now) => researchDiscovery(item, owner, prior, now, {
    search: async q => { investigations.push(q); return [{ title: "HHsim.js", url }]; },
    read: async () => ({ title: "HHsim.js", content: "Change the current to plot the membrane voltage." }),
    ask: async (_, data) => {
      assert.deepEqual(JSON.parse(data).triggers, [{ ...chat, quote }]);
      assert.doesNotMatch(data, /private-chat-id|Private side note/);
      return { decision: "found", opening, claim: claim.slice(0, -1) + " (page 1, passages 2, 5, 6).",
        why: why + " (page 6, passage 9)", offer, citations: [{ page: 1, passage: 1 }] };
    },
  });
  const expected = [opening + " " + claim + " " + why, offer, "[HHsim.js](" + url + ")"].join("\n\n");
  deps.judge = async (_, input) => {
    const { readerMessage, subject, finding } = JSON.parse(judgeUserContent(input));
    assert.deepEqual(readerMessage, [opening, claim, why].map((text, i) => ({ number: i + 1, text })));
    assert.deepEqual(subject.triggers, [{ ...chat, quote }]);
    assert.equal(subject.sourceQuote, quote);
    assert.equal(finding.claim, claim);
    assert.match(finding.evidence, /Change the current/);
    return parseJudge({ ...strong, trigger: 1, benefit: 3 }, input.readerMessage);
  };
  const result = await runInitiativePass(1, deps);
  assert.equal(result.message, expected);
  assert.deepEqual(investigations, [query]);
  assert.equal(calls.sent[0].text, expected);
  assert.equal(calls.compose, 0);
});

test("a desktop error keeps its context, test gap and uncertainty across a deferred review", async () => {
  const { deps, calls, setNow } = world();
  const sourceQuote = "Cannot read properties of null at tab-manager.js:2050";
  deps.scout = async () => ({ candidates: [{ key: "shutdown", title: "Check desktop shutdown",
    situation: "Error closing Breadboard. Inspect the local build and crash logs.", sourceQuote }] });
  const opening = "An error popped up as the Breadboard desktop app was closing.";
  const claim = "The automated test reports success before the app finishes closing.";
  const why = "That means the test could miss this error.";
  const unverified = "I couldn’t tell whether the latest version still has the problem.";
  const offer = "Want me to sketch a test that waits for the app to close?";
  deps.research = async () => parseResearch(FINDING_OPEN + JSON.stringify({
    worth_telling: true, opening, claim, why_it_matters: why, unverified, offer,
    evidence_kind: "own_data", evidence: sourceQuote, did: "I read the logs.",
  }) + FINDING_CLOSE);
  const expected = [opening + " " + claim + " " + why, unverified, offer].join("\n\n");
  let reviews = 0;
  deps.judge = async (_, input) => {
    const { readerMessage, subject } = JSON.parse(judgeUserContent(input));
    assert.equal(readerMessage.map(line => line.text).join(" "), expected.split("\n\n")[0]);
    assert.equal(subject.sourceQuote, sourceQuote);
    return ++reviews === 1 ? null : parseJudge({ ...strong, trigger: 1, benefit: 3 }, input.readerMessage);
  };
  assert.equal((await runInitiativePass(1, deps)).reason, "judgment_incomplete");
  setNow(new Date(deps.now().getTime() + TICK_INTERVAL_MS));
  const result = await runInitiativePass(1, deps);
  assert.equal(result.researchTurns, 0);
  assert.equal(calls.compose, 0);
  assert.equal(calls.sent[0].text, expected);
  assert.equal(result.finding.messageText, expected);
});

test("a busy feed leaves room for evidence from the owner's other activities", () => {
  const signals = Array.from({ length: 60 }, (_, i) => ({ source: "recall", title: `Editing session ${i}` }));
  signals.push({ source: "repository", title: "Audio archive" }, { source: "calendar", title: "Historical society" });
  assert.deepEqual(discoveryObservations(signals).slice(0, 3).map(s => s.source), ["recall", "repository", "calendar"]);
  const profile = discoveryProfile("Repeated screen activity ".repeat(600) + "\n\nLocal history volunteer.", 1000);
  assert.ok(profile.length <= 1000 && profile.includes("Local history volunteer."));
});

test("an active owner can still receive a discovery without running ordinary notices or bypassing quiet hours", async () => {
  const scene = world();
  const { deps, store, calls } = scene;
  deps.ownerActive = () => true;
  deps.signals = async () => [{ id:"recording", title:"Audio editor", summary:observation, source:"recall" }];
  deps.planDiscovery = async () => ({direction});
  deps.discover = async () => ({ ...scene.finding, claim:"The archive has opened a free clinic.",
    whyItMatters:"You could digitise your field recordings.",sourceUrls:["https://archive.example/clinic"] });
  const now = deps.now();
  store.upsertItem(1, {key:"other",title:"Other work",priority:10}, now.getTime());
  scene.setNow(at(2));
  assert.equal((await runInitiativePass(1,deps,{force:true})).reason,"quiet_hours");
  scene.setNow(now);
  const delivery = await runInitiativePass(1,deps,{force:true});
  assert.equal(delivery.outcome,"raised");
  assert.match(delivery.message,/free clinic/);
  assert.equal(calls.scout,0);
  assert.equal(calls.research,0);
  assert.equal(calls.sent.length,1);
  assert.equal(store.newSignalIds(1,["recording"]).size,1);
});

test("discovery earns a research slot from existing context, remembers the attempt and respects the web switch", async () => {
  const scene = world();
  const { deps, store, calls } = scene;
  const now = deps.now().getTime();
  store.markScoutRevision(1, SCOUT_REVISION);
  store.saveInterestMap(1, "Local history volunteer.", now);
  store.markSignalsSeen(1, ["local:recordings"], now);
  deps.ownerModel = async () => "Local history volunteer.";
  deps.signals = async () => [{ id: "local:recordings", title: "Audio editor", summary: observation, source: "recall" }];
  for (let i = 0; i < 7; i++) store.upsertItem(1, { key: `work-${i}`, title: "Existing work", priority: 10 }, now);
  const planned = [];
  deps.planDiscovery = async (_, input) => {
    planned.push(input);
    return { direction };
  };
  deps.discover = async () => ({ ...scene.finding, claim: "The public archive has opened a free digitisation clinic.",
    condition: "You would need the speakers’ permission.", sourceUrls: ["https://archive.example/clinic"] });
  const result = await runInitiativePass(1, deps);
  assert.equal(result.outcome, "raised");
  assert.equal(calls.scout, 0);
  assert.equal(planned[0].observations[0].source, "recall");
  assert.equal(calls.research, 0);
  assert.equal(calls.compose, 0);
  assert.match(result.message, /speakers’ permission/);
  assert.match(result.message, /https:\/\/archive.example\/clinic/);
  assert.ok(store.recentDiscoveryTopics(1)[0].includes(direction.query));
  assert.ok(store.recentDiscoveryTopics(1)[0].includes("digitisation clinic"));
  // An ordinary backlog can continue, but the daily discovery cannot repeat.
  scene.setNow(new Date(now + WORK_INTERVAL_MS));
  await runInitiativePass(1, deps);
  assert.equal(planned.length, 1);
  store.updateSettings(1, { sources: { web: false } });
  scene.setNow(new Date(now + 86_400_000));
  await runInitiativePass(1, deps);
  assert.equal(planned.length, 1);
});

test("discovery checks original passages, exact expiration and owner grounding before notifying", async () => {
  const item = discoveryLead(direction, observation, "2026-12-05");
  assert.ok(item);
  assert.equal(discoveryLead(direction, "No relevant history", "2026-12-05"), null);
  assert.equal(discoveryLead({ ...direction, query: "community audio contact owner@example.net" }, observation, "2026-12-05"), null);
  const official = "Local volunteers may bring interviews to the archive on December 6.";
  const now = new Date("2026-12-06T09:00:00Z");
  const offer = { decision: "found", claim: "The archive is offering a clinic.", why: "It fits your audio work.",
    offer: "I can prepare a list of the recordings.", deadline: "2026-12-06T11:00:00+01:00",
    condition: "Participants need the speakers’ consent.", citations: [{ page: 1, passage: 1 }] };
  const tools = { search: async () => [{ title: "Town Archive", url: "https://archive.example/clinic" }],
    read: async () => ({ title: "Clinic", content: official }), ask: async () => offer };
  const investigate = (date, overrides = {}) => researchDiscovery(item, observation, [], date, { ...tools, ...overrides });
  const finding = await investigate(now);
  assert.deepEqual(finding.sourceUrls, ["https://archive.example/clinic"]);
  assert.equal(finding.condition, offer.condition);
  assert.equal((await investigate(new Date("2026-12-06T10:00:00Z"))).worthTelling, false);
  assert.equal(await investigate(now, { read: async () => { throw Error("offline"); } }), null);
  assert.equal(await investigate(now, { ask: async () => ({ ...offer, citations: [{ page: 9, passage: 1 }] }) }), null);
  assert.equal(await investigate(now, { ask: async () => ({ ...offer, citations: [{ page: 1, quote: "Free studio equipment for everyone" }] }) }), null);
  assert.equal((await investigate(now, { ask: async () => ({ decision: "quiet" }) })).worthTelling, false);
  const details = "https://archive.example/clinic/registration";
  const opened = [];
  const linked = await investigate(now, {
    read: async url => {
      opened.push(url);
      return url === details ? { title: "Registration", content: official }
        : { title: "Clinic", content: "See the registration page for details.", links: [{ url: details, title: "Registration" }] };
    },
    ask: async () => opened.length === 1 ? { decision: "open", urls: [details, "https://invented.example/claim"] }
      : { ...offer, citations: [{ page: 2, passage: 1 }] },
  });
  assert.deepEqual(opened, ["https://archive.example/clinic", details]);
  assert.deepEqual(linked.sourceUrls, [details]);

  const disclosure = "I couldn't verify whether registration is still open.";
  const partial = await investigate(now, {
    read: async url => {
      if (url === details) throw new Error("Offline");
      return { title: "Town newsletter", content: "The town newsletter lists a free audio clinic hosted by the archive.",
        links: [{ url: details, title: "Check registration" }] };
    },
    ask: async (_, data) => JSON.parse(data).canSearchAgain ? { decision: "open", urls: [details] }
      : { ...offer, claim: "The town newsletter lists an audio clinic.", unverified: disclosure },
  });
  assert.equal(partial.unverified, disclosure);
  const qualified = candidate({ discovery: true, claim: partial.claim, sourceUrls: partial.sourceUrls,
    unverified: partial.unverified, scores: { ...strong, sourced: 1 } });
  assert.equal(findingGate(qualified, emptyLedger, now.getTime()).ok, true);
  assert.equal(findingGate({ ...qualified, unverified: "" }, emptyLedger, now.getTime()).reason, "no_source");
  assert.equal(findingGate({ ...qualified, sourceUrls: [] }, emptyLedger, now.getTime()).reason, "no_source");
});

test("a pass that finds something worth telling sends one message and remembers it", async () => {
  const { store, calls, deps } = world();
  store.updateSettings(1, { mode: "on" });
  const result = await runInitiativePass(1, deps);
  assert.equal(result.outcome, "raised");
  assert.equal(calls.sent.length, 1);
  assert.deepEqual([calls.scout, calls.research, calls.judge, calls.compose], [1, 1, 1, 1]);
  assert.equal(result.finding.status, "sent");
  assert.equal(store.sentSince(1, 0), 1);
  assert.equal(store.interestMap(1).text, "Wants more users for Breadboard.");
  assert.equal(store.recentRuns(1, 1)[0].outcome, "raised");
});

test("a transient model failure gets another request; permanent errors and an exhausted allowance stop retries", async () => {
  let attempts = 0, retries = 0;
  const recovering = retryingModelFetch(async () => new Response(null, { status: ++attempts === 1 ? 502 : 200 }),
    () => { retries++; return true; });
  assert.equal((await recovering("http://fixture.invalid")).status, 200);
  assert.deepEqual([attempts, retries], [2, 1]);
  attempts = 0;
  const refused = retryingModelFetch(async () => { attempts++; return new Response(null, { status: 403 }); });
  assert.equal((await refused("http://fixture.invalid")).status, 403);
  assert.equal(attempts, 1);
  const overBudget = retryingModelFetch(async () => new Response(null, { status: 503 }), () => false);
  assert.equal((await overBudget("http://fixture.invalid")).status, 503);
});

test("a later tick resumes unfinished read-only research and delivers once after recovery", async () => {
  const scene = world();
  const start = scene.deps.now().getTime();
  const modes = [];
  scene.deps.research = async (_user, _item, _owner, _history, readOnly) => {
    modes.push(readOnly);
    return modes.length === 1 ? null : scene.finding;
  };
  assert.equal((await runInitiativePass(1, scene.deps)).reason, "research_incomplete");
  scene.setNow(new Date(start + TICK_INTERVAL_MS));
  assert.equal((await runInitiativePass(1, scene.deps)).outcome, "raised");
  assert.deepEqual(modes, [false, true]);
  assert.equal(scene.calls.sent.length, 1);
});

test("an unavailable scout is recorded as incomplete and leaves the signals available to retry", async () => {
  const scene = world({ deps: { scout: async () => null } });
  const pass = await runInitiativePass(1, scene.deps);
  assert.equal(pass.outcome, "skipped");
  assert.equal(pass.reason, "scout_incomplete");
  assert.equal(pass.trace.scoutUnavailable, true);
  assert.equal(scene.store.newSignalIds(1, ["repo:bb@abc"]).size, 1);
});

test("the normal pass researches a failed requested check even when the scout overlooks it", async () => {
  const scene = world();
  const now = scene.deps.now().getTime();
  const failure = routineFailureSignal({ id: 4, title: "Check lab deadlines", prompt: "Check this week's lab deadlines",
    lastRunAt: new Date(now - 60_000).toISOString(), lastStatus: "failed", lastError: "Gateway timed out" }, now);
  scene.deps.signals = async () => [failure];
  scene.deps.scout = async () => ({ candidates: [] });
  scene.deps.research = async (_, item) => {
    assert.match(item.question, /recover.*already get a failure notice/);
    return { ...scene.finding, claim: "The lab deadline check timed out.", evidence: "All recorded attempts failed.",
      ownData: true, sourceUrls: [], whyItMatters: "The deadline is unchecked.", offer: "I can retry." };
  };
  scene.deps.compose = async (_, _item, finding) => finding.claim;
  assert.equal((await runInitiativePass(1, scene.deps)).outcome, "raised");
  scene.setNow(new Date(now + WORK_INTERVAL_MS));
  assert.equal((await runInitiativePass(1, scene.deps)).researchTurns, 0);
  assert.equal(scene.calls.sent.length, 1);
});

test("an upcoming clash gets researched, and a clash starting during research stays quiet", async () => {
  const scene = world();
  const now = scene.deps.now().getTime();
  const starts = new Date(now + 60_000);
  scene.deps.signals = async () => [{ id: "overlap:two-plans", source: "calendar", title: "Workshop / appointment",
    summary: "Both scheduled at the same time.", check: { kind: "overlap", at: starts.toISOString() } }];
  scene.deps.scout = async () => ({ candidates: [] });
  scene.deps.research = async (_, item) => {
    assert.match(item.question, /both commitments still overlap/);
    scene.setNow(starts);
    return { ...scene.finding, ownData: true, sourceUrls: [] };
  };
  const pass = await runInitiativePass(1, scene.deps);
  assert.equal(pass.trace.researched[0].rejected, "expired");
  assert.equal(scene.calls.sent.length, 0);
});

test("a recovered check stays quiet when delivery retries", async () => {
  const scene = world({ deps: { scout: async () => ({ candidates: [] }) } });
  const now = scene.deps.now().getTime();
  scene.deps.signals = async () => [routineFailureSignal({ id: 8, title: "Verify booking", prompt: "Verify booking",
    lastRunAt: new Date(now).toISOString(), lastStatus: "failed", lastError: "Timeout" }, now)];
  scene.deps.send = async () => { throw new Error("offline"); };
  assert.equal((await runInitiativePass(1, scene.deps)).reason, "delivery_failed");
  scene.deps.signals = async () => [];
  scene.deps.send = async () => assert.fail("A recovered check must stay quiet");
  scene.setNow(new Date(now + WORK_INTERVAL_MS));
  assert.equal((await runInitiativePass(1, scene.deps)).outcome, "quiet");
  assert.equal(scene.store.pendingDelivery(1, now + WORK_INTERVAL_MS), null);
});

test("a recovered check disappears before a pending research retry", async () => {
  const scene = world({ deps: { scout: async () => ({ candidates: [] }), research: async () => null } });
  const now = scene.deps.now().getTime();
  scene.deps.signals = async () => [routineFailureSignal({ id: 5, title: "Check bookings", prompt: "Check bookings",
    lastRunAt: new Date(now).toISOString(), lastStatus: "failed", lastError: "Timeout" }, now)];
  assert.equal((await runInitiativePass(1, scene.deps)).reason, "research_incomplete");
  scene.deps.signals = async () => [];
  scene.setNow(new Date(now + WORK_INTERVAL_MS));
  assert.equal((await runInitiativePass(1, scene.deps)).researchTurns, 0);
  assert.equal(scene.calls.sent.length, 0);
});

test("nothing is sent while it is off, in practice, or at night", async () => {
  const off = world();
  off.store.updateSettings(1, { mode: "off" });
  assert.equal((await runInitiativePass(1, off.deps)).reason, "off");
  assert.equal(off.calls.scout, 0);

  const practice = world();
  practice.store.updateSettings(1, { mode: "practice" });
  const dry = await runInitiativePass(1, practice.deps);
  assert.equal(dry.outcome, "practice");
  assert.match(dry.message, /unsigned/);
  assert.equal(practice.calls.sent.length, 0);
  assert.equal(practice.store.finding(dry.finding.id).status, "candidate");

  // A dry run works with initiative off and never sends either.
  const forced = world();
  forced.store.updateSettings(1, { mode: "off" });
  const forcedRun = await runInitiativePass(1, forced.deps, { dryRun: true, force: true });
  assert.equal(forcedRun.outcome, "practice");
  assert.equal(forced.calls.sent.length, 0);

  const night = world({ now: at(2) });
  night.store.updateSettings(1, { mode: "on" });
  const quiet = await runInitiativePass(1, night.deps);
  assert.equal(quiet.reason, "quiet_hours");
  // Nothing was spent finding out it could not speak.
  assert.deepEqual([night.calls.scout, night.calls.research], [0, 0]);

});

test("incomplete turns keep the subject open, and previews leave it available for delivery", async () => {
  for (const [failure, reason, cost] of [["turn_not_started", "turn_not_started", 0], [null, "research_incomplete", 1]]) {
    const scene = world({ deps: { research: async () => failure } });
    const result = await runInitiativePass(1, scene.deps);
    assert.equal(result.reason, reason);
    assert.equal(result.researchTurns, cost);
    assert.equal(scene.store.researchable(1, scene.deps.now().getTime()).length, 1);
  }
  const scene = world();
  await runInitiativePass(1, scene.deps, { dryRun: true, force: true });
  assert.equal((await runInitiativePass(1, scene.deps, { force: true })).outcome, "raised");
  assert.equal(scene.calls.sent.length, 1);
  const unavailable = world({ deps: { judge: async () => null } });
  assert.equal((await runInitiativePass(1, unavailable.deps)).reason, "judgment_incomplete");
  assert.equal(unavailable.store.researchable(1, unavailable.deps.now().getTime()).length, 1);
  unavailable.setNow(new Date(unavailable.deps.now().getTime() + TICK_INTERVAL_MS));
  unavailable.deps.judge = async () => strong;
  const recovered = await runInitiativePass(1, unavailable.deps);
  assert.equal(recovered.outcome, "raised");
  assert.equal(recovered.researchTurns, 0);
  assert.equal(unavailable.calls.research, 1);
  assert.equal(unavailable.calls.sent.length, 1);
});

test("a pass with nothing new costs no model call, and passes are spaced", async () => {
  const { store, calls, deps, setNow } = world();
  store.updateSettings(1, { mode: "on" });
  await runInitiativePass(1, deps);
  assert.equal(calls.scout, 1);
  // Straight afterwards: throttled, not even recorded.
  assert.equal((await runInitiativePass(1, deps)).outcome, "throttled");
  // Later, with the same signals and a fresh interest map: nothing new.
  setNow(new Date(at(14).getTime() + WORK_INTERVAL_MS + TICK_INTERVAL_MS));
  const second = await runInitiativePass(1, deps);
  assert.equal(second.outcome, "skipped");
  assert.equal(calls.scout, 1);
  assert.equal(calls.research, 1);
});

test("a finding that fails the gate is kept as rejected and nothing is sent", async () => {
  for (const [deps, reason] of [
    [{ judge: async () => ({ ...strong, specific: 0 }) }, "generic"],
    [{ research: async () => ({ worthTelling: true, claim: "Sign your installer.", evidence: "", sourceUrls: [], whyItMatters: "", offer: "", expiresAt: null, raw: "" }) }, "no_source"],
  ]) {
    const scene = world({ deps });
    scene.store.updateSettings(1, { mode: "on" });
    const result = await runInitiativePass(1, scene.deps);
    assert.equal(result.outcome, "quiet");
    assert.equal(scene.calls.sent.length, 0);
    assert.equal(result.trace.researched[0].rejected, reason);
    assert.equal(scene.store.listFindings(1)[0].status, "rejected");
  }
  const nothing = world({ deps: { research: async () => ({ worthTelling: false, claim: "Nothing new.", evidence: "", sourceUrls: [], whyItMatters: "", offer: "", expiresAt: null, raw: "" }) } });
  nothing.store.updateSettings(1, { mode: "on" });
  assert.equal((await runInitiativePass(1, nothing.deps)).outcome, "quiet");
  assert.equal(nothing.calls.judge, 0);
});

test("quiet hours or a transport outage defer the researched message without repeating the research", async () => {
  const scene = world();
  const original = scene.deps.compose;
  scene.deps.compose = async (...args) => { const message = await original(...args); scene.setNow(at(23, 30)); return message; };
  const first = await runInitiativePass(1, scene.deps);
  assert.equal(first.reason, "quiet_hours");
  const nextMorning = new Date(at(9).getTime() + 86400000);
  scene.setNow(nextMorning);
  const send = scene.deps.send;
  scene.deps.send = async () => { throw Error("offline"); };
  assert.equal((await runInitiativePass(1, scene.deps, { force: true })).reason, "delivery_failed");
  scene.deps.send = send;
  const delivered = await runInitiativePass(1, scene.deps, { force: true });
  assert.equal(delivered.finding.id, first.finding.id);
  assert.equal(delivered.outcome, "raised");
  assert.equal(delivered.researchTurns, 0);
  assert.deepEqual([scene.calls.research, scene.calls.compose, scene.calls.sent.length], [1, 1, 1]);
});

test("Bread explains evidence, remembers an owner's correction and schedules a fresh, read-only recheck", async () => {
  const scene = world();
  const { finding } = await runInitiativePass(1, scene.deps);
  const now = scene.deps.now().getTime();
  const act = (action, extra = {}) => handleFollowup(scene.store, 1, { action, finding_id: finding.id, ...extra }, now);
  assert.equal(act("inspect").evidence, scene.finding.evidence);
  assert.throws(() => handleFollowup(scene.store, 2, { action: "inspect", finding_id: finding.id }, now), { code: "followup_not_found" });
  act("correct", { quote: "We signed the installer this morning." });
  assert.equal(act("inspect").ownerCorrection, "We signed the installer this morning.");
  assert.equal(scene.store.itemByKey(1, finding.subjectKey).status, "closed");
  const later = new Date(now + 3 * 86400000);
  act("revisit", { revisit_at: later.toISOString() });
  assert.equal(scene.store.researchable(1, now).length, 0);
  assert.equal(scene.store.researchable(1, later.getTime())[0].origin, "recheck");
});

test("the assistant being off, or a failed scout, loses nothing", async () => {
  const off = world({ deps: { research: async () => "runtime_off" } });
  off.store.updateSettings(1, { mode: "on" });
  const result = await runInitiativePass(1, off.deps);
  assert.equal(result.reason, "runtime_off");
  // The subject is still waiting for the next pass.
  assert.equal(off.store.researchable(1, at(15).getTime()).length, 1);

  const failed = world({ deps: { scout: async () => null } });
  failed.store.updateSettings(1, { mode: "on" });
  await runInitiativePass(1, failed.deps);
  // The signals were not weighed, so they are still new next time.
  assert.equal(failed.store.newSignalIds(1, ["repo:bb@abc"]).size, 1);
});

test("the daily research budget holds whatever the passes find", async () => {
  const { store, deps, setNow, calls } = world({
    deps: {
      signals: async () => [{ id: `s-${Math.random()}`, source: "chat", title: "x", summary: "y" }],
      scout: async () => ({ candidates: [{ key: `k-${Math.random().toString(36).slice(2)}`, title: "T", question: "Q?", priority: 5 }] }),
      judge: async () => ({ ...strong, specific: 0 }),
    },
  });
  store.updateSettings(1, { mode: "on" });
  let now = at(9).getTime();
  for (let pass = 0; pass <= DAILY_RESEARCH_TURNS; pass += 1) {
    setNow(new Date(now));
    await runInitiativePass(1, deps, { force: true });
    now += 20 * 60_000;
  }
  assert.equal(calls.research, DAILY_RESEARCH_TURNS);
  assert.equal(store.recentRuns(1, 1)[0].reason, "daily_budget");
});

test("the background call budget stops research until the next local day", async () => {
  const { store, deps, calls, setNow } = world();
  store.recordRun(1, { startedAt: deps.now().getTime() - WORK_INTERVAL_MS, outcome: "quiet", backgroundCalls: DAILY_BACKGROUND_CALLS });
  assert.equal((await runInitiativePass(1, deps)).reason, "daily_budget");
  assert.equal(calls.scout, 0);
  setNow(new Date(deps.now().getTime() + 86_400_000));
  assert.equal((await runInitiativePass(1, deps)).outcome, "raised");
});

// ------------------------------------------- what the Dot video shows

test("something read in their own mail needs no web link, and is still judged", () => {
  const now = at(14).getTime();
  const paid = candidate({
    subjectKey: "trelaw-invoice-1048",
    claim: "The Trelaws paid invoice #1048 this afternoon.",
    sourceUrls: [],
    ownData: true,
  });
  assert.deepEqual(findingGate(paid, emptyLedger, now), { ok: true });
  // Still nothing without evidence that was actually read.
  assert.equal(findingGate({ ...paid, scores: { ...strong, sourced: 0 } }, emptyLedger, now).reason, "no_source");
  assert.equal(findingGate({ ...paid, ownData: false }, emptyLedger, now).reason, "no_source");
});

test("a subject the owner asked to be watched is checked again until it is settled", async () => {
  const pending = { worthTelling: false, claim: "No reply yet.", evidence: "", sourceUrls: [], whyItMatters: "", offer: "", expiresAt: null, raw: "" };
  const paid = {
    worthTelling: true, claim: "The Trelaws paid invoice #1048 this afternoon.", evidence: "Payment notice in the inbox.",
    sourceUrls: [], whyItMatters: "It was nine days overdue.", offer: "I can mark it paid and file the receipt.",
    expiresAt: null, ownData: true, resolved: true, raw: "",
  };
  let answer = pending;
  const seen = [];
  const scene = world({
    now: at(10),
    deps: {
      signals: async () => [],
      research: async (_userId, item, _owner, alreadyTold) => { seen.push({ origin: item.origin, alreadyTold }); return answer; },
      compose: async () => "The Trelaws paid invoice #1048. Want me to mark it paid and file the receipt?",
    },
  });
  scene.store.updateSettings(1, { mode: "on" });
  // The interest map is fresh, so only the watch drives these passes.
  scene.store.saveInterestMap(1, "Runs a landscaping business.", at(10).getTime());
  handleFollowup(scene.store, 1, {
    action: "add", key: "trelaw-invoice-1048", title: "Trelaw invoice #1048",
    question: "Has the Trelaws' payment or reply arrived?", quote: "keep an eye on my inbox for a reply or payment",
  }, at(10).getTime());

  const first = await runInitiativePass(1, scene.deps, { force: true });
  assert.equal(first.outcome, "quiet");
  assert.equal(seen[0].origin, "agent");
  const waiting = scene.store.itemByKey(1, "trelaw-invoice-1048");
  assert.equal(waiting.status, "open");
  assert.equal(waiting.revisitAt, at(10).getTime() + WATCH_RECHECK_MS);
  // Not checked again before its time.
  scene.setNow(new Date(at(10).getTime() + WATCH_RECHECK_MS - 60_000));
  assert.equal((await runInitiativePass(1, scene.deps, { force: true })).reason, "nothing_new");

  // In the evening the payment is there: one message, and the watch closes.
  answer = paid;
  scene.setNow(at(18, 45));
  const evening = await runInitiativePass(1, scene.deps, { force: true });
  assert.equal(evening.outcome, "raised");
  assert.match(scene.calls.sent[0].text, /paid invoice #1048/);
  assert.equal(scene.store.itemByKey(1, "trelaw-invoice-1048").status, "closed");
  // Nothing more is looked into for it.
  scene.setNow(new Date(at(18, 45).getTime() + WATCH_RECHECK_MS * 2.5));
  assert.equal((await runInitiativePass(1, scene.deps, { force: true })).reason, "nothing_new");
  assert.equal(seen.length, 2);
});

test("a watch nobody settled closes on its own instead of being checked forever", async () => {
  const scene = world({
    deps: {
      signals: async () => [],
      research: async () => ({ worthTelling: false, claim: "Nothing yet.", evidence: "", sourceUrls: [], whyItMatters: "", offer: "", expiresAt: null, raw: "" }),
    },
  });
  scene.store.updateSettings(1, { mode: "on" });
  scene.store.saveInterestMap(1, "x", at(14).getTime() + WATCH_MAX_AGE_MS);
  handleFollowup(scene.store, 1, { action: "add", key: "old-watch", title: "Old watch" }, at(14).getTime());
  scene.setNow(new Date(at(14).getTime() + WATCH_MAX_AGE_MS + 60_000));
  await runInitiativePass(1, scene.deps, { force: true });
  assert.equal(scene.store.itemByKey(1, "old-watch").status, "closed");
});

test("the morning brief goes out once and spaces the next suggestion", async () => {
  assert.equal(inBriefWindow(at(8), "08:00"), true);
  assert.equal(inBriefWindow(at(11, 59), "08:00"), true);
  assert.equal(inBriefWindow(at(12), "08:00"), false);
  assert.equal(inBriefWindow(at(7, 59), "08:00"), false);
  assert.equal(inBriefWindow(at(1), "23:30"), true);

  const scene = world({ now: at(8, 5) });
  scene.store.updateSettings(1, { mode: "on" });
  const sent = await runMorningBrief(1, scene.deps);
  assert.equal(sent.outcome, "sent");
  assert.match(scene.calls.sent[0].text, /Leave by 8:30/);
  assert.equal(scene.calls.sent[0].findingId, null);
  // Once a day.
  scene.setNow(at(9));
  assert.equal((await runMorningBrief(1, scene.deps)).reason, "done_today");
  assert.equal(scene.calls.brief, 1);
  // The brief has its own receipt and spaces the next discovery.
  assert.equal(scene.store.sentSince(1, 0), 0);
  assert.equal((await runInitiativePass(1, scene.deps, { force: true })).reason, "min_gap");

  const afternoon = world({ now: at(15) });
  afternoon.store.updateSettings(1, { mode: "on" });
  assert.equal((await runMorningBrief(1, afternoon.deps)).reason, "not_morning");

  const switchedOff = world({ now: at(8, 5) });
  switchedOff.store.updateSettings(1, { mode: "on", morningBrief: false });
  assert.equal((await runMorningBrief(1, switchedOff.deps)).reason, "brief_off");
  const off = world({ now: at(8, 5) });
  off.store.updateSettings(1, { mode: "off" });
  assert.equal((await runMorningBrief(1, off.deps)).reason, "off");
});

test("an empty day sends no brief, and the assistant being off is tried again", async () => {
  const empty = world({ now: at(8, 5), deps: { brief: async () => "" } });
  empty.store.updateSettings(1, { mode: "on" });
  assert.equal((await runMorningBrief(1, empty.deps)).outcome, "nothing");
  assert.equal(empty.calls.sent.length, 0);
  assert.equal((await runMorningBrief(1, empty.deps)).reason, "done_today");

  const incomplete = world({ now: at(8, 5), deps: { brief: async () => null } });
  assert.equal((await runMorningBrief(1, incomplete.deps)).reason, "brief_incomplete");
  assert.equal((await runMorningBrief(1, incomplete.deps)).reason, "brief_incomplete");
  assert.equal(incomplete.store.spentSince(1, 0).researchTurns, 1);

  let reply = "runtime_off";
  const down = world({ now: at(8, 5), deps: { brief: async () => reply } });
  down.store.updateSettings(1, { mode: "on" });
  assert.equal((await runMorningBrief(1, down.deps)).reason, "runtime_off");
  reply = "Nothing urgent, but your 11:00 moved to 11:30.";
  assert.equal((await runMorningBrief(1, down.deps)).outcome, "sent");

  const practice = world({ now: at(8, 5) });
  practice.store.updateSettings(1, { mode: "practice" });
  const dry = await runMorningBrief(1, practice.deps);
  assert.equal(dry.outcome, "practice");
  assert.equal(practice.calls.sent.length, 0);
});

test("the brief is looked up by an agent turn and read out of its markers", () => {
  const prompt = briefPrompt("Runs a landscaping business.", ["Trelaw invoice #1048"], at(7, 41));
  assert.match(prompt, /work out when they need to leave/);
  assert.match(prompt, /read only \(do not send, change, buy, post or schedule anything\)/);
  assert.match(prompt, /You are keeping an eye on: Trelaw invoice #1048/);
  assert.equal(parseBrief(`thinking...\n${BRIEF_OPEN}\nLeave by 8:30.\n${BRIEF_CLOSE}`), "Leave by 8:30.");
  assert.equal(parseBrief(`${BRIEF_OPEN}\nNOTHING\n${BRIEF_CLOSE}`), "");
  assert.equal(parseBrief("no markers"), null);
  // A brief that came back with a label on it is not sent.
  const runtime = source("../src/lib/initiative/runtime.ts");
  assert.match(runtime, /return checkOwnerMessage\(text, \{ maxChars: 850 \}\) \? null : text;/);
});

test("on Telegram it shows a draft before sending to someone else, then keeps an eye on the sequel", () => {
  const voice = source("../src/lib/telegram/voice.ts");
  assert.match(voice, /Show them the exact draft or amount here first and wait for their yes/);
  assert.match(voice, /only say you will after the followups tool has saved it/);
});

// ----------------------------------------------------------- the agent tool

test("the agent can start, list and stop follow-ups, and only its own", () => {
  const store = freshStore();
  const now = at(12).getTime();
  const added = handleFollowup(store, 1, {
    action: "add", key: "visa-renewal", title: "Visa renewal", question: "When does the window open?",
    quote: "remind me to sort my visa", kind: "risk", revisit_at: "2027-01-10",
  }, now);
  assert.equal(added.watching, true);
  assert.match(added.note, /text them if you find something worth telling/);
  store.updateSettings(1, { mode: "off" });
  assert.match(
    handleFollowup(store, 1, { action: "add", key: "second", title: "Second" }, now).note,
    /switched unprompted messages off/,
  );
  handleFollowup(store, 1, { action: "stop", key: "second" }, now);
  assert.equal(handleFollowup(store, 1, { action: "list" }, now).watching.length, 1);
  assert.equal(handleFollowup(store, 2, { action: "list" }, now).watching.length, 0);
  // Not due until its date.
  assert.equal(store.researchable(1, now).length, 0);
  assert.equal(store.researchable(1, Date.parse("2027-01-10T09:00:01")).length, 1);

  assert.equal(handleFollowup(store, 1, { action: "stop", key: "visa-renewal" }, now).watching, false);
  assert.throws(
    () => handleFollowup(store, 1, { action: "add", key: "visa-renewal", title: "Visa renewal" }, now),
    (error) => error instanceof FollowupError && error.code === "followup_closed",
  );
  assert.throws(() => handleFollowup(store, 1, { action: "add", key: "x" }, now), FollowupError);
  assert.throws(() => handleFollowup(store, 1, { action: "stop", key: "never-existed" }, now), FollowupError);
  assert.throws(() => handleFollowup(store, 1, { action: "add", key: "d", title: "D", revisit_at: "soonish" }, now), FollowupError);
  assert.throws(() => handleFollowup(store, 1, { action: "dance" }, now), FollowupError);
});

test("the agent records how a finding was taken and can go quiet when asked", () => {
  const store = freshStore();
  const now = at(12).getTime();
  const { finding } = sentFinding(store, now);
  const taken = handleFollowup(store, 1, { action: "feedback", finding_id: finding.id, feedback: "less" }, now + 1);
  assert.equal(taken.recorded, "less");
  assert.equal(taken.mutedCategory, "product");
  assert.throws(() => handleFollowup(store, 1, { action: "feedback", finding_id: finding.id, feedback: "meh" }, now), FollowupError);
  assert.throws(() => handleFollowup(store, 2, { action: "feedback", finding_id: finding.id, feedback: "useless" }, now), FollowupError);

  const paused = handleFollowup(store, 1, { action: "pause", days: 3 }, now);
  assert.equal(Date.parse(paused.pausedUntil), now + 3 * 86_400_000);
  assert.equal(handleFollowup(store, 1, { action: "pause", days: 0 }, now).pausedUntil, null);
});

test("the tool is registered everywhere a turn needs it, and Telegram turns know what was brought up", async () => {
  assert.match(source("../src/lib/hermes/tool-scopes.ts"), /export const FOLLOWUP_TOOLS = \["followups"\] as const;/);
  assert.match(source("../src/lib/hermes/capability-broker.ts"), /for \(const tool of FOLLOWUP_TOOLS\) \{\s+map\[tool\] = authenticated && surface === "dashboard_terminal";/);
  assert.ok((await hermesToolNames()).includes("followups"));
  assert.match(source("../../hermes-agent/plugins/breadboard/__init__.py"), /"followups",\s+"\/api\/hermes\/tools\/followups",/);
  const route = source("../src/app/api/hermes/tools/followups/route.ts");
  assert.match(route, /tokenAllows\(verified\.token, \{ tool: "followups" \}\)/);
  assert.match(route, /handleFollowup\(getInitiativeStore\(\), session\.user_id, args\)/);
  const turns = source("../src/lib/conversations/turn-service.ts");
  assert.match(turns, /# things_you_brought_up/);
  assert.match(turns, /renderPhoneInitiative\(input\.conversation\.user_id, input\.conversation\.id,/);
  // It rides the slow memory tick, so a research pass cannot delay a reminder.
  const executor = source("../scripts/runtime-v2-background-executor.mjs");
  assert.match(executor, /case "memory-autofetch": \{[\s\S]*?lib\/initiative\/tick\.ts/);
  assert.doesNotMatch(executor, /case "scheduled-chats": \{[^}]*initiative/);
});

// ----------------------------------------------- learning who the owner is

const { summarizePlaces, renderPlaces, PLACES_LOOKBACK_DAYS } = await import("../src/lib/initiative/places.ts");
const { typedByOwner, typedByOwnerSql } = await import("../src/lib/initiative/gate.ts");
const { SCOUT_REVISION } = await import("../src/lib/initiative/minds.ts");

function usage(day, domain, title, minutes = 20, kind = "website", app = "Breadboard") {
  const start = new Date(2026, 11, 4 - day, 10).getTime();
  const out = [];
  for (let minute = 0; minute < minutes; minute += 1) {
    out.push({
      start: start + minute * 60_000,
      end: start + minute * 60_000 + 59_000,
      app,
      process: app,
      title,
      kind,
      ...(kind === "website" ? { domain, url: `https://${domain}/courses/1` } : {}),
    });
  }
  return out;
}

test("where someone's work lives is learned from the places they keep returning to", () => {
  const now = new Date(2026, 11, 4, 18).getTime();
  const slices = [
    ...usage(0, "canvas.example.edu", "Assignments: 5ABC0 Signals"),
    ...usage(2, "canvas.example.edu", "Course modules: 5ABC0 Signals"),
    ...usage(5, "canvas.example.edu", "Dashboard"),
    // Hours on a feed or in the shell say nothing about obligations.
    ...usage(0, "x.com", "Home / X", 300),
    ...usage(1, "x.com", "Home / X", 300),
    ...usage(0, "", "Windows Terminal", 200, "app", "Windows Terminal"),
    ...usage(1, "", "Windows Terminal", 200, "app", "Windows Terminal"),
    ...usage(0, "", "Claude — Mozilla Firefox", 200, "app", "Firefox"),
    ...usage(3, "", "Claude — Mozilla Firefox", 200, "app", "Firefox"),
    ...usage(0, "www.google.com", "canvas - Search", 60),
    ...usage(1, "www.google.com", "canvas - Search", 60),
    // One long afternoon somewhere is a visit, not a place.
    ...usage(1, "cinema.example.com", "Tickets", 120),
    // Long ago is outside the window.
    ...usage(PLACES_LOOKBACK_DAYS + 3, "old.example.com", "Old", 60),
    ...usage(PLACES_LOOKBACK_DAYS + 4, "old.example.com", "Old", 60),
    ...usage(1, "portal.client.example", "Invoice 2041 — overdue"),
    ...usage(4, "portal.client.example", "Invoices"),
  ];
  const places = summarizePlaces(slices, { now });
  assert.deepEqual(places.map((place) => place.name), ["canvas.example.edu", "portal.client.example"]);
  assert.equal(places[0].daysSeen, 3);
  assert.equal(places[0].url, "https://canvas.example.edu");
  assert.equal(places[0].titles[0], "Assignments: 5ABC0 Signals");
  const text = renderPlaces(places, now);
  assert.match(text, /canvas\.example\.edu \(https:\/\/canvas\.example\.edu\).*3 days of the last 21.*"Assignments: 5ABC0 Signals"/);
  assert.match(text, /portal\.client\.example.*"Invoice 2041 — overdue"/);
});

test("only what the owner typed counts as them being at the keyboard", () => {
  for (const id of ["schedule-6-1796371214679", "goal:82115dd1", "recovery:62ac", "initiative-1478-1796", "buzz_reply_16_3", "email-abc"]) {
    assert.equal(typedByOwner(id), false, id);
  }
  for (const id of ["0b5a14f8-4f0e-4c55", "telegram-6936106824:755", "steer:feba0f5d", "notification-reply-fbf0", null]) {
    assert.equal(typedByOwner(id), true, String(id));
  }
  const db = new Database(":memory:");
  db.exec("CREATE TABLE conversation_messages (id INTEGER PRIMARY KEY, client_message_id TEXT)");
  const insert = db.prepare("INSERT INTO conversation_messages (client_message_id) VALUES (?)");
  for (const id of ["schedule-6-1", "goal:x", "typed-uuid", "buzz_reply_1", "buzzword-typed", null]) insert.run(id);
  const kept = db.prepare(`SELECT client_message_id AS id FROM conversation_messages m WHERE ${typedByOwnerSql("m")} ORDER BY m.id`).all();
  // "buzz_" is a literal prefix: the underscore is not a wildcard.
  assert.deepEqual(kept.map((row) => row.id), ["typed-uuid", "buzzword-typed", null]);
  const runtime = source("../src/lib/initiative/runtime.ts");
  assert.match(runtime, /function ownerActive[\s\S]*?c\.scheduled_chat_job_id IS NULL AND c\.hook_id IS NULL[\s\S]*?ownerChatSql\(\)/);
});

test("the scout considers recent work alongside genuine obligations", () => {
  assert.match(SCOUT_SYSTEM, /WORK OUT WHO THEY ARE FROM THE EVIDENCE/);
  assert.match(SCOUT_SYSTEM, /student, employee, founder, developer, freelancer/);
  assert.match(SCOUT_SYSTEM, /new or changed obligations priority/);
  assert.match(SCOUT_SYSTEM, /specific obstacle/);
  assert.match(SCOUT_SYSTEM, /Always mark a real deadline protected/);
  assert.match(SCOUT_SYSTEM, /Never fill the list from a single project/);
  // The old quota made every list about one code project.
  assert.doesNotMatch(SCOUT_SYSTEM, /at least 3 of them must be outside developments/);
  assert.doesNotMatch(SCOUT_SYSTEM, /Day-to-day logistics are NOT subjects/);
  const research = researchPrompt(
    { title: "Coursework due", situation: "Takes 5ABC0", goal: "Pass", question: "What is due?", sourceQuote: "" },
    "Student.",
    at(9),
  );
  assert.match(research, /open it there with the breadboard-use skill and read the actual page/);
  assert.match(research, /set evidence_kind to own_data/);
  assert.match(research, /If a sign-in is needed, do not sign in/);
  const brief = briefPrompt("Student.", [], at(9));
  assert.match(brief, /The places their obligations live/);
  assert.match(brief, /breadboard-use skill/);
  // The owner picture is ordered so the research turn reads obligations first.
  const runtime = source("../src/lib/initiative/runtime.ts");
  const order = ["Profile (from memory)", "Where their days go", "Routines they set up", "What they worked on with you this week", "Code project"]
    .map((heading) => runtime.indexOf(heading));
  assert.ok(order.every((index, position) => index > 0 && (position === 0 || index > order[position - 1])), String(order));
});

test("subjects an older scout queued are retired, and the new one starts from a fresh note", async () => {
  const { store, deps } = world();
  store.updateSettings(1, { mode: "practice" });
  // A row from before the revision, as an upgrade finds it.
  assert.equal(store.scoutRevision(1), SCOUT_REVISION);
  store.markScoutRevision(1, 0);
  const earlier = at(8).getTime();
  store.saveInterestMap(1, "A developer shipping an installer.", earlier);
  store.upsertItem(1, { key: "winget-distribution", title: "Winget", question: "?", origin: "scout" }, earlier);
  const done = store.upsertItem(1, { key: "installer-signing", title: "Signing", question: "?", origin: "scout" }, earlier);
  store.markResearched(done.id, earlier);
  store.upsertItem(1, { key: "trelaw-invoice", title: "Invoice", question: "Paid?", origin: "agent" }, earlier);
  let seen = null;
  deps.scout = async (_userId, input) => {
    seen = input;
    return { interestMap: "Student taking 5ABC0; coursework on canvas.example.edu.", candidates: [] };
  };
  await runInitiativePass(1, deps, { force: true });
  assert.equal(seen.interestMap, null);
  assert.equal(seen.refreshInterestMap, true);
  assert.equal(store.itemByKey(1, "winget-distribution").status, "closed");
  assert.equal(store.itemByKey(1, "installer-signing").status, "closed");
  assert.equal(store.itemByKey(1, "trelaw-invoice").status, "open");
  assert.equal(store.scoutRevision(1), SCOUT_REVISION);
  assert.equal(store.interestMap(1).text, "Student taking 5ABC0; coursework on canvas.example.edu.");
  // Once current, the note is kept and nothing more is retired.
  store.upsertItem(1, { key: "course-5abc0-deadlines", title: "Deadlines", question: "Due?", origin: "scout" }, earlier);
  deps.research = async () => null;
  await runInitiativePass(1, deps, { force: true, rescout: false });
  assert.notEqual(store.itemByKey(1, "course-5abc0-deadlines").status, "closed");
});

test("a background prompt quoting the owner selects no skill from its wording", () => {
  const turns = source("../src/lib/conversations/turn-service.ts");
  assert.match(turns, /backgroundTask\?: boolean;/);
  assert.match(turns, /const routedByWording = <T extends \{ text: string; automatic: boolean \}>\(selection: T\): T =>\s+input\.backgroundTask \? \{ \.\.\.selection, text: input\.text, automatic: false \} : selection;/);
  for (const name of [
    "premortemSelection", "factcheckSelection", "patentDisclosureSelection", "visualizerSelection",
    "agentLoopSelection", "watchSelection", "textToCadSelection", "imageTo3dSelection", "spotifySelection",
    "audioSelection", "asciiDiagramSelection", "diagramSelection", "videoSelection", "githubExplorerSelection",
    "humanizeSelection", "breadboardUseSelection", "computerUseSelection", "messagingSelection",
    "codingSessionSelection", "goalSelection",
  ]) {
    assert.match(turns, new RegExp(`const ${name} = routedByWording\\(\\w+CommandText\\(\\{`), name);
  }
  assert.match(turns, /\(!input\.backgroundTask && shouldAutoSelectGoal\(\{/);
  // The one skill a background turn needs is named by Breadboard, with a
  // plain retry if it is unavailable.
  const runtime = source("../src/lib/initiative/runtime.ts");
  assert.match(runtime, /result = await start\(`\/\$\{BREADBOARD_USE_SKILL\} \$\{prompt\}`, clientMessageId\);\s+\} catch \{[\s\S]*?result = await start\(prompt, clientMessageId\);/);
});

// ------------------------------------------------------ when the day starts

const { dailyRhythm, clockTime } = await import("../src/lib/initiative/places.ts");
const { briefDue } = await import("../src/lib/initiative/gate.ts");
const { morningCheckThrottle, ownerMorningActivity, todayAgenda } = await import("../src/lib/initiative/morning.ts");

test("the morning brief gets remaining local events, preparation notes and calendar names without inventing conflicts", () => {
  const lab = { title:"Lab", calendar:"Circuits", start:"2026-12-04T10:00:00", end:"2026-12-04T12:00:00",
    location:"B3", description:"Bring the\n discharge plot", edited:true };
  const cutoff = { ...lab,title:"Project registration deadline",calendar:"Course administration" };
  const list = todayAgenda([cutoff,lab,{...lab},{...lab,title:"Past",end:"2026-12-04T09:00:00"},
    {...lab,title:"Tomorrow",start:"2026-12-05T10:00:00",end:"2026-12-05T11:00:00"}],at(9));
  assert.equal(list.length,2);
  assert.equal(list.find(item=>item.title===lab.title).detail,"Bring the discharge plot");
  assert.equal(list.find(item=>item.title===lab.title).calendar,"Circuits");
  assert.equal(list.find(item=>item.title===cutoff.title).deadlineMarker,true);
  assert.match(briefPrompt("",[],at(9),{today:list}),/Bring the discharge plot/);
  assert.doesNotMatch(briefPrompt("",["Forbidden watch"],at(9),{today:list,sources:{calendar:false,tasks:false}}), /Bring the discharge plot|Forbidden watch/);
  const event = (id,title) => ({id,title,calendar:{kind:"event",start:lab.start,end:lab.end}});
  assert.equal(eventsConflict(event("a",lab.title),event("b",cutoff.title)),false);
  assert.equal(eventsConflict(event("a",lab.title),event("b","Project deadline review meeting")),true);
});

function opened(daysAgo, hour, minute = 0, app = "Breadboard") {
  const start = new Date(2026, 11, 4 - daysAgo, hour, minute).getTime();
  return { start, end: start + 120_000, app, process: app, title: "New tab", kind: "breadboard" };
}

test("recent sustained activity sets a morning rhythm without learning from a passing glance", () => {
  const now = new Date(2026, 11, 4, 7, 0).getTime();
  const slices = [
    opened(1, 9, 40), opened(1, 14, 0),
    opened(2, 10, 10), opened(2, 22, 0),
    // 01:30 belongs to the night before, not to a 01:30 start.
    opened(2, 1, 30),
    opened(3, 9, 50),
    opened(4, 11, 0),
    { ...opened(1, 6, 0, "Firefox"), end: opened(1, 6).start + 30_000 },
  ];
  const rhythm = dailyRhythm(slices, { now });
  assert.equal(rhythm.daysObserved, 4);
  assert.equal(clockTime(rhythm.typicalStartMinutes), "10:00");
  assert.equal(rhythm.firstSeenTodayAt, null);
  const later = dailyRhythm([...slices, opened(0, 9, 15)], { now: new Date(2026, 11, 4, 9, 20).getTime() });
  assert.equal(later.firstSeenTodayAt, new Date(2026, 11, 4, 9, 15).getTime());
  // Two mornings are not a pattern yet.
  assert.equal(dailyRhythm([opened(1, 9), opened(2, 9)], { now }).typicalStartMinutes, null);
});

test("the morning brief goes out when they show up, not at a fixed hour", () => {
  const base = { quietStart: "23:00", quietEnd: "08:00", typicalStartMinutes: 10 * 60 };
  const day = (hour, minute = 0) => new Date(2026, 11, 4, hour, minute);
  // Up at 9:15: due from then on, not at 8:00 while they are still asleep.
  assert.equal(briefDue({ ...base, now: day(8, 30), firstSeenTodayAt: null }), false);
  assert.equal(briefDue({ ...base, now: day(9, 20), firstSeenTodayAt: day(9, 15).getTime() }), true);
  // Up during quiet hours: it waits for them to end.
  assert.equal(briefDue({ ...base, now: day(7, 0), firstSeenTodayAt: day(6, 30).getTime() }), false);
  assert.equal(briefDue({ ...base, now: day(8, 5), firstSeenTodayAt: day(6, 30).getTime() }), true);
  // An ordinary fallback needs no extra 90-minute delay.
  assert.equal(briefDue({ ...base, now: day(9,59), firstSeenTodayAt: null }), false);
  assert.equal(briefDue({ ...base, now: day(10), firstSeenTodayAt: null }), true);
  const early = { ...base, briefOnActivity:true, typicalStartMinutes:4*60 };
  assert.equal(briefDue({ ...early, now:day(8,30),firstSeenTodayAt:null }),false);
  assert.equal(briefDue({ ...early, now:day(11,35),firstSeenTodayAt:day(11,32).getTime() }),true);
  // The morning passes; and with nothing learned it keeps to after quiet hours.
  assert.equal(briefDue({ ...base, now: day(15), firstSeenTodayAt: day(9, 15).getTime() }), false);
  assert.equal(briefDue({ ...base, typicalStartMinutes: null, now: day(8, 30), firstSeenTodayAt: null }), true);
});

test("a real start can precede 4am, but background work, duplicate samples and late sessions cannot wake the owner", () => {
  const now = opened(0, 7).start;
  const early = opened(0, 3, 39, "Firefox");
  const sample = { ...early, end: early.start + 60_000 };
  const second = { start: sample.end, end: early.end };
  assert.equal(dailyRhythm([second, sample, sample], { now }).firstSeenTodayAt, early.start);
  assert.equal(dailyRhythm([sample, sample], { now }).firstSeenTodayAt, null);
  assert.equal(dailyRhythm([early, opened(0, 2, 55)], { now }).firstSeenTodayAt, null);
  assert.equal(dailyRhythm([], { now, ownerActivity: [early.start] }).firstSeenTodayAt, early.start);
  assert.equal(dailyRhythm([opened(0, 13)], { now: opened(0, 15).start }).firstSeenTodayAt, null);
  const older = Array.from({length: 10}, (_, i) => opened(i + 8, 10));
  const recent = Array.from({length: 7}, (_, i) => opened(i + 1, 5));
  assert.equal(dailyRhythm([...recent, ...older], { now }).typicalStartMinutes, 300);
  const check = morningCheckThrottle();
  assert.equal(check(1, new Date(early.start)), true);
  assert.equal(check(1, new Date(early.start + 10_000)), false);
  assert.equal(check(2, new Date(early.start + 10_000)), true);
  check(1, new Date(now), true);
  assert.equal(check(1, new Date(now + 61_000)), false);
  assert.equal(check(1, new Date(now + 86_400_000)), true);
});

test("only owner messages in eligible chats can establish a start", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE clusters(id, user_id, memory_scope);
      INSERT INTO clusters VALUES (1,1,'garden_only'), (2,2,NULL);
      CREATE TABLE conversations(id, user_id, temporary, buzz_room_id, hook_id, scheduled_chat_job_id, default_garden_id);
      INSERT INTO conversations VALUES (1,1,0,NULL,NULL,NULL,NULL),(2,2,0,NULL,NULL,NULL,NULL),
        (3,1,1,NULL,NULL,NULL,NULL),(4,1,0,1,NULL,NULL,NULL),(5,1,0,NULL,1,NULL,NULL),
        (6,1,0,NULL,NULL,1,NULL),(7,1,0,NULL,NULL,NULL,1),(8,1,0,NULL,NULL,NULL,2);
      ALTER TABLE conversations ADD COLUMN origin_label TEXT;
      UPDATE conversations SET origin_label='Primary';
      INSERT INTO conversations VALUES (9,1,0,NULL,NULL,NULL,NULL,'Telegram'),(10,1,0,NULL,NULL,NULL,NULL,'WhatsApp');
      CREATE TABLE conversation_messages(conversation_id, role, created_at, client_message_id);
      INSERT INTO conversation_messages SELECT id,'user','2026-12-10 04:32:00','telegram-1' FROM conversations;
      INSERT INTO conversation_messages VALUES(1,'assistant','2026-12-10 04:03:00','anything'),
        (1,'user','2026-12-10 04:03:00','initiative-12'),(1,'user','2026-12-10 04:10:00','schedule-6');`);
    assert.deepEqual(ownerMorningActivity(db,1,0), [Date.parse("2026-12-10T04:32:00Z")]);
  } finally { db.close(); }
});

test("the early brief is opt-in, rechecks permission, and never exempts a discovery from quiet hours", async () => {
  const now = at(4,32), seen = at(4,29).getTime();
  const scene = world({ now, deps: {
    ownerActive: () => true,
    rhythm: async () => ({firstSeenTodayAt: seen, typicalStartMinutes: 375, daysObserved: 7}),
  } });
  assert.equal((await runMorningBrief(1,scene.deps)).reason, "not_morning");
  const settings = scene.store.updateSettings(1, {briefOnActivity:true});
  assert.equal(scene.store.updateSettings(1, {mode:"on"}).briefOnActivity, true);
  assert.equal(sendGate({...open, settings, now}).reason, "quiet_hours");
  for (const firstSeenTodayAt of [null, seen - 86_400_000, seen + 600_000]) {
    assert.equal(briefDue({...settings, now, firstSeenTodayAt, typicalStartMinutes: 240}),false);
  }
  assert.equal((await runMorningBrief(1,scene.deps)).outcome,"sent");
  assert.equal((await runMorningBrief(1,scene.deps)).reason,"done_today");
  assert.equal(scene.calls.sent.length,1);
  const other = world({now, deps:{rhythm: scene.deps.rhythm, brief: async () => {
    other.store.updateSettings(1,{briefOnActivity:false});
    return "Your train leaves at 7.";
  }}});
  other.store.updateSettings(1,{briefOnActivity:true});
  assert.equal((await runMorningBrief(1,other.deps)).reason, "quiet_hours");
  assert.equal(other.calls.sent.length,0);
});

test("the brief waits for the owner to show up, then goes", async () => {
  let rhythm = { typicalStartMinutes: 10 * 60, daysObserved: 9, firstSeenTodayAt: null };
  const { store, calls, deps, setNow } = world({ now: new Date(2026, 11, 4, 8, 30) });
  store.updateSettings(1, { mode: "on" });
  deps.rhythm = async () => rhythm;
  assert.equal((await runMorningBrief(1, deps)).reason, "not_morning");
  setNow(new Date(2026, 11, 4, 9, 20));
  rhythm = { ...rhythm, firstSeenTodayAt: new Date(2026, 11, 4, 9, 15).getTime() };
  assert.equal((await runMorningBrief(1, deps)).outcome, "sent");
  assert.equal(calls.sent.length, 1);
  assert.match(source("../src/lib/initiative/runtime.ts"), /Usual first activity around/);
});

test("a cold morning start retries once after five minutes and concurrent triggers share one brief", async () => {
  const scene = world({ now: at(4,32), deps: { rhythm:async()=>({firstSeenTodayAt:at(4,29).getTime()}) } });
  scene.store.updateSettings(1,{briefOnActivity:true});
  const {deps, setNow, calls} = scene;
  const send = deps.send;
  deps.send=async()=>{ throw Error("offline"); };
  assert.equal((await runMorningBrief(1,deps)).reason,"brief_delivery_failed");
  setNow(at(4,36));
  assert.equal((await runMorningBrief(1,deps)).reason,"brief_incomplete");
  assert.equal(calls.brief,1);
  setNow(at(4,37));
  deps.send=send;
  const results=await Promise.all([runMorningBrief(1,deps),runMorningBrief(1,deps)]);
  assert.equal(results.filter(result=>result.outcome==="sent").length,1);
  assert.equal(calls.sent.length,1);
  assert.equal(calls.brief,2);
  assert.equal((await runMorningBrief(1,deps)).reason,"done_today");
});

test("a morning brief that outlasts the morning or loses access to a source stays quiet", async () => {
  for (const change of ["calendar", "noon"]) {
    const scene=world({now:at(11,58)});
    scene.deps.brief=async()=>{
      if(change==="calendar") scene.store.updateSettings(1,{sources:{calendar:false}});
      else scene.setNow(at(12,1));
      return "Your next appointment starts at one.";
    };
    assert.equal((await runMorningBrief(1,scene.deps)).reason,change==="calendar"?"sources_changed":"not_morning");
    assert.equal(scene.calls.sent.length,0);
  }
});
