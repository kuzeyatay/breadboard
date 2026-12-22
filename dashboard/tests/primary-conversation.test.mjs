import assert from "node:assert/strict";
import "./helpers/dashboard-node-imports.mjs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { WebSocketServer } from "ws";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bread-primary-"));
process.env.BREADBOARD_DATA_DIR = root;
process.env.HERMES_HOME = path.join(root, "hermes");
process.env.RECALL_DATA_DIR = path.join(root, "recall");
process.env.RECALL_BASE_URL = "http://127.0.0.1:1";
process.env.BREADBOARD_TELEGRAM_BOT_TOKEN = "12345:isolated-test-token";
const { default: db } = await import("../src/lib/db.ts");
const { primaryPhoneTarget } = await import("../src/lib/messaging/primary-target.ts");
const { ensurePrimaryConversation } = await import("../src/lib/conversations/primary.ts");
const { deliverPrimaryTurn } = await import("../src/lib/conversations/primary-mirror.ts");
const { recordAttendance } = await import("../src/lib/messaging-notifications/presence.ts");
const { createConversation, reserveConversationTurn, completeAssistantMessage, renameConversation, updateConversation } = await import("../src/lib/conversations/store.ts");
const { applyGeneratedConversationTitle } = await import("../src/lib/conversations/title-service.ts");
const { recordDeliveredOwnerMessage } = await import("../src/lib/hermes/messaging-service.ts");
const { getTelegramStore } = await import("../src/lib/telegram/instance.ts");
const { getWhatsAppStore } = await import("../src/lib/whatsapp/instance.ts");
after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

test("Bread adopts the existing owner chat and mirrors desktop turns once to linked private phones", async () => {
  db.exec("INSERT INTO users(id,username,email,password_hash) VALUES(1,'alice','a@example.test','x'),(2,'bob','b@example.test','x')");
  const tg = getTelegramStore(), wa = getWhatsAppStore();
  tg.claimOwner(1);
  tg.recordBot({ id: "77", username: "test_bot", name: "Test" });
  tg.updateSettings({ allowedUsers: ["123"] });
  tg.upsertChat({ chatId: "123", userId: 1, contactLabel: "Alice", contactHandle: "alice", isGroup: false });
  const old = createConversation({ userId: 1, title: "Telegram", originLabel: "Telegram" });
  tg.bindConversation("123", old.id);
  const primary = ensurePrimaryConversation(1);
  assert.equal(primary.public_id, old.public_id);
  assert.equal(primary.title, "Bread");
  assert.equal(primary.origin_label, "Primary");
  assert.equal(ensurePrimaryConversation(1).id, old.id);
  assert.notEqual(ensurePrimaryConversation(2).id, old.id);
  assert.throws(() => renameConversation(primary, "New title"), { code: "primary_chat" });
  assert.throws(() => renameConversation(old, "Old tab rename"), { code: "primary_chat" });
  assert.throws(() => updateConversation(primary, { title: "New title" }), { code: "primary_chat" });
  assert.equal(applyGeneratedConversationTitle({ conversationId: primary.id, expectedTitle: "Bread", generatedTitle: "Changed" }), null);
  wa.claimOwner(1);
  wa.recordLink({ number: "31600001234", name: "Alice" });
  const waId = "31600001234@s.whatsapp.net";
  const saved = await recordDeliveredOwnerMessage({ channel: "whatsapp", userId: 1, target: { chatId: waId, label: "Alice" }, text: "Your seminar starts in 15 minutes.", kind: "reminder" });
  assert.equal(saved.id, primary.id);
  assert.equal(wa.getChat(waId).conversation_id, primary.id);
  const event = { userId: 1, kind: "notification", metadata: { phoneEventKey: "notice:test", noticeChatTitle: "Proof" } };
  await recordDeliveredOwnerMessage({ ...event, target: { chatId: "123", label: "Alice" }, channel: "telegram", text: "The proof needs a citation." });
  await recordDeliveredOwnerMessage({ ...event, target: { chatId: waId, label: "Alice" }, channel: "whatsapp", text: "One citation is missing in the proof." });
  assert.equal(db.prepare("SELECT count(*) FROM conversation_messages WHERE conversation_id=? AND json_extract(metadata,'$.phoneEventKey')='notice:test'").pluck().get(primary.id), 1);

  const turn = { conversation: primary, surface: "dashboard_terminal", clientMessageId: "desktop-01", content: "Where is my seminar?" };
  reserveConversationTurn(turn);
  reserveConversationTurn(turn);
  completeAssistantMessage({ conversationId: primary.id, clientMessageId: turn.clientMessageId, content: "Room 12." });
  reserveConversationTurn({ ...turn, clientMessageId: "telegram-123:1", content: "Thanks!" });
  completeAssistantMessage({ conversationId: primary.id, clientMessageId: "telegram-123:1", content: "You're welcome." });
  for (const [channel, recipient] of [["telegram", "123"], ["whatsapp", waId]]) {
    const sent = [];
    const send = async (target, text) => { assert.equal(target, recipient); sent.push(text); };
    await Promise.all([deliverPrimaryTurn(db, 1, channel, send), deliverPrimaryTurn(db, 1, channel, send)]);
    await deliverPrimaryTurn(db, 1, channel, send);
    await deliverPrimaryTurn(db, 1, channel, send);
    assert.deepEqual(sent, ["You wrote on your PC:\nWhere is my seminar?", "Room 12."]);
  }
  const task = { ...turn, clientMessageId: "desktop-lookup", content: "Could you check Canvas for my assignment deadline?" };
  const receipt = "I’ll check Canvas for the due date.";
  const { userMessage, assistantMessage } = reserveConversationTurn(task);
  assert.equal(assistantMessage.order_index, userMessage.order_index + 2);
  assert.equal(assistantMessage.status, "pending");
  assert.equal(reserveConversationTurn(task).isNew, false);
  const read = () => db.prepare("SELECT content FROM conversation_messages WHERE conversation_id=? AND order_index>=? ORDER BY order_index")
    .pluck().all(primary.id, userMessage.order_index);
  assert.deepEqual(read(), [task.content, receipt, ""]);
  const notices = await import("../src/lib/chat-notifications/store.ts");
  assert.ok(!notices.listRecentChatNotifications(db, 1).some(note => note.response === receipt));
  const sentByChannel = new Map();
  for (const channel of ["telegram", "whatsapp"]) {
    const sent = [];
    for (let i=0; i<3; i++) await deliverPrimaryTurn(db, 1, channel, async (_target, message) => { sent.push(message); });
    assert.deepEqual(sent, ["You wrote on your PC:\n" + task.content, receipt]);
    sentByChannel.set(channel, sent);
  }
  completeAssistantMessage({ conversationId: primary.id, clientMessageId: task.clientMessageId, content: "The assignment is due Friday at noon." });
  assert.deepEqual(read(), [task.content, receipt, "The assignment is due Friday at noon."]);
  for (const [channel, sent] of sentByChannel) {
    for (let i=0; i<2; i++) await deliverPrimaryTurn(db, 1, channel, async (_target, message) => { sent.push(message); });
    assert.deepEqual(sent.slice(2), ["The assignment is due Friday at noon."]);
  }
  // Don't text a desktop echo or receipt. The pending final answer still
  // belongs to the owner if they leave the desktop while Bread is working.
  recordAttendance(db, 1);
  const active = { ...task, clientMessageId: "desktop-while-active" };
  reserveConversationTurn(active);
  for (const channel of ["telegram","whatsapp"]) {
    for (let i=0; i<3; i++) await deliverPrimaryTurn(db, 1, channel, async () => assert.fail("active mirror"));
  }
  recordAttendance(db, 1, Date.now() - 20_000);
  completeAssistantMessage({ conversationId:primary.id,clientMessageId:active.clientMessageId,content:"Here’s the final answer." });
  for (const channel of ["telegram","whatsapp"]) {
    const sent = [];
    for (let i=0; i<3; i++) await deliverPrimaryTurn(db,1,channel,async (_,text) => sent.push(text));
    assert.deepEqual(sent,["Here’s the final answer."]);
  }
  // A just-finished answer survives the idle lease. The desktop can still
  // acknowledge it before another gateway runs.
  recordAttendance(db,1);
  const newer = reserveConversationTurn({ ...turn, clientMessageId: "desktop-fast" });
  completeAssistantMessage({ conversationId:primary.id,clientMessageId:"desktop-fast",content:"Quick result." });
  for (const channel of ["telegram","whatsapp"]) {
    for (let i=0; i<4; i++) await deliverPrimaryTurn(db,1,channel,async () => assert.fail("desktop active"));
  }
  recordAttendance(db,1,Date.now()-20_000);
  const quick=[];
  await deliverPrimaryTurn(db,1,"telegram",async (_,text)=>quick.push(text));
  assert.deepEqual(quick,["Quick result."]);
  db.prepare("INSERT INTO chat_notification_dismissals(user_id,message_id) VALUES(1,?)").run(newer.assistantMessage.id);
  await deliverPrimaryTurn(db,1,"whatsapp",async ()=>assert.fail("already read"));
  const ordinary = createConversation({ userId: 1, title: "Another chat" });
  const other = reserveConversationTurn({ ...task, conversation: ordinary });
  assert.equal(other.assistantMessage.order_index, other.userMessage.order_index + 1);
  reserveConversationTurn({ ...turn, clientMessageId: "desktop-02" });
  tg.updateSettings({ allowedUsers: ["*"] });
  assert.equal(primaryPhoneTarget(1, "telegram"), null);
  await deliverPrimaryTurn(db, 1, "telegram", () => assert.fail("destination changed"));
  completeAssistantMessage({ conversationId: primary.id, clientMessageId: "desktop-02", content: "Room 12." });
});

test("Bread only acknowledges substantial requests and keeps quoted text out of receipts", async () => {
  const { primaryAcknowledgment } = await import("../src/lib/conversations/primary-acknowledgment.ts");
  const receipt = (text, id = "desktop-check", metadata) => primaryAcknowledgment(text, id, metadata);
  for (const text of ["thanks!", "Yes, that’s right.", "What is 2 + 2?", "Check if 2+2=4", "What is Canvas?", "What does web search mean?", "/new", "Remind me to check Canvas at 4"]) {
    assert.equal(receipt(text), null, text);
  }
  for (const text of ["Search the web for a second opinion.", "Review the attached contract", "Compare these spreadsheets", "What is the current exchange rate?", "Please fix the failing build."]) {
    assert.ok(receipt(text), text);
  }
  assert.equal(receipt("Check my inbox for the message from confidential-person"), "I’ll look through your mail.");
  assert.equal(receipt("Search my inbox for the Canvas email"), "I’ll look through your mail.");
  assert.equal(receipt("Look through my recent Recall activity"), "I’ll look through your recent activity.");
  assert.equal(receipt("Check my inbox", "schedule-123"), null);
  assert.equal(receipt("Check my inbox", "desktop-check", { internalAgentContinuation: true }), null);
});

test("incoming Telegram and WhatsApp requests acknowledge before a cold agent starts, then give its answer", async t => {
  const marker = "?primary-ack-test";
  const events = [];
  let release, started;
  const seams = {
    wake: async () => { events.push("wake"); started(); await new Promise(resolve => { release = resolve; }); },
    turn: async input => {
      events.push("turn");
      reserveConversationTurn({ conversation: input.conversation, surface: input.surface, content: input.text,
        clientMessageId: input.clientMessageId, metadata: { deliveryChannel: input.surfaceContext.deliveryChannel } });
      completeAssistantMessage({ conversationId: input.conversation.id, clientMessageId: input.clientMessageId, content: "The report is due Friday." });
      return { accepted: true };
    },
  };
  const fixtures = new Map([
    ["../agent-runtime/wake.ts", "export const wakeAgentRuntime = globalThis.primaryReceiptTest.wake;"],
    ["../hermes/session-service.ts", "export const resolveConversationRuntime = async () => ({}), authorizeRuntimeReference = () => ({});"],
    ["../hermes/event-stream.ts", "export const startSessionEventPump = () => {};"],
    ["../conversations/turn-service.ts", "export const startConversationTurn = globalThis.primaryReceiptTest.turn;"],
  ]);
  globalThis.primaryReceiptTest = seams;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith(marker) && fixtures.has(specifier)) return {
      url: "data:text/javascript," + encodeURIComponent(fixtures.get(specifier)), shortCircuit: true,
    };
    return next(specifier, context);
  } });
  t.after(() => { hooks.deregister(); delete globalThis.primaryReceiptTest; });
  const savedToken = process.env.HERMES_DASHBOARD_SESSION_TOKEN;
  process.env.HERMES_DASHBOARD_SESSION_TOKEN = "isolated-hermes-token";
  t.after(() => { if (savedToken === undefined) delete process.env.HERMES_DASHBOARD_SESSION_TOKEN; else process.env.HERMES_DASHBOARD_SESSION_TOKEN = savedToken; });
  const { routeTelegramMessage } = await import("../src/lib/telegram/inbound.ts" + marker);
  const { routeWhatsAppMessage } = await import("../src/lib/whatsapp/inbound.ts" + marker);
  const tg = getTelegramStore(), wa = getWhatsAppStore();
  db.exec("INSERT OR IGNORE INTO users(id,username,email,password_hash) VALUES(1,'alice','a@example.test','x')");
  tg.claimOwner(1);
  tg.recordBot({ id: "77", username: "test_bot", name: "Test" });
  wa.claimOwner(1);
  wa.recordLink({ number: "31600001234", name: "Alice" });
  tg.updateSettings({ allowedUsers: ["123"] });
  const text = "Please search the web for the new deadline.";
  for (const [channel, route, store, chatId] of [
    ["telegram", routeTelegramMessage, tg, "123"], ["whatsapp", routeWhatsAppMessage, wa, "31600001234@s.whatsapp.net"],
  ]) {
    events.length = 0;
    const warming = new Promise(resolve => { started = resolve; });
    const result = route({ chatId, senderId: chatId, body: text, messageId: channel + "-work", isGroup: false, hasMedia: false },
      { store, acknowledge: async message => { events.push(message); } });
    await Promise.race([warming, result.then(value => { throw new Error("Turn ended before wake: " + JSON.stringify(value)); })]);
    assert.deepEqual(events, ["I’ll look that up and check what I find.", "wake"]);
    release();
    assert.equal((await result).reply, "The report is due Friday.");
    assert.deepEqual(events.slice(2), ["turn"]);
  }
});

test("a scheduled Recall-only lead reaches the owner's Bread chat through the Telegram Bot API", async t => {
  const { initiativeDeps } = await import("../src/lib/initiative/runtime.ts");
  const { runInitiativePass } = await import("../src/lib/initiative/engine.ts");
  const { recentRecallSignals } = await import("../src/lib/initiative/recall.ts");
  const { ensureActivityMemorySchema } = await import("../src/lib/recall/activity-memory.ts");
  const { updateRecallSettings } = await import("../src/lib/recall/settings.ts");
  const { createScheduledHandoff, requestScheduledHandoff } = await import("../src/lib/runtime-v2/scheduled-handoff.ts");
  const real = initiativeDeps();
  db.exec("INSERT OR IGNORE INTO users(id,username,email,password_hash) VALUES(1,'alice','a@example.test','x')");
  const tg = getTelegramStore();
  tg.claimOwner(1);
  tg.recordBot({ id: "77", username: "test_bot", name: "Test" });
  tg.updateSettings({ allowedUsers: ["123"] });
  tg.upsertChat({ chatId: "123", userId: 1, contactLabel: "Alice", contactHandle: "alice", isGroup: false });
  const now = new Date();
  const stamp = now.toISOString().slice(0, 19).replace("T", " ");
  ensureActivityMemorySchema(db);
  const insert = db.prepare("INSERT INTO activity_memory_segments(user_id,started_at,ended_at,app,window,text) VALUES(1,?,?,?,?,?)");
  insert.run(stamp, stamp, "Excel", "expenses.xlsx", "December reconciliation: cell E12 shows #REF! after the Rates sheet was renamed.");
  insert.run(stamp, stamp, "PrivateApp", "Private notes", "An excluded screen.");
  updateRecallSettings(1, { excludedWindows: ["PrivateApp"], agentAccess: false });
  assert.deepEqual(recentRecallSignals(1), []);
  updateRecallSettings(1, { agentAccess: true });
  const signals = recentRecallSignals(1);
  assert.deepEqual(signals.map(signal => signal.title), ["Excel — expenses.xlsx"]);
  const sent = [];
  const server = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    sent.push({ path: req.url, body: JSON.parse(data) });
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"result":{"message_id":1}}');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  process.env.BREADBOARD_TELEGRAM_API_BASE = `http://127.0.0.1:${server.address().port}`;
  real.store.updateSettings(1, { mode: "on", quietStart: "00:00", quietEnd: "00:00", sources: { web: false } });
  const deps = {
    ...real, now: () => now, ownerActive: () => false, allowanceUsedPercent: async () => 1,
    signals: async () => signals, ownerModel: async () => "Local workbook reconciliation.",
    editSuggestion: async (_, {finding}) => finding,
    scout: async (_id, input) => {
      assert.match(input.newSignals[0].summary, /cell E12/);
      return { candidates: [{ key: "expenses-e12", title: "Expenses workbook", question: "Which cell showed a reference error?", sourceQuote: input.newSignals[0].summary }] };
    },
    research: async (_id, item) => ({ worthTelling: true, claim: "E12 showed #REF! in expenses.xlsx.", evidence: item.sourceQuote,
      sourceUrls: [], ownData: true, whyItMatters: "The total uses this cell.", offer: "Want help tracing the reference?", expiresAt: null, raw: item.sourceQuote }),
    // Six points: a confirmed, useful intermediate observation.
    judge: async () => ({ specific: 2, fresh: 1, sourced: 2, timely: 1, actionable: 0 }),
    compose: async (_id, _item, finding) => finding.claim + " " + finding.offer,
  };
  const env = { BREADBOARD_INTERNAL_URL: "http://127.0.0.1:12345", BREADBOARD_HERMES_TOOL_SECRET: "isolated-test" };
  const handle = createScheduledHandoff("initiative", () => runInitiativePass(1, deps), env);
  const result = await requestScheduledHandoff("initiative", 5000, env, (url, init) => handle(new Request(url, init)));
  assert.equal(result.outcome, "raised", JSON.stringify(result));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, "/bot12345:isolated-test-token/sendMessage");
  assert.equal(sent[0].body.chat_id, "123");
  assert.match(sent[0].body.text, /E12/);
  const primary = ensurePrimaryConversation(1);
  const message = db.prepare("SELECT content FROM conversation_messages WHERE conversation_id=? AND json_extract(metadata,'$.initiativeFindingId')=?").get(primary.id, result.finding.id);
  assert.equal(message.content, result.message);
  const nextStamp = minutes => new Date(now.getTime() + minutes * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const fixed = "E12 has been repaired. All totals reconcile and the workbook is signed off.";
  insert.run(nextStamp(1), nextStamp(1), "Excel", "expenses.xlsx", fixed);
  const later = minutes => recentRecallSignals(1, new Date(now.getTime() + minutes * 60_000))[0];
  const repaired = later(2);
  assert.notEqual(repaired.id, signals[0].id);
  assert.match(repaired.summary, /Latest observation: E12 has been repaired[\s\S]*Earlier in this window:.*#REF!/);
  insert.run(nextStamp(3), nextStamp(3), "Excel", "expenses.xlsx", fixed);
  assert.equal(later(4).id, repaired.id);
});

test("a desktop-only owner receives one suggestion in Bread and another owner receives none", async () => {
  const { initiativeDeps } = await import("../src/lib/initiative/runtime.ts");
  db.exec("INSERT INTO users(id,username,email,password_hash) VALUES(32,'desktop32','32@example.test','x')");
  const deps = initiativeDeps();
  assert.equal(deps.telegramReady(32), false);
  deps.store.updateSettings(32, { mode: "on" });
  assert.equal(deps.telegramReady(32), true);
  const text = "Your draft workbook still has an unresolved reference in E12.";
  await deps.send(32, text, 820);
  await deps.send(32, text, 820);
  const rows = db.prepare("SELECT c.user_id, c.origin_label FROM conversations c JOIN conversation_messages m ON m.conversation_id=c.id WHERE m.content=?").all(text);
  assert.deepEqual(rows, [{ user_id: 32, origin_label: "Primary" }]);
});

test("a reply in Bread resumes the waiting source task over the Hermes transport", { timeout: 15000 }, async t => {
  const { createRuntimeSession } = await import("../src/lib/hermes/runtime-store.ts");
  const { beginRuntimeRun } = await import("../src/lib/hermes/run-store.ts");
  const { recordQuestionNotification, isQuestionResolved, listPendingQuestionNotifications } = await import("../src/lib/chat-notifications/questions.ts");
  const { appendConversationAssistantMessage } = await import("../src/lib/conversations/store.ts");
  const { ownerEventMessageId } = await import("../src/lib/messaging/event-id.ts");
  const { answerPrimaryQuestion } = await import("../src/lib/conversations/primary-questions.ts");
  const { getAgentRuntime } = await import("../src/lib/agent-runtime/runtime.ts");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise(resolve => server.once("listening", resolve));
  process.env.HERMES_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  const received = [];
  server.on("connection", socket => socket.on("message", data => {
    const { id, method, params } = JSON.parse(data.toString());
    if (method === "clarify.respond") received.push(params);
    socket.send(JSON.stringify({ jsonrpc: "2.0", id, result: { status: "answered" } }));
  }));
  t.after(() => { getAgentRuntime().dispose(); for (const socket of server.clients) socket.terminate(); server.close(); });
  db.exec("INSERT INTO users(id,username,email,password_hash) VALUES(31,'case31','31@example.test','x')");
  const primary = ensurePrimaryConversation(31);
  const source = createConversation({ userId: 31, title: "Adaptive filter proof" });
  const surface = "dashboard_terminal";
  reserveConversationTurn({ conversation: source, clientMessageId: "proof-turn", surface, content: "Check the derivation." });
  const session = createRuntimeSession({ conversationId: source.id, surface, userId: 31, chatSessionId: null,
    agentName: "breadboard", clusterId: null, gardenId: null, pageSlug: null, workspaceKey: "test",
    activeDirectory: root, filesystemMode: "restricted", externalSessionId: "proof-stored", liveSessionId: "proof-live" });
  const run = beginRuntimeRun({ runtimeSessionId: session.id, instruction: "Check the derivation.", dispatch: { clientMessageId: "proof-turn" } });
  recordQuestionNotification(db, { runtimeSessionId: session.id, runId: run.id, requestId: "matrix-R", question: "Where is R introduced?", choices: [] });
  const notice = listPendingQuestionNotifications(db, 31)[0];
  const ask = { userId: 31, conversationId: primary.id, clientMessageId: "answer-turn", noticeId: notice.id };
  appendConversationAssistantMessage({ conversation: primary, surface, clientMessageId: ownerEventMessageId(`notice:${notice.id}`),
    content: 'In "Adaptive filter proof", where is R introduced?', metadata: { noticeKind: "chat_question" } });
  const second = createConversation({ userId: 31, title: "Budget review" });
  const otherSession = createRuntimeSession({ conversationId: second.id, surface, userId: 31, chatSessionId: null,
    agentName: "breadboard", clusterId: null, gardenId: null, pageSlug: null, workspaceKey: "test",
    activeDirectory: root, filesystemMode: "restricted", externalSessionId: "budget-stored", liveSessionId: "budget-live" });
  const otherRun = beginRuntimeRun({ runtimeSessionId: otherSession.id, instruction: "Review expenses.", dispatch: { clientMessageId: "budget-turn" } });
  recordQuestionNotification(db, { runtimeSessionId: otherSession.id, runId: otherRun.id, requestId: "budget-page", question: "Which page has the totals?", choices: [] });
  const budgetNotice = listPendingQuestionNotifications(db, 31).find(row => row.id !== notice.id);
  appendConversationAssistantMessage({ conversation: primary, surface, clientMessageId: ownerEventMessageId(`notice:${budgetNotice.id}`),
    content: 'For "Budget review", which page has the totals?', metadata: { noticeKind: "chat_question" } });
  reserveConversationTurn({ conversation: primary, clientMessageId: "ambiguous-answer", surface, content: "Page 3." });
  await assert.rejects(answerPrimaryQuestion({ ...ask, clientMessageId: "ambiguous-answer" }), { code: "question_ambiguous" });
  assert.deepEqual(received, []);
  completeAssistantMessage({ conversationId: primary.id, clientMessageId: "ambiguous-answer", content: "Do you mean the proof or the budget review?" });
  reserveConversationTurn({ conversation: primary, clientMessageId: ask.clientMessageId, surface, content: "For Adaptive filter proof: Equation 7 on page 3." });
  await assert.rejects(answerPrimaryQuestion({ ...ask, userId: 1 }), { code: "question_not_waiting" });
  await assert.rejects(answerPrimaryQuestion({ ...ask, quote: "Equation 17" }), { code: "owner_quote_required" });
  assert.equal((await answerPrimaryQuestion({ ...ask, quote: "Equation 7 on page 3." })).answered, true);
  assert.deepEqual(received, [{ session_id: "proof-live", request_id: "matrix-R", answer: "Equation 7 on page 3." }]);
  assert.equal(isQuestionResolved(db, session.id, "matrix-R"), true);
  assert.equal(db.prepare("SELECT content FROM conversation_messages WHERE conversation_id=? AND client_message_id='clarify:matrix-R'").pluck().get(source.id), "Equation 7 on page 3.");
  await assert.rejects(answerPrimaryQuestion(ask), { code: "question_not_waiting" });
});
