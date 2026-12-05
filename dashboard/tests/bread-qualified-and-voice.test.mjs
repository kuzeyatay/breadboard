import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import "./helpers/dashboard-node-imports.mjs";
import { activeFallback } from "./helpers/active-fallback.mjs";

const live = process.env.BREADBOARD_TEST_LIVE_BREAD === "1" ? activeFallback() : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "bread-qualified-voice-"));
Object.assign(process.env, {
  BREADBOARD_DATA_DIR: root, HERMES_HOME: path.join(root, "hermes"), RECALL_DATA_DIR: path.join(root, "recall"),
  RECALL_BASE_URL: "http://127.0.0.1:1", BREADBOARD_TELEGRAM_BOT_TOKEN: "12345:isolated-test-token",
  BREADBOARD_TELEGRAM_API_BASE: "http://127.0.0.1:1", HERMES_DASHBOARD_SESSION_TOKEN: "isolated",
  OPENAI_LOCAL_BASE_URL: live?.baseUrl ?? "http://127.0.0.1:1/v1",
});
const { default: db } = await import("../src/lib/db.ts");
after(() => { db.close(); fs.rmSync(root, { force: true, recursive: true }); });
const { getTelegramStore } = await import("../src/lib/telegram/instance.ts");
const { ensurePrimaryConversation } = await import("../src/lib/conversations/primary.ts");
const { reserveConversationTurn, completeAssistantMessage, getConversationMessageByClientId } = await import("../src/lib/conversations/store.ts");
const { setHermesUserSettings } = await import("../src/lib/hermes/runtime-store.ts");
const minds = await import("../src/lib/initiative/minds.ts");
const { retryingModelFetch } = await import("../src/lib/initiative/model-request.ts");
db.exec("INSERT INTO users(id,username,email,password_hash) VALUES(1,'fixture','1@example.test','x')");
if (live) setHermesUserSettings(1, { fallbackModel: live.model });
const tg = getTelegramStore();
tg.claimOwner(1);
tg.recordBot({ id: "77", username: "test_bot", name: "Test" });
tg.updateSettings({ allowedUsers: ["123"] });
tg.upsertChat({ chatId: "123", userId: 1, contactLabel: "Test", contactHandle: "test", isGroup: false });

function transport(t, { failFirstModelRequest = false } = {}) {
  const sent = [], models = [];
  let firstModelRequest = true;
  const request = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = String(url);
    if (target === "http://127.0.0.1:1/bot12345:isolated-test-token/sendMessage") {
      sent.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: { message_id: sent.length } });
    }
    if (target.endsWith("/getFile") && target.startsWith("http://127.0.0.1:1/")) {
      return Response.json({ ok: true, result: { file_path: "voice/sample.oga" } });
    }
    if (target === "http://127.0.0.1:1/file/bot12345:isolated-test-token/voice/sample.oga") return new Response("OggSfixture");
    if (live && target === live.baseUrl + "/chat/completions") {
      if (firstModelRequest && failFirstModelRequest) {
        firstModelRequest = false;
        return new Response("Temporary test outage", { status: 503 });
      }
      const response = await request(url, init);
      if (response.ok) {
        assert.equal(JSON.parse(init.body).model, live.model);
        models.push(response.headers.get("x-breadboard-answer-model"));
      }
      return response;
    }
    throw new Error("Unexpected test transport: " + new URL(target).origin);
  });
  return { sent, models };
}

// Replace the agent runtime with one ordinary text turn on the configured model.
// The researcher writes a finding block. The spoken question gets a chat answer.
async function modelTurn(system, user) {
  const response = await retryingModelFetch()(live.baseUrl + "/chat/completions", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + (process.env.OPENAI_API_KEY || "local") },
    signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({ model: live.model, stream: false, max_completion_tokens: 2400, reasoning_effort: "low",
      messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
  });
  assert.ok(response.ok, "Model HTTP " + response.status);
  return (await response.json()).choices?.[0]?.message?.content ?? "";
}

test("Bread sends a fourth suggestion with the precise unverified detail, even with a legacy limit", { timeout: 240_000 }, async t => {
  const { sent, models } = transport(t, { failFirstModelRequest: true });
  const { initiativeDeps } = await import("../src/lib/initiative/runtime.ts");
  const { runInitiativePass, TICK_INTERVAL_MS } = await import("../src/lib/initiative/engine.ts");
  const real = initiativeDeps(), store = real.store;
  store.updateSettings(1, { mode: "on", quietStart: "00:00", quietEnd: "00:00", sources: { web: false } });
  db.exec("ALTER TABLE initiative_settings ADD COLUMN max_per_day INTEGER NOT NULL DEFAULT 3");
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (const [i, claim] of ["A seat opened on the train.", "Your library hold is ready.", "The workshop moved to room eight."].entries()) {
    const at = today.getTime() + (6 + i * 2) * 3600_000;
    const row = store.recordFinding(1, { itemId: null, subjectKey: "prior-" + i, category: "other", status: "candidate", claim }, at);
    await real.send(1, claim, row.id);
    store.markSent(row.id, claim, at);
  }
  assert.equal(store.sentSince(1, today.getTime()), 3);
  const now = new Date(today);
  now.setHours(16);
  const record = "The course coordinator's new Design Methods notice moved the group poster deadline forward to tomorrow at noon. Student view hides the group's submission receipt.";
  store.upsertItem(1, { key: "poster-deadline", title: "Design Methods poster", origin: "agent", protected: true,
    goal: "Keep me posted about changes to the group poster deadline.", sourceQuote: record }, now.getTime());
  const fixture = { worth_telling: true, claim: "The Design Methods coordinator moved the poster deadline to tomorrow at noon.",
    evidence: record, evidence_kind: "own_data", why_it_matters: "The earlier deadline changes your group's plan.",
    offer: "Want help checking with your group?", unverified: "I couldn’t verify whether your group has already submitted the poster." };
  let researchAttempts = 0, judgmentAttempts = 0;
  const deps = { ...real, now: () => now, ownerActive: () => false, allowanceUsedPercent: async () => 0,
    ownerModel: async () => "Design Methods student working on a group poster.", signals: async () => [],
    scout: async () => ({ candidates: [] }),
    research: async (_user, item, owner) => {
      researchAttempts++;
      const answer = live ? await modelTurn(minds.researchPrompt(item, owner, now, [], true),
        "Use this isolated course notice as your read-only source. " + record)
        : minds.FINDING_OPEN + JSON.stringify(fixture) + minds.FINDING_CLOSE;
      return minds.parseResearch(answer);
    },
    ...(!live && { judge: async () => ++judgmentAttempts === 1 ? null : ({ specific: 2, fresh: 2, actionable: 2, sourced: 2, timely: 2 }),
      compose: async (_user, item, finding) => minds.initiativeMessageNote(item, finding).fallback }),
  };
  let fourth = await runInitiativePass(1, deps);
  for (let retry = 0; retry < 2 && ["research_incomplete", "judgment_incomplete"].includes(fourth.reason); retry++) {
    t.diagnostic("Retrying " + fourth.reason + " on the next initiative tick.");
    assert.equal(sent.length, 3);
    now.setTime(now.getTime() + TICK_INTERVAL_MS);
    fourth = await runInitiativePass(1, deps);
  }
  assert.equal(fourth.outcome, "raised", JSON.stringify({ reason: fourth.reason, trace: fourth.trace, models }));
  if (!live) assert.equal(researchAttempts, 1, "an interrupted judgment must reuse the saved finding and its uncertainty");
  assert.equal(store.sentSince(1, today.getTime()), 4);
  const gap = store.finding(fourth.finding.id).unverified;
  assert.match(gap, /submi|receipt|turn(ed)? in/i);
  assert.ok(fourth.message.toLowerCase().includes(gap.toLowerCase()), fourth.message);
  assert.match(fourth.message, /noon|12[: .]?00/i);
  assert.equal(sent.length, 4);
  assert.equal(sent[3].chat_id, "123");
  assert.ok(sent[3].text.toLowerCase().includes(gap.toLowerCase()));
  await real.send(1, fourth.message, fourth.finding.id);
  assert.equal(sent.length, 4);
  const rows = db.prepare("SELECT conversation_id, content FROM conversation_message_reads WHERE json_extract(metadata,'$.initiativeFindingId')=?").all(fourth.finding.id);
  assert.deepEqual(rows, [{ conversation_id: ensurePrimaryConversation(1).id, content: fourth.message }]);
  if (live) {
    assert.ok(models.length >= 2 && models.every(x => x === live.model), JSON.stringify(models));
    t.diagnostic(JSON.stringify({ port: new URL(live.baseUrl).port, models, message: fourth.message }));
  }
});

test("Telegram voice reaches Bread with a transcript, and a failed start settles the desktop reply", { timeout: 120_000 }, async t => {
  const { models } = transport(t, { failFirstModelRequest: true });
  const { botTurnPersona } = await import("../src/lib/bots/team.ts");
  const { botsStore } = await import("../src/lib/bots/server.ts");
  const { normalizeInbound } = await import("../src/lib/telegram/gateway.ts");
  const store = botsStore();
  // Reproduce a gateway that already loaded a store without the new instance method.
  Object.defineProperty(store, "mentionContext", { value: undefined, configurable: true });
  t.after(() => { delete store.mentionContext; });
  const utterance = "What is six times seven? Answer in digits.";
  const chat = ensurePrimaryConversation(1);
  const { createRuntimeSession } = await import("../src/lib/hermes/runtime-store.ts");
  const { beginRuntimeRun, finishRuntimeRun } = await import("../src/lib/hermes/run-store.ts");
  const session = createRuntimeSession({ conversationId: chat.id, surface: "dashboard_terminal", userId: 1, chatSessionId: null,
    agentName: "breadboard", clusterId: null, gardenId: null, pageSlug: null, workspaceKey: "test",
    activeDirectory: root, filesystemMode: "restricted", externalSessionId: "test-voice", liveSessionId: "test-voice" });
  let run;
  const marker = "?voice-turn-regression";
  globalThis.breadVoiceDispatch = async input => {
    assert.equal(input.attachments[0].type, "audio");
    assert.equal(input.attachments[1].text, utterance);
    reserveConversationTurn({ conversation: input.conversation, clientMessageId: input.clientMessageId, surface: input.surface, content: input.text });
    if (input.clientMessageId.endsWith(":72")) throw new TypeError("setup failed after reservation");
    if (input.clientMessageId.endsWith(":73")) {
      run = beginRuntimeRun({ runtimeSessionId: session.id, instruction: input.text, dispatch: { clientMessageId: input.clientMessageId } });
      throw new Error("transport failed after dispatch");
    }
    const persona = botTurnPersona({ userId: 1, conversationPublicId: input.conversation.public_id, text: input.text });
    assert.equal(input.text, utterance);
    const reply = live ? await modelTurn(persona, input.text) : "42";
    completeAssistantMessage({ conversationId: input.conversation.id, clientMessageId: input.clientMessageId, content: reply });
    return { accepted: true };
  };
  const seams = new Map([
    ["../agent-runtime/wake.ts", "export const wakeAgentRuntime = async () => {};"],
    ["../hermes/session-service.ts", `export const resolveConversationRuntime = async () => ({row:{id:${session.id}}}), authorizeRuntimeReference = () => ({});`],
    ["../hermes/event-stream.ts", "export const startSessionEventPump = () => {};"],
    ["../conversations/turn-service.ts", "export const startConversationTurn = globalThis.breadVoiceDispatch;"],
  ]);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith(marker) && specifier === "../messaging-attachments/prepare.ts") {
      return { url: new URL(specifier + marker, context.parentURL).href, shortCircuit: true };
    }
    const code = context.parentURL?.endsWith(marker) && (specifier === "./transcription.ts"
      ? "export const transcribeMessagingVoice = async () => " + JSON.stringify(utterance) + ";" : seams.get(specifier));
    return code ? { url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true } : next(specifier, context);
  } });
  t.after(() => { hooks.deregister(); delete globalThis.breadVoiceDispatch; });
  const { routeTelegramMessage } = await import("../src/lib/telegram/inbound.ts" + marker);
  for (const id of [71, 72, 73]) {
    const message = normalizeInbound({ message: { message_id: id, chat: { id: 123, type: "private" }, from: { id: 123 },
      voice: { file_id: "fixture-voice", mime_type: "audio/ogg", file_size: 11 } } });
    const result = await routeTelegramMessage(message, { store: tg, isOwnerChat: () => true });
    const key = "telegram-" + message.messageId;
    assert.equal(getConversationMessageByClientId(chat.id, key, "user")?.content, utterance, JSON.stringify(result));
    const row = getConversationMessageByClientId(chat.id, key, "assistant");
    if (id === 73) {
      assert.equal(row.status, "pending");
      assert.deepEqual(result.lateReply, { conversationId: chat.id, clientMessageId: key });
      completeAssistantMessage({ conversationId: chat.id, clientMessageId: key, content: "42" });
      finishRuntimeRun(run.id, "completed");
      continue;
    }
    const failStart = id === 72;
    assert.equal(row.status, failStart ? "failed" : "complete");
    assert.equal(row.content, result.reply);
    assert.equal(result.status, failStart ? "failed" : "replied");
    if (failStart) assert.match(result.reply, /resend|retry/i);
    else assert.match(result.reply, /42/);
  }
  if (live) { assert.deepEqual(models, [live.model]); t.diagnostic("Voice reply served by " + live.model + " on " + new URL(live.baseUrl).port); }
});
