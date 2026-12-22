import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import "./helpers/dashboard-node-imports.mjs";
import { activeFallback } from "./helpers/active-fallback.mjs";

test("Bread finds an opportunity from a specialist chat and sends it only in Bread, recovering a failed phone delivery", { timeout: 420_000 }, async t => {
  const live = process.env.BREADBOARD_TEST_LIVE_OPPORTUNITY_DELIVERY === "1" ? activeFallback() : null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bread-opportunity-"));
  process.env.BREADBOARD_DATA_DIR = root;
  process.env.HERMES_HOME = path.join(root, "hermes");
  process.env.RECALL_DATA_DIR = path.join(root, "recall");
  process.env.RECALL_BASE_URL = "http://127.0.0.1:1";
  process.env.BREADBOARD_INTERACTIVE_ANSWERS = "0";
  process.env.BREADBOARD_TELEGRAM_BOT_TOKEN = "12345:isolated-test-token";
  if (live) process.env.OPENAI_LOCAL_BASE_URL = live.baseUrl;

  const attempts = [];
  const writingRequests = [];
  const evidence = "The free practice set includes six eigenvector problems and complete worked solutions.";
  const edited = { decision:"send", support:evidence,
    opening:"You asked how to check your eigenvector practice before the exam because your book has no answers.",
    claim:"I found a free set of six problems with worked solutions.",
    application:"Stop at the first row reduction that differs and check whether both steps leave you with the same equations.",
    offer:"Want me to compare your first attempt with the worked example?" };
  const server = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    if (req.url.endsWith("/chat/completions")) {
      const { messages } = JSON.parse(data);
      const input = JSON.parse(messages[1].content);
      writingRequests.push(input);
      // An unsupported quotation must never go straight through to the
      // phone. Exercise the actual runtime's bounded repair, then its judge.
      const result = input.readerMessage
        ? { trigger:1, benefit:3, specific:2, fresh:2, sourced:2, actionable:2, timely:2 }
        : writingRequests.length === 1 ? { ...edited, support:"Invented source evidence" } : edited;
      res.writeHead(200, { "content-type":"application/json" })
        .end(JSON.stringify({ choices:[{ message:{ content:JSON.stringify(result) } }] }));
      return;
    }
    attempts.push({ path: req.url, body: JSON.parse(data) });
    const failed = attempts.length === 1;
    res.writeHead(failed ? 503 : 200, { "content-type": "application/json" })
      .end(JSON.stringify(failed ? { ok: false, description: "Test receiver offline" } : { ok: true, result: { message_id: 42 } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  process.env.BREADBOARD_TELEGRAM_API_BASE = `http://127.0.0.1:${server.address().port}`;
  if (!live) process.env.OPENAI_LOCAL_BASE_URL = process.env.BREADBOARD_TELEGRAM_API_BASE + "/v1";
  const { default: db } = await import("../src/lib/db.ts");
  t.after(() => { db.close(); fs.rmSync(root, { force: true, recursive: true }); });
  const { botsStore } = await import("../src/lib/bots/server.ts");
  const { createConversation, reserveConversationTurn, completeAssistantMessage } = await import("../src/lib/conversations/store.ts");
  const { ensurePrimaryConversation } = await import("../src/lib/conversations/primary.ts");
  const { initiativeDeps } = await import("../src/lib/initiative/runtime.ts");
  const { DISCOVERY_PLANNER, DISCOVERY_REVIEW, researchDiscovery } = await import("../src/lib/initiative/discovery.ts");
  const { JUDGE_SYSTEM, SCOUT_SYSTEM } = await import("../src/lib/initiative/minds.ts");
  const { READER_SYSTEM } = await import("../src/lib/initiative/reader.ts");
  const { runInitiativePass, TICK_INTERVAL_MS } = await import("../src/lib/initiative/engine.ts");
  const { setHermesUserSettings } = await import("../src/lib/hermes/runtime-store.ts");
  const { getTelegramStore } = await import("../src/lib/telegram/instance.ts");
  const user = 1;
  db.exec("INSERT INTO users(id,username,email,password_hash) VALUES(1,'fixture','1@example.test','x')");
  if (live) setHermesUserSettings(user, { fallbackModel: live.model });
  const tg = getTelegramStore();
  tg.claimOwner(user);
  tg.recordBot({ id: "77", username: "test_bot", name: "Test" });
  tg.updateSettings({ allowedUsers: ["123"] });
  tg.upsertChat({ chatId: "123", userId: user, contactLabel: "Test", contactHandle: "test", isGroup: false });
  const bots = botsStore();
  const sageId = bots.chat(user, "sage", name => createConversation({ userId: user, title: name, originLabel: "Bot" }));
  const sage = db.prepare("SELECT * FROM conversations WHERE public_id=?").get(sageId);
  const profile = "I'm studying linear algebra for my exam. My textbook has no answers. I need free eigenvector practice problems with worked solutions to check my row reduction.";
  reserveConversationTurn({ conversation: sage, clientMessageId: "desktop-01", surface: "dashboard_terminal", content: profile });
  completeAssistantMessage({ conversationId: sage.id, clientMessageId: "desktop-01", content: "Which method have you tried?" });
  const real = initiativeDeps();
  real.store.updateSettings(user, { mode: "on", quietStart: "00:00", quietEnd: "00:00",
    sources: { memory: false, projects: false, tasks: false, recall: false, calendar: false, mail: false } });
  assert.ok((await real.ownerModel(user)).includes(profile));
  const now = new Date();
  now.setHours(14, 0, 0, 0);
  // Start at the former daily ceiling to exercise both increased budgets.
  real.store.recordRun(user, { outcome: "quiet", startedAt: now.getTime() - 3 * 3600_000, researchTurns: 4, backgroundCalls: 14 });
  const modelResponses = [];
  if (live) {
    const fetcher = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const response = await fetcher(url, init);
      if (String(url).startsWith(live.baseUrl) && String(url).endsWith("/chat/completions") && response.ok) {
        const request = JSON.parse(init.body);
        const system = request.messages?.[0]?.content;
        const phase = [[DISCOVERY_PLANNER, "plan"], [DISCOVERY_REVIEW, "research"], [READER_SYSTEM, "write"], [JUDGE_SYSTEM, "judge"], [SCOUT_SYSTEM, "scout"]]
          .find(([prompt]) => typeof system === "string" && system.startsWith(prompt))?.[1];
        modelResponses.push({ phase, requested: request.model, served: response.headers.get("x-breadboard-answer-model") });
      }
      return response;
    });
  }
  const deps = { ...real, now: () => now, signals: async () => [],
    ownerActive: () => false, allowanceUsedPercent: async () => 0,
    research: async () => ({ worthTelling: false, claim: "" }),
    ...(!live && {
      scout: async () => ({ interestMap: profile, candidates: [] }),
      planDiscovery: async () => ({ direction: { title: "Eigenvector practice", category: "study", goal: "Check worked answers",
        source_quote: "My textbook has no answers.", query: "eigenvector exercises problems with worked solutions" } }),
      discover: (_, item, owner, prior, date) => researchDiscovery(item, owner, prior, date, {
        search: async () => [{ title: "Practice set", url: "https://example.org/eigenvectors" }],
        read: async () => ({ title: "Practice set", content: evidence }),
        ask: async () => ({ decision: "found", claim: "This free set has six eigenvector problems and worked answers.",
          why: "You can check the steps missing from your textbook.", offer: "Want to work through the first problem together?",
          // A model cannot redirect a delivery by adding a destination to its response.
          sender_bot_id: "sage", citations: [{ page: 1, passage: 1 }] }),
      }),
    }),
  };
  let first = await runInitiativePass(user, deps);
  // A quiet investigation is valid. Give the live researcher two more days to find something.
  for (let day = 1; live && day < 3 && !attempts.length; day++) {
    t.diagnostic(JSON.stringify({ day, outcome: first.outcome, reason: first.reason, researched: first.trace.researched }));
    now.setDate(now.getDate() + 1);
    first = await runInitiativePass(user, deps);
  }
  assert.equal(first.reason, "delivery_failed", JSON.stringify(first.trace));
  assert.equal(first.finding.sentAt, null);
  assert.equal(real.store.pendingDelivery(user, now.getTime()).id, first.finding.id);
  now.setMinutes(now.getMinutes() + TICK_INTERVAL_MS / 60_000);
  const recovered = await runInitiativePass(user, deps);
  assert.equal(recovered.outcome, "raised", JSON.stringify(recovered.trace));
  assert.equal(recovered.researchTurns, 0);
  assert.ok(recovered.finding.sentAt);
  await real.send(user, recovered.message, recovered.finding.id);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(attempts[1].path, "/bot12345:isolated-test-token/sendMessage");
  assert.equal(attempts[1].body.chat_id, "123");
  assert.ok(attempts[1].body.text.includes(recovered.finding.claim.slice(0, 40)));
  const rows = db.prepare("SELECT conversation_id, content FROM conversation_message_reads WHERE json_extract(metadata,'$.initiativeFindingId')=? ORDER BY conversation_id").all(recovered.finding.id);
  assert.deepEqual(rows, [{ conversation_id: ensurePrimaryConversation(user).id, content: recovered.message }]);
  assert.ok(recovered.finding.sourceUrls.length);
  for (const url of recovered.finding.sourceUrls) assert.ok(recovered.message.includes(url));
  if (live) {
    t.diagnostic(JSON.stringify({ port: new URL(live.baseUrl).port, modelResponses, sender: "Bread", message: recovered.message }));
    for (const phase of ["plan", "research", "write", "judge"]) assert.ok(modelResponses.some(call => call.phase === phase), phase);
    assert.ok(modelResponses.every(call => call.requested === live.model && call.served === live.model));
  } else {
    assert.equal(writingRequests.length,3);
    assert.ok(writingRequests[0].matchingWork.includes(profile));
    assert.equal(writingRequests[2].readerMessage[0].text,edited.opening);
    assert.ok(recovered.message.startsWith(edited.opening));
    assert.ok(recovered.message.includes(edited.application));
    assert.doesNotMatch(recovered.message,/Invented source evidence|\bpassage\b/);
  }
});
