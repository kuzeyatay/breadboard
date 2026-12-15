import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chatStamp, currentGardenWindow, WINDOW_ROWS } from "../src/lib/conversations/garden-chat-window.ts";

async function checkReadingWindow(route, db, store, t) {
  db.prepare("INSERT INTO chat_sessions(id, cluster_id, user_id, title) VALUES (4, 1, 1, 'Long chat')").run();
  const c = store.ensureConversationForLegacyChatSession(4, 1);
  const insert = db.prepare(`INSERT INTO conversation_messages(conversation_id,client_message_id,role,
    surface,content,status,order_index) VALUES (?,?,?,'garden_chat',?,'complete',?)`);
  const mirror = db.prepare(`INSERT INTO chat_messages(session_id,role,content,canonical_message_id,
    order_index,runtime_status) VALUES(4,?,?,?,?,'complete')`);
  db.transaction(() => {
    for (let i = 0; i < 256; i++) {
      const role = i % 2 ? "assistant" : "user";
      const content = "Line " + i + " " + "x".repeat(1024);
      const { lastInsertRowid } = insert.run(c.id, "text-" + i, role, content, i);
      mirror.run(role, content, lastInsertRowid, i);
    }
  })();
  const url = "http://localhost/api/chat-sessions?clusterSlug=health&sessionId=4";
  const full = await route.GET(new Request(url));
  const bytes = await full.text();
  const chat = JSON.parse(bytes).sessions[0];
  const record = { version: 1, panel: "chat", thread: "4", anchor: "110." + chat.messages[110].id,
    revision: chatStamp(1, 1, chat.updated_at, chat.latestAssistantVersion, chat.messages.length) };
  const request = async (anchor = record.anchor, revision = record.revision, suffix = "") => {
    const response = await route.GET(new Request(url + "&windowAt=" + anchor + suffix, {
      headers: { "x-breadboard-chat-revision": revision },
    }));
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const body = await response.json();
    assert.equal("sessions" in body, false, "partial rows cannot be confused with a writable transcript");
    return body.window;
  };
  const previous = process.env.NEXT_PUBLIC_BREADBOARD_CHAT_WINDOW;
  try {
    delete process.env.NEXT_PUBLIC_BREADBOARD_CHAT_WINDOW;
    assert.equal(await request(), null);
    process.env.NEXT_PUBLIC_BREADBOARD_CHAT_WINDOW = "1";
    const value = await request();
    assert.equal(value?.rows.length, WINDOW_ROWS);
    assert.equal(value.first, 109);
    assert.equal(value.total, 256);
    assert.equal(value.rows[1].content, chat.messages[110].content);
    assert.equal(JSON.stringify(value).includes("Line 12 "), false);
    const sliceBytes = Buffer.byteLength(JSON.stringify({ window: value }));
    const fullBytes = Buffer.byteLength(bytes);
    assert.ok(sliceBytes < fullBytes / 10);
    t.diagnostic(`Initial read-only response for 12 of 256 rows was ${sliceBytes} bytes. Full response was ${fullBytes} bytes.`);
    assert.equal(currentGardenWindow(value, record, 1, 1, chat), value);
    for (const change of [{ active: true }, { archived: true }, { temporary: true }, { isOwn: false },
      { updated_at: "changed" }, { latestAssistantVersion: "changed" }, { conversationId: "other" }]) {
      assert.equal(currentGardenWindow(value, record, 1, 1, { ...chat, ...change }), null);
    }
    assert.equal(currentGardenWindow(value, record, 2, 1, chat), null);
    assert.equal(currentGardenWindow(value, record, 1, 2, chat), null);
    assert.equal(currentGardenWindow({ ...value, rows: value.rows.slice(1) }, record, 1, 1, chat), null);
    assert.equal((await request("end." + chat.messages.at(-1).id)).first, 256 - WINDOW_ROWS);
    assert.equal((await request("0." + chat.messages[0].id)).first, 0);
    for (const at of ["110", "end.msg_0", "111." + chat.messages[110].id,
      "256." + chat.messages[0].id, "end." + chat.messages[1].id]) assert.equal(await request(at), null);
    assert.equal(await request(record.anchor, "wrong-revision"), null);
    for (const suffix of ["&summary=1","&includePublicChats=1","&historySurface=assistant"])
      assert.equal(await request(record.anchor, record.revision, suffix), null);
    const mutations = [
      "INSERT INTO users (id, username, email, password_hash) VALUES (9, 'peer', 'peer@example.test', 'x'); UPDATE chat_sessions SET user_id = 9 WHERE id = 4",
      "INSERT INTO users (id, username, email, password_hash) VALUES (9, 'peer', 'peer@example.test', 'x'); UPDATE conversations SET user_id = 9 WHERE legacy_chat_session_id = 4",
      "UPDATE clusters SET visibility = 'public' WHERE id = 1",
      "UPDATE conversations SET temporary = 1 WHERE legacy_chat_session_id = 4",
      "UPDATE conversations SET archived_at = 'now' WHERE legacy_chat_session_id = 4",
      "UPDATE chat_sessions SET page_key = 'other' WHERE id = 4",
      "UPDATE chat_messages SET tool_calls = '{\"internalAgentContinuation\":true}' WHERE session_id = 4 AND order_index = 110",
      "UPDATE chat_messages SET content = 'new' WHERE session_id = 4 AND order_index = 110",
      "UPDATE chat_messages SET order_index = 114 WHERE session_id = 4 AND order_index = 115",
      "UPDATE chat_messages SET order_index = 120 WHERE session_id = 4 AND order_index = 121",
      "UPDATE chat_messages SET order_index = 109 WHERE session_id = 4 AND order_index = 108",
      "UPDATE chat_messages SET content = '~~~image-results' WHERE session_id = 4 AND order_index = 114; UPDATE conversation_messages SET content = '~~~image-results' WHERE client_message_id = 'text-114'",
      "UPDATE conversation_messages SET status = 'pending' WHERE client_message_id = 'text-2'",
      "INSERT INTO garden_response_branches VALUES (4, 'b', '{}')",
    ];
    for (const sql of mutations) {
      db.exec("SAVEPOINT change");
      try {
        db.exec(sql);
        assert.equal(await request(), null, sql);
      } finally { db.exec("ROLLBACK TO change; RELEASE change"); }
    }
    assert.equal((await request()).rows.length, WINDOW_ROWS);
    if (process.env.BREADBOARD_QA_GARDEN_TIMINGS) {
      const { timeGardenReads } = await import("./helpers/garden-route-timing.mjs");
      await timeGardenReads(route, db, url, process.env.BREADBOARD_QA_GARDEN_TIMINGS);
    }
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_BREADBOARD_CHAT_WINDOW;
    else process.env.NEXT_PUBLIC_BREADBOARD_CHAT_WINDOW = previous;
  }
}

async function checkPreparedReads(route, db, store, observed) {
  const { flushConversationReads } = await import("../src/lib/storage/chat-payloads.ts");
  db.prepare("INSERT INTO chat_sessions(id, cluster_id, user_id, title) VALUES (5, 1, 1, 'Plain')").run();
  const { id } = store.ensureConversationForLegacyChatSession(5, 1);
  for (const [index, role, content] of [[0, "user", "/help"], [1, "assistant", "Here is the answer."]]) {
    const metadata = role === "user" ? null : '{"responseDurationMs":1200}';
    const { lastInsertRowid } = db.prepare(`INSERT INTO conversation_messages(conversation_id, client_message_id,
      role, surface, content, status, order_index, metadata) VALUES (?, 'plain-message', ?, 'garden_chat', ?, 'complete', ?, ?)`)
      .run(id, role, content, index, metadata);
    db.prepare(`INSERT INTO chat_messages(session_id, role, content, canonical_message_id, order_index, runtime_status, tool_calls)
      VALUES(5, ?, ?, ?, ?, 'complete', ?)`).run(role, content, lastInsertRowid, index, metadata);
  }
  const url = "http://localhost/api/chat-sessions?clusterSlug=health";
  const prepare = async (parameters = "sessionId=5&prepareTranscript=1") => {
    db.pragma("query_only = ON");
    try {
      const response = await route.GET(new Request(url + "&" + parameters));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      return (await response.json()).sessions;
    } finally { db.pragma("query_only = OFF"); }
  };
  flushConversationReads(db);
  const before = db.prepare("SELECT total_changes() AS writes").get();
  const seen = observed.length;
  const prepared = await prepare();
  assert.equal(prepared[0]?.messages.length, 2);
  for (const params of [
    "sessionId=1&prepareTranscript=1", "sessionId=2&prepareTranscript=1", "sessionId=5&prepareTranscript=0",
    "prepareTranscript=1", "sessionId=5&prepareTranscript=1&summary=1", "sessionId=5&prepareTranscript=1&sessionId=1",
    "sessionId=5&prepareTranscript=1&includePublicChats=1", "sessionId=5&prepareTranscript=1&historySurface=assistant",
  ]) assert.deepEqual(await prepare(params), [], params);
  flushConversationReads(db);
  assert.deepEqual(db.prepare("SELECT total_changes() AS writes").get(), before, "no delayed storage activity writes");
  assert.equal(observed.length, seen, "a prepared read never resumes a worker");
  assert.deepEqual(globalThis.gardenRestoreFixture.handBacks, []);

  const ordinary = await (await route.GET(new Request(url + "&sessionId=5"))).json();
  assert.deepEqual(globalThis.gardenRestoreFixture.handBacks, [id], "the opened chat retains the normal worker check");
  assert.deepEqual(prepared, ordinary.sessions, "use the ordinary complete transcript and revision");
  const mutations = [
    "UPDATE clusters SET visibility = 'public'",
    "INSERT INTO users (id, username, email, password_hash) VALUES (8, 'other', 'other@example.test', 'x'); UPDATE chat_sessions SET user_id = 8 WHERE id = 5",
    "UPDATE conversations SET temporary = 1 WHERE legacy_chat_session_id = 5",
    "UPDATE conversations SET archived_at = 'now' WHERE legacy_chat_session_id = 5",
    "UPDATE chat_sessions SET page_key = 'other' WHERE id = 5",
    "UPDATE chat_messages SET runtime_status = 'pending' WHERE session_id = 5",
    "UPDATE conversation_messages SET status = 'pending' WHERE client_message_id = 'plain-message'",
    "UPDATE conversation_messages SET metadata = '{\"externalAgentOutcome\":\"running\"}' WHERE client_message_id = 'plain-message'",
    "UPDATE conversation_messages SET metadata = '{\"internalAgentContinuation\":true}' WHERE client_message_id = 'plain-message'; UPDATE chat_messages SET tool_calls = '{\"internalAgentContinuation\":true}' WHERE session_id = 5",
    "UPDATE chat_messages SET content = 'different' WHERE session_id = 5",
    "UPDATE chat_messages SET token_usage = zeroblob(8388608) WHERE session_id = 5 AND order_index = 1",
    "UPDATE chat_messages SET order_index = 0 WHERE session_id = 5",
    "INSERT INTO garden_response_branches VALUES (5, 'group', '{}')",
    "INSERT INTO hermes_runtime_sessions(surface,user_id,chat_session_id,agent_name,workspace_key) VALUES('garden_chat',1,5,'worker','test'); INSERT INTO hermes_runs(id,runtime_session_id,instruction,started_at) VALUES('active-test',last_insert_rowid(),'active',datetime('now'))",
  ];
  for (const sql of mutations) {
    db.exec("SAVEPOINT change");
    try {
      db.exec(sql);
      assert.deepEqual(await prepare(), [], sql);
    } finally { db.exec("ROLLBACK TO change; RELEASE change"); }
  }
  assert.deepEqual(await prepare(), prepared);
}

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-chat-restore-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;
// Completing the worker fixtures must not launch unrelated services.
const fixtures = registerHooks({ resolve(specifier, context, next) {
  const stub = {
    "../hooks/chat-completed.ts": "export const fireSuccessfulChatHooks = async () => {}",
    "../generative-ui/interactive-answers.ts": "export const beginInteractiveAnswer = async () => {}, scheduleInteractiveAnswer = async () => {}",
    "../thought-topology/chat-nodes.ts": "export const embedGardenChatAfterAnswer = async () => {}",
  }[specifier];
  return stub ? { url: "data:text/javascript," + encodeURIComponent(stub), shortCircuit: true } : next(specifier, context);
} });
const { default: db } = await import("../src/lib/db.ts");
const store = await import("../src/lib/conversations/store.ts");
const turns = await import("../src/lib/conversations/external-agent-turns.ts");
const { delegatedWorkersForMessage, interruptedDelegationMessage } = await import("../src/lib/hermes/super-agent-activity.ts");

test("Garden history reads bounded owner windows and restores full answers and worker state", async t => {
  const observed = [];
  let terminal = null;
  globalThis.gardenRestoreFixture = { db, store, turns, observed, handBacks: [], getTerminalResult: async () => terminal };
  try {
    db.prepare("INSERT INTO users(id, username, email, password_hash) VALUES (1, 'alice', 'alice@example.test', 'x')").run();
    db.prepare("INSERT INTO clusters(id, slug, name, user_id) VALUES (1, 'health', 'Health', 1)").run();
    db.prepare("INSERT INTO chat_sessions(id, cluster_id, user_id, title) VALUES (1, 1, 1, 'Research')").run();
    const conversation = store.ensureConversationForLegacyChatSession(1, 1);
    const workerId = "agent-launch-research-worker";
    const workerMetadata = {
      internalAgentContinuation: true,
      externalAgent: true,
      delegatedAgentRun: true,
      externalAgentRun: { kind: "max_research", runId: "job_research", query: "Research hypertrophy" },
      externalAgentOutcome: "completed",
      externalAgentResult: "The collected findings.",
    };
    store.reserveConversationTurn({ conversation, clientMessageId: workerId, surface: "garden_chat", content: "Research hypertrophy", metadata: workerMetadata });
    store.completeAssistantMessage({ conversationId: conversation.id, clientMessageId: workerId, content: "", metadata: workerMetadata });
    store.reserveConversationTurn({ conversation, clientMessageId: "research-synthesis", surface: "garden_chat", content: `<!-- agent-launch-result:${workerId} -->\nThe findings.`, metadata: { internalAgentContinuation: true } });
    store.completeAssistantMessage({ conversationId: conversation.id, clientMessageId: "research-synthesis", content: "The full completed research answer.", metadata: { internalAgentContinuation: true } });

    db.prepare("INSERT INTO chat_sessions(id, cluster_id, user_id, title) VALUES (2, 1, 1, 'Interrupted research')").run();
    const interruptedChat = store.ensureConversationForLegacyChatSession(2, 1);
    store.reserveConversationTurn({ conversation: interruptedChat, clientMessageId: "research-request", surface: "garden_chat", content: "Research muscle growth" });
    store.completeAssistantMessage({ conversationId: interruptedChat.id, clientMessageId: "research-request", content: "Research is reviewing the evidence.", metadata: { responseStartedAt: "2026-09-07T05:37:52.492Z", verification: { externalAgents: [{ agentName: "Max Research" }] } } });
    const interruptedWorker = turns.recordExternalAgentTurn({
      conversation: store.getConversationById(interruptedChat.id), clientMessageId: "agent-launch-interrupted", surface: "garden_chat",
      userContent: "Research the evidence", assistantContent: "", delegatedAgentRun: true, internalAgentContinuation: true,
      run: { kind: "max_research", runId: "job_interrupted", query: "Research the evidence" },
    });

    const stubs = {
      "next/server": "export const NextResponse = Response;",
      "next-auth/next": "export const getServerSession = async () => ({ user: { id: '1' } });",
      "@/lib/auth-options": "export const authOptions = {};",
      "@/lib/db": "export default globalThis.gardenRestoreFixture.db;",
      "@/lib/conversations/store": "export const {ensureConversationForLegacyChatSession, failStaleGardenPreDispatchTurns, summarizeConversationMessages} = globalThis.gardenRestoreFixture.store;",
      "../db.ts": "export default globalThis.gardenRestoreFixture.db;",
      "../runtime-v2/outer-agent-conversation.ts": "export const reconcileOuterAgentConversation = async () => 0;",
      "./delegated-hand-back-runner.ts": "export const continueDelegatedHandBack = async id => globalThis.gardenRestoreFixture.handBacks.push(id);",
      "../conversations/external-agent-turns.ts": "export const {finishExternalAgentTurn, reconcileExternalAgentTerminalTiming, findExternalAgentAssistantMessage, attachExternalAgentRun, recordExternalAgentTurn} = globalThis.gardenRestoreFixture.turns;",
      "./runtime-run-manager.ts": "export const getTerminalResult = (...args) => globalThis.gardenRestoreFixture.getTerminalResult(...args); export const setRunTerminalHandler = (...args) => globalThis.gardenRestoreFixture.observed.push(args); export const resolveHyperframesArtifactPath = () => null;",
    };
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("../src/app/api/chat-sessions/route.ts", import.meta.url))],
      bundle: true, write: false, platform: "node", format: "esm",
      // Bundled CommonJS dependencies call require(); a data: URL module has none.
      banner: { js: `import { createRequire as __bbCreateRequire } from "node:module"; const require = __bbCreateRequire(${JSON.stringify(fileURLToPath(new URL("../package.json", import.meta.url)))});` },
      plugins: [{ name: "isolated-chat-services", setup(builder) {
        // Next.js's "server-only" marker has no Node entry; this bundle is server code.
        builder.onResolve({ filter: /^server-only$/ }, () => ({ path: "server-only", namespace: "server-only" }));
        builder.onLoad({ filter: /.*/, namespace: "server-only" }, () => ({ contents: "", loader: "js" }));
        builder.onResolve({ filter: /.*/ }, args => args.path in stubs ? { path: args.path, namespace: "stub" } : null);
        builder.onLoad({ filter: /.*/, namespace: "stub" }, args => ({ contents: stubs[args.path], loader: "js" }));
      } }],
    });
    const route = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
    await checkPreparedReads(route, db, store, observed);
    await checkReadingWindow(route, db, store, t);
    // A browser-only worker save must keep its identity even before the next
    // process-start backfill binds its legacy rows to canonical messages.
    db.prepare("INSERT INTO chat_sessions(id, cluster_id, user_id, title) VALUES (3, 1, 1, 'Gym')").run();
    const gymMetadata = JSON.stringify({ clientMessageId: "agent-launch-gym-worker", internalAgentContinuation: true });
    db.prepare("INSERT INTO chat_messages(session_id,role,content,order_index,tool_calls) VALUES(3,'user','Private gym brief',0,?)").run(gymMetadata);
    const gymHistory = await (await route.GET(new Request("http://localhost/api/chat-sessions?clusterSlug=health&sessionId=3"))).json();
    assert.equal(gymHistory.sessions[0].messages[0].clientMessageId, "agent-launch-gym-worker");
    assert.equal(gymHistory.sessions[0].messages[0].internalAgentContinuation, true);
    const correction = {
      clientMessageId: "steer:garden-reload", courseCorrection: true,
      courseCorrectionTargetClientMessageId: "turn-gym", courseCorrectionNoteIndex: 2, courseCorrectionOffset: 0,
      attachmentNames: Array.from({ length: 14 }, (_, index) => `file-${index}.pdf`),
      attachments: Array.from({ length: 14 }, (_, index) => ({
        type: "document", format: "pdf", name: `file-${index}.pdf`, blobId: "doc_" + String(index).padStart(32, "0"),
      })),
    };
    db.prepare("INSERT INTO chat_messages(session_id,role,content,order_index,tool_calls) VALUES(3,'user','Update',1,?)")
      .run(JSON.stringify(correction));
    const reload = await (await route.GET(new Request("http://localhost/api/chat-sessions?clusterSlug=health&sessionId=3"))).json();
    for (const [field, value] of Object.entries(correction)) {
      assert.deepEqual(reload.sessions[0].messages[1][field], value, field);
    }
    const request = () => route.GET(new Request("http://localhost/api/chat-sessions?clusterSlug=health&sessionId=2"));
    // A live run remains live; a transient disconnect is not an interruption.
    const live = await (await request()).json();
    assert.equal(live.sessions[0].active, true);
    assert.equal(observed.at(-1)[1], "job_interrupted");
    terminal = { outcome: "aborted", content: "Interrupted", terminalAtMs: Date.parse("2026-09-07T07:29:03.897Z") };
    for (let reload = 0; reload < 2; reload++) {
      const restored = await (await request()).json();
      const chat = restored.sessions[0];
      const parent = chat.messages[1];
      const visible = interruptedDelegationMessage(parent, delegatedWorkersForMessage(chat.messages, 1));
      assert.equal(chat.active, false, "the same response must already report that the run stopped");
      assert.equal(visible.content, "Interrupted");
      assert.equal(visible.interrupted, true);
      assert.equal(visible.responseCompletedAt, "2026-09-07T07:29:03.897Z");
      assert.equal(chat.messages[0].content, "Research muscle growth");
      assert.equal(chat.messages.at(-1).externalAgentOutcome, "aborted");
      const saved = store.getConversationMessageById(interruptedWorker.assistantMessage.id);
      assert.equal(saved.status, "aborted");
      assert.equal(JSON.parse(saved.metadata).externalAgentResult, "Interrupted");
    }
    terminal = null;
    for (let reload = 0; reload < 2; reload++) {
      const response = await route.GET(new Request("http://localhost/api/chat-sessions?clusterSlug=health&sessionId=1"));
      assert.equal(response.status, 200);
      const { sessions } = await response.json();
      const messages = sessions[0].messages;
      const worker = messages.find(m => m.role === "assistant" && m.maxResearchRun);
      assert.equal(worker.clientMessageId, workerId, "reload must keep the same continuation key used on first delivery");
      const continuedIds = messages.filter(m => m.role === "user" && m.internalAgentContinuation)
        .flatMap(m => [...m.content.matchAll(/<!-- agent-launch-result:([^>]+) -->/g)].map(match => match[1]));
      assert.ok(continuedIds.includes(worker.clientMessageId), "the already consumed worker must not be synthesized again");
      assert.equal(messages.at(-1).clientMessageId, "research-synthesis");
      assert.equal(messages.at(-1).content, "The full completed research answer.");
      assert.equal(messages.at(-1).internalAgentContinuation, undefined, "only the hand-back prompt is hidden");
      assert.equal(sessions[0].active, false);
    }
  } finally {
    fixtures.deregister();
    delete globalThis.gardenRestoreFixture;
    db.close();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }
});
