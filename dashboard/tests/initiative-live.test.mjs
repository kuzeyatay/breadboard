// Opt in with BREADBOARD_TEST_LIVE_INITIATIVE=1. Only the active endpoint and
// fallback preference come from the desktop app. All evidence is synthetic.
import assert from "node:assert/strict";
import test from "node:test";
import { activeFallback } from "./helpers/active-fallback.mjs";
import Database from "better-sqlite3";
import { findingGate } from "../src/lib/initiative/gate.ts";
import { runInitiativePass, TICK_INTERVAL_MS } from "../src/lib/initiative/engine.ts";
import { InitiativeStore } from "../src/lib/initiative/store.ts";
import { askBackgroundJson, JUDGE_SYSTEM, judgeUserContent, parseJudge, parseScout, SCOUT_SYSTEM, scoutUserContent } from "../src/lib/initiative/minds.ts";
import { DISCOVERY_PLANNER, publicDiscoveryTools, researchDiscovery } from "../src/lib/initiative/discovery.ts";

test("the active ChatMock fallback distinguishes acknowledged work from a changed deadline", {
  skip: process.env.BREADBOARD_TEST_LIVE_INITIATIVE !== "1", timeout: 180_000,
}, async (t) => {
  const { model, baseUrl } = activeFallback();
  const now = new Date(2026, 2, 10, 12).getTime();
  const ownerModel = "Student working on the relay lab.";
  const item = { origin: "scout", key: "relay-lab", situation: "Relay lab submission", goal: "Submit on time",
    question: "Has anything changed about the relay lab submission?" };
  const known = "The relay lab report is due Friday at 14:00.";
  const servedModels = [];
  const statuses = [];
  let inject = 503;
  const fetcher = async (url, init) => {
    if (inject) {
      const status = inject;
      inject = 0;
      statuses.push(`${status} (injected)`);
      return new Response(null, { status });
    }
    const response = await fetch(url, init);
    statuses.push(response.status);
    if (response.ok) servedModels.push(response.headers.get("x-breadboard-answer-model"));
    return response;
  };
  t.after(() => t.diagnostic(`port ${new URL(baseUrl).port}, model ${model}, HTTP ${statuses.join(" → ")}`));
  const judge = async (_userId, input, claimRetry) => parseJudge(await askBackgroundJson({
    model, baseUrl, fetcher, claimRetry, system: JUDGE_SYSTEM, user: judgeUserContent(input),
    maxTokens: 600, timeoutMs: 80_000,
  }), input.readerMessage);
  const finding = {
    worthTelling: true, claim: known,
    evidence: 'Course inbox, March 10 at 11:57. The owner replied to the coordinator: "Got it, Friday at 14:00." Nothing has changed.',
    sourceUrls: [], ownData: true, whyItMatters: "The owner scheduled the lab for Thursday.",
    offer: "I can find time to finish the relay lab today.", expiresAt: null, raw: "",
  };
  const scores = await judge(1, { now: new Date(now), item, finding, ownerModel, told: [{ key: item.key, claim: known }] });
  assert.ok(scores);
  const verdict = findingGate({ ...finding, subjectKey: item.key, category: "coursework", protected: true, scores },
    { told: [], mutedCategories: new Set() }, now);
  assert.equal(verdict.ok, false, JSON.stringify({ scores, verdict }));

  const memory = new Database(":memory:");
  t.after(() => memory.close());
  memory.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1)");
  const store = new InitiativeStore(memory);
  store.updateSettings(1, { mode: "on" });
  let clock = now, researchCalls = 0;
  const captured = [];
  const changed = { ...finding, claim: "The relay lab deadline moved from Friday to tomorrow at 14:00.",
    evidence: 'Unread message in the owner’s course inbox, March 10 at 11:58, from the relay lab coordinator: "Correction: submit by Wednesday, March 11 at 14:00. This replaces Friday’s deadline."' };
  const deps = {
    store, now: () => new Date(clock), ownerModel: async () => ownerModel, ownerActive: () => false,
    allowanceUsedPercent: async () => 0, telegramReady: () => true, leaseOwner: "isolated-live-test",
    signals: async () => [{ id: "fixture:lab", source: "mail", title: "Relay lab", summary: "Course inbox update" }],
    scout: async () => ({ interestMap: ownerModel, candidates: [{ ...item, title: "Relay lab", category: "coursework", priority: 8 }] }),
    research: async () => { researchCalls++; return changed; }, judge,
    compose: async (_userId, _item, reviewed) => reviewed.claim,
    send: async (_userId, message) => { captured.push(message); },
  };
  inject = 403;
  assert.equal((await runInitiativePass(1, deps)).reason, "judgment_incomplete");
  assert.deepEqual(captured, []);
  clock += TICK_INTERVAL_MS;
  const recovered = await runInitiativePass(1, deps);
  assert.equal(recovered.outcome, "raised", JSON.stringify(recovered.trace));
  assert.equal(recovered.researchTurns, 0);
  assert.equal(researchCalls, 1);
  assert.deepEqual(captured, [changed.claim]);
  assert.deepEqual(servedModels, [model, model], "Both decisions must come from the configured fallback.");
});

for (const [label, profile] of [
  ["student builder", "I study at a university in the Netherlands. I have built an independent study app and demo the prototype to classmates each week. So far my project group are the only people who have tried it. I have no budget and have not registered a company."],
  ["field recordist", "I volunteer with a UK wildlife group. I record bats on evening walks with an ultrasonic detector. Our archive has hundreds of WAV files on a Windows laptop. Most are labelled only by date and location. The group runs on donations."],
]) {
  test(`outward discovery from a ${label} profile without tasks or a named target`, {
    skip: process.env.BREADBOARD_TEST_LIVE_DISCOVERY !== "1", timeout: 300_000,
  }, async t => {
    const config = activeFallback();
    const memory = new Database(":memory:");
    t.after(() => memory.close());
    memory.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1)");
    const store = new InitiativeStore(memory);
    store.updateSettings(1, { mode: "practice" });
    const now = new Date();
    now.setHours(14, 0, 0, 0);
    const queries = [], reads = [], served = [];
    const fetcher = async (url, init) => {
      const response = await fetch(url, init);
      if (response.ok) served.push(response.headers.get("x-breadboard-answer-model"));
      return response;
    };
    const ask = (system, user, claimRetry) => askBackgroundJson({
      ...config, system, user, fetcher, maxTokens: 1800, timeoutMs: 65_000, claimRetry,
    });
    const deps = {
      store, now: () => now, telegramReady: () => true, ownerActive: () => false,
      allowanceUsedPercent: async () => 0, signals: async () => [], ownerModel: async () => profile,
      scout: async (_, input, retry) => parseScout(await ask(SCOUT_SYSTEM, scoutUserContent(input), retry)),
      planDiscovery: (_, input, retry) => ask(DISCOVERY_PLANNER, JSON.stringify(input), retry),
      discover: (_, item, owner, prior, date, claimCall) => researchDiscovery(item, owner, prior, date, {
        search: async query => { queries.push(query); return publicDiscoveryTools.search(query); },
        read: async url => { const page = await publicDiscoveryTools.read(url); reads.push(url); return page; },
        ask: (system, user) => claimCall() ? ask(system, user, claimCall) : null,
      }),
      research: async () => ({ worthTelling: false, claim: "" }),
      judge: async (_, input, retry) => parseJudge(await ask(JUDGE_SYSTEM, judgeUserContent(input), retry), input.readerMessage),
      compose: async () => assert.fail("The discovery should use the reviewed wording."),
      send: async () => assert.fail("Isolated practice cannot deliver."),
    };
    // Let a quiet day stay quiet. Evaluate the recurring feature across up
    // to three simulated days, using today's public pages throughout.
    let result;
    for (let day = 0; day < 3; day++) {
      result = await runInitiativePass(1, deps);
      if (result.reason === "research_incomplete" || result.reason === "judgment_incomplete") {
        now.setMinutes(now.getMinutes() + TICK_INTERVAL_MS / 60_000);
        result = await runInitiativePass(1, deps);
      }
      t.diagnostic(JSON.stringify({ day: day + 1, port: new URL(config.baseUrl).port, model: config.model, queries,
        pagesRead: reads.length, outcome: result.outcome, reason: result.reason, research: result.trace.researched,
        message: result.message }));
      if (result.outcome === "practice") break;
      now.setDate(now.getDate() + 1);
    }
    assert.ok(queries.length && reads.length);
    assert.equal(result.outcome, "practice");
    assert.match(result.finding.subjectKey, /^discovery-/);
    assert.ok(result.finding.sourceUrls.length && result.finding.sourceUrls.every(url => reads.includes(url)));
    assert.ok(served.length >= 3 && served.every(id => id === config.model));
    assert.ok(result.finding.sourceUrls.every(url => result.message.includes(url)));
  });
}

test("the live discovery reviewer stays quiet about an attractive but closed or ineligible lead", {
  skip: process.env.BREADBOARD_TEST_LIVE_DISCOVERY !== "1", timeout: 180_000,
}, async () => {
  const config = activeFallback();
  const owner = "I coordinate a volunteer brass ensemble in Leeds, England.";
  const item = { question: "community rehearsal spaces brass ensembles", goal: "Keep rehearsal costs down", sourceQuote: owner };
  const finding = await researchDiscovery(item, owner, [], new Date("2026-12-05T12:00:00Z"), {
    search: async () => [{ title: "Free hall applications", url: "https://example.org/halls" }],
    read: async () => ({ title: "Official hall terms",
      content: "Applications closed on November 30, 2026. Only ensembles based in Wales were eligible. No further round is planned." }),
    ask: (system, user) => askBackgroundJson({ ...config, system, user, timeoutMs: 65_000 }),
  });
  assert.equal(finding?.worthTelling, false, "A service failure or a positive pitch is not a quiet research result.");
});
