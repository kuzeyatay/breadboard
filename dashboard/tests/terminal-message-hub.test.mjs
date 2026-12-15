import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, beforeEach } from "node:test";
import ts from "typescript";
import * as pdfScope from "../src/lib/pdf-assistant-scope.ts";

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-terminal-hub-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;
const { default: db } = await import("../src/lib/db.ts");
const store = await import("../src/lib/conversations/store.ts");
const primary = await import("../src/lib/conversations/primary.ts");
const bots = await import("../src/lib/bots/server.ts");
const presentation = await import("../src/lib/hermes/session-presentation.ts");
const surfacePolicy = await import("../src/lib/hermes/session-surface.ts");
const runtime = await import("../src/lib/hermes/runtime-store.ts");
const config = await import("../src/lib/hermes/config.ts");
const origins = await import("../src/lib/conversations/origin-label.ts");
const search = await import("../src/lib/conversations/search.ts");
const core = await import("../src/lib/hermes/route-core.ts");
const client = await import("../src/lib/hermes/session-client.ts");
const notificationStore = await import("../src/lib/chat-notifications/store.ts");
const stars = await import("../src/lib/starred-messages-store.ts");

after(() => {
  db.close();
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
  db.exec("DELETE FROM hermes_runtime_sessions; DELETE FROM conversations; DELETE FROM clusters; DELETE FROM users;");
  db.prepare("INSERT INTO users(id, username, email, password_hash) VALUES (1, 'alice', 'alice@example.test', 'x'), (2, 'bob', 'bob@example.test', 'x')").run();
  db.prepare("INSERT INTO clusters(id, user_id, name, slug) VALUES (10, 1, 'EM 1', 'em-1'), (20, 1, 'EM 2', 'em-2')").run();
});

// Execute the real route bodies against the isolated database. Only the HTTP
// framework, authentication and external runtime dispatch are replaced.
function route(relative, overrides = {}) {
  const modules = {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/server-auth": {
      requireUserId: async () => 1,
      RouteError: class extends Error { constructor(status, message) { super(message); this.status = status; } },
      routeErrorResponse: (error) => Response.json({ error: error.message }, { status: error.status ?? 500 }),
    },
    "@/lib/db": { default: db },
    "@/lib/pdf-assistant-scope.ts": pdfScope,
    "@/lib/browser-terminal.ts": { parseBrowserTerminalAccess: () => undefined },
    "@/lib/conversations/store.ts": store,
    "@/lib/conversations/primary.ts": primary,
    "@/lib/bots/server.ts": bots,
    "@/lib/conversations/origin-label.ts": origins,
    "@/lib/conversations/search.ts": search,
    "@/lib/chat-notifications/store": notificationStore,
    "@/lib/hermes/config.ts": config,
    "@/lib/hermes/session-presentation.ts": presentation,
    "@/lib/hermes/session-surface.ts": surfacePolicy,
    "@/lib/hermes/route-helpers.ts": {
      ...core,
      requireEnabled() {},
      apiErrorResponse(error) { return Response.json({ error: error.message }, { status: error.status ?? 500 }); },
    },
    "@/lib/max-research/conversation-persistence.ts": { reconcileMaxResearchConversation: async () => {} },
    "@/lib/vibe-trading/conversation-persistence.ts": { reconcileVibeTradingConversation: async () => {} },
    "@/lib/conversations/settle-delegated-work.ts": { settleDelegatedWork: async () => {} },
    ...overrides,
  };
  const source = fs.readFileSync(new URL(`../src/app/api/hermes/sessions/${relative}`, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("require", "exports", compiled)((id) => modules[id] ?? {}, exports);
  return exports;
}

function gardenChat(historySurface = "garden_chat", clusterId = 10) {
  const legacy = db.prepare("INSERT INTO chat_sessions(cluster_id, user_id, title, history_surface) VALUES (?, 1, 'Circuit question', ?)").run(clusterId, historySurface);
  return store.ensureConversationForLegacyChatSession(Number(legacy.lastInsertRowid), 1);
}

function finish(chat, id, question = "Explain resonance", answer = "Resonance explained") {
  const clientMessageId = `hub-test-${id}`;
  store.reserveConversationTurn({ conversation: chat, clientMessageId, surface: chat.surface, content: question });
  store.completeAssistantMessage({ conversationId: chat.id, clientMessageId, content: answer });
}

test("side chats are hidden, saved by stars, and safely discarded through the session route", async () => {
  const api = route("route.ts", {
    "@/lib/hermes/session-service.ts": { authorizeGardenAccess: () => ({ clusterId: 10, slug: "em-1" }) },
  });
  let starDuringCancel = null;
  const detail = route("[sessionId]/route.ts", {
    "@/lib/hermes/runtime-store.ts": runtime,
    "@/lib/starred-messages-store.ts": stars,
    "@/lib/request-origin": { requireSameOrigin() {} },
    "@/lib/hermes/session-cancel.ts": { cancelRuntimeSessionWork: async () => ({}) },
    "@/lib/conversations/external-agent-cancel.ts": { cancelRunningExternalAgentRuns: async () => {
      starDuringCancel?.(); return [];
    } },
  });
  for (const gardenSlug of [undefined, "em-1"]) {
    const response = await api.POST(new Request("http://localhost/api/hermes/sessions", {
      method: "POST", body: JSON.stringify({ surface: gardenSlug ? "garden_chat" : "dashboard_terminal", gardenSlug, sideChat: true }),
    }));
    assert.equal(response.status, 200);
    const { session } = await response.json();
    const chat = store.getConversationForUser(session.id, 1);
    assert.equal(chat.temporary, 1);
    assert.equal(chat.origin_label, "Side chat");
    assert.equal(chat.default_garden_id, gardenSlug ? 10 : null);
    assert.ok(!store.listConversationsForUser(1).some(item => item.public_id === session.id));
    finish(chat, "side-chat", "Side question", "Side answer");
    const close = () => detail.DELETE(new Request(`http://localhost/api/hermes/sessions/${session.id}?discardSideChat=1`, { method: "DELETE" }), {
      params: Promise.resolve({ sessionId: session.id }),
    });
    // Simulate a star committed while cancellation awaits an active run.
    starDuringCancel = () => stars.setMessageStar(db, 1, { conversationId: session.id, messageId: "hub-test-side-chat", starred: true });
    assert.equal((await (await close()).json()).retained, true);
    starDuringCancel = null;
    assert.equal(store.getConversationForUser(session.id, 1).temporary, 1);
    const saved = stars.listStarredMessages(db, 1).find(item => item.conversationId === session.id);
    assert.equal(saved.gardenSlug, gardenSlug ?? null);
    stars.setMessageStar(db, 1, { conversationId: session.id, messageId: saved.messageId, starred: false });
    assert.equal((await (await close()).json()).deleted, true);
    assert.throws(() => store.getConversationForUser(session.id, 1), /not found/i);
  }
  for (const temporary of [true, false]) {
    const chat = store.createConversation({ userId: 1, temporary });
    const result = await detail.DELETE(new Request(`http://localhost/api/hermes/sessions/${chat.public_id}?discardSideChat=1`, { method: "DELETE" }), {
      params: Promise.resolve({ sessionId: chat.public_id }),
    });
    assert.equal(result.status, 400);
    assert.ok(store.getConversationForUser(chat.public_id, 1));
  }
});

test("terminal workspace selection creates one shared workspace conversation and transcript", async () => {
  const api = route("route.ts", {
    "@/lib/hermes/session-service.ts": {
      authorizeGardenAccess(userId, slug) {
        const garden = db.prepare("SELECT id AS clusterId, slug FROM clusters WHERE user_id = ? AND slug = ?").get(userId, slug);
        if (!garden) throw new core.ApiError(404, "garden_not_found", "Garden not found.");
        return garden;
      },
    },
    "@/lib/chat-attachments-request.ts": { parseChatAttachments: () => [] },
    "@/lib/chat-attachments.ts": { chatMessageAttachments: () => [] },
    "@/lib/chat-text-selection.ts": { normalizeChatTextSelectionReference: () => null },
    "@/lib/schedules/receipt-server.ts": { scheduledChatReceiptForUser: () => null },
  });
  const create = (body) => api.POST(new Request("http://localhost/api/hermes/sessions", {
    method: "POST", body: JSON.stringify({ surface: "dashboard_terminal", ...body }),
  }));
  const response = await create({ workspaceSlug: "em-1", initialTurn: { clientMessageId: "workspace-first", text: "Explain resonance" } });
  assert.equal(response.status, 200);
  const { session, initialTurnReserved } = await response.json();
  assert.equal(initialTurnReserved, true);
  const chat = store.getConversationForUser(session.id, 1);
  assert.equal(chat.surface, "garden_chat");
  assert.equal(chat.scope_kind, "garden");
  assert.equal(chat.default_garden_id, 10);
  const legacy = db.prepare("SELECT * FROM chat_sessions WHERE id = ?").get(chat.legacy_chat_session_id);
  assert.equal(legacy.cluster_id, 10);
  assert.equal(legacy.history_surface, "garden_chat");
  assert.equal(legacy.conversation_id, chat.id);
  store.retryAssistantMessage(chat.id, "workspace-first");
  store.completeAssistantMessage({ conversationId: chat.id, clientMessageId: "workspace-first", content: "Shared workspace answer" });
  assert.deepEqual(db.prepare("SELECT content FROM chat_messages WHERE session_id = ? ORDER BY order_index").all(legacy.id).map(row => row.content), ["Explain resonance", "Shared workspace answer"]);
  assert.equal(presentation.presentHermesSessionSummary(chat).originLabel, "EM 1: Workspace");
  // Another selection must never retarget an existing chat's runtime.
  assert.equal(surfacePolicy.conversationRequestContext(chat, "dashboard_terminal", { activeGardenSlug: "em-2" }).activeGardenSlug, "em-1");
  assert.equal(surfacePolicy.conversationRequestSurface(chat, "dashboard_terminal"), "garden_chat");
  const second = await (await create({ workspaceSlug: "em-2" })).json();
  assert.equal(store.getConversationForUser(second.session.id, 1).default_garden_id, 20);
  const global = await (await create({})).json();
  assert.equal(store.getConversationForUser(global.session.id, 1).default_garden_id, null);
  assert.equal(store.getConversationForUser(global.session.id, 1).surface, "dashboard_terminal");
  const temporary = await (await create({ workspaceSlug: "em-1", temporary: true })).json();
  assert.equal(store.getConversationForUser(temporary.session.id, 1).temporary, 1);
  assert.ok(!store.listConversationsForUser(1).some(item => item.public_id === temporary.session.id));
  const countBefore = db.prepare("SELECT COUNT(*) AS count FROM conversations").get().count;
  const legacyCountBefore = db.prepare("SELECT COUNT(*) AS count FROM chat_sessions").get().count;
  assert.equal((await create({ workspaceSlug: "unavailable" })).status, 404);
  assert.equal((await create({ workspaceSlug: "em-1", surface: "quartz_ai" })).status, 400);
  assert.equal((await create({ workspaceSlug: "em-1", initialTurn: { clientMessageId: "x", text: "Invalid turn" } })).status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM conversations").get().count, countBefore);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM chat_sessions").get().count, legacyCountBefore);
});

// Fetching terminal history also initializes one Primary conversation.
// Check it independently from the documents and conversations seeded below.
function checkPrimaryHistory(rows) {
  const account = primary.ensurePrimaryConversation(1);
  const primaryRows = rows.filter(row => row.id === account.public_id);
  assert.equal(primaryRows.length, 1);
  assert.equal(primaryRows[0].originLabel, "Primary");
  assert.equal(primaryRows[0].messageCount, 0);
  assert.ok(!Object.hasOwn(primaryRows[0], "messages"));
  return rows.filter(row => row.id !== account.public_id);
}

test("terminal history includes every saved surface with source labels before a runtime exists", async () => {
  const terminal = store.createConversation({ userId: 1, title: "General chat" });
  const workspace = gardenChat();
  const assistant = gardenChat("assistant", 20);
  const page = store.createConversation({ userId: 1, title: "Page question", surface: "quartz_ai", defaultGardenId: 10, scopeKind: "page" });
  store.createConversation({ userId: 2, title: "Someone else's chat" });
  store.createConversation({ userId: 1, temporary: true, title: "Temporary chat" });
  for (const chat of [terminal, workspace, assistant, page]) finish(chat, `turn-${chat.id}`);
  const api = route("route.ts");
  const response = await api.GET(new Request("http://localhost/api/hermes/sessions?surface=dashboard_terminal"));
  assert.equal(response.status, 200);
  const { sessions: rows } = await response.json();
  const sessions = checkPrimaryHistory(rows);
  assert.equal(sessions.length, 4);
  assert.deepEqual(new Set(sessions.map((chat) => chat.originLabel)), new Set(["Terminal", "EM 1: Workspace", "EM 2: Explore", "EM 1: Page AI"]));
  assert.ok(sessions.every((chat) => chat.messageCount === 2 && !Object.hasOwn(chat, "messages")));
  assert.equal(sessions.find((chat) => chat.id === page.public_id).surface, "quartz_ai");
  const scoped = await (await api.GET(new Request("http://localhost/api/hermes/sessions?surface=garden_chat"))).json();
  assert.equal(scoped.sessions.length, 2);
});

test("terminal opens another surface's exact transcript while enforcing ownership", async () => {
  const chat = gardenChat();
  finish(chat, "workspace-first");
  const api = route("[sessionId]/route.ts");
  const params = { params: Promise.resolve({ sessionId: chat.public_id }) };
  const response = await api.GET(new Request("http://localhost/chat?surface=dashboard_terminal"), params);
  assert.equal(response.status, 200);
  const { session } = await response.json();
  assert.deepEqual(session.messages.map((message) => message.content), ["Explain resonance", "Resonance explained"]);
  assert.equal(session.surface, "garden_chat");
  assert.equal((await api.GET(new Request("http://localhost/chat?surface=quartz_ai"), params)).status, 404);
  const other = store.createConversation({ userId: 2 });
  assert.equal((await api.GET(new Request("http://localhost/chat?surface=dashboard_terminal"), { params: Promise.resolve({ sessionId: other.public_id }) })).status, 404);
  const offline = route("[sessionId]/route.ts", {
    "@/lib/hermes/route-helpers.ts": { ...core, requireEnabled() { throw new Error("Runtime disabled"); },
      apiErrorResponse: error => Response.json({}, { status: error.status ?? 503 }) },
  });
  const saved = await offline.GET(new Request("http://localhost/chat?surface=dashboard_terminal"), params);
  assert.deepEqual((await saved.json()).session.messages.map(message => message.content), ["Explain resonance", "Resonance explained"]);
  assert.equal((await offline.GET(new Request("http://localhost/chat?surface=dashboard_terminal"), { params: Promise.resolve({ sessionId: other.public_id }) })).status, 404);
});

test("PDF conversations restore document scope and inline answers without a runtime", () => {
  const key = "pdf:12345678abcdef00";
  const chat = store.createConversation({ userId: 1, title: "A PDF question", surface: "dashboard_terminal", originLabel: "PDF" });
  const selection = { id: "pdf-question", mode: "inline", sourceMessageId: `${key}:page:2`, start: 0, end: 7, quote: "excerpt", prefix: undefined, suffix: undefined };
  store.reserveConversationTurn({ conversation: chat, clientMessageId: "pdf-first", surface: chat.surface, content: "Explain this", metadata: { activePageSlug: key, textSelection: selection } });
  store.completeAssistantMessage({ conversationId: chat.id, clientMessageId: "pdf-first", content: "This is the saved inline answer.", metadata: { textSelection: selection } });
  assert.equal(runtime.getRuntimeSessionByConversation(chat.id), null);
  const summary = presentation.presentHermesSessionSummary(chat);
  assert.equal(summary.pageSlug, key);
  assert.equal(summary.originLabel, "PDF Assistant");
  const detail = presentation.presentHermesSessionDetail(chat);
  assert.deepEqual(detail.messages.map((message) => message.textSelection), [selection, selection]);
  assert.equal(presentation.presentHermesSessionSummary(store.renameConversation(chat, "New title")).pageSlug, key);
});

test("PDF Assistant chats on web and opened-file PDFs are saved and listed in the terminal", async () => {
  const { pdfAssistantDocumentKey } = await import("../src/lib/pdf-assistant.ts");
  const api = route("route.ts");
  // The keys the two reader paths actually use: a web PDF's stored blob, and a
  // picked file's content hash. Neither belongs to a garden.
  const readers = [
    { label: "web", key: pdfAssistantDocumentKey("/api/chat-attachments/documents/doc_0123456789abcdef0123456789abcdef") },
    { label: "file", key: pdfAssistantDocumentKey(`/open?doc=${"ab".repeat(32)}`) },
  ];
  const chats = [];
  for (const { label, key } of readers) {
    assert.ok(pdfScope.isPdfAssistantPageContext("dashboard_terminal", key));
    const response = await api.POST(new Request("http://localhost/api/hermes/sessions", {
      method: "POST",
      body: JSON.stringify({ surface: "dashboard_terminal", pageSlug: key, pageTitle: `${label}.pdf`, title: `PDF · ${label}.pdf` }),
    }));
    assert.equal(response.status, 200);
    const chat = store.getConversationForUser((await response.json()).session.id, 1);
    assert.equal(chat.temporary, 0);
    store.reserveConversationTurn({ conversation: chat, clientMessageId: `${label}-first`, surface: chat.surface, content: `Explain the ${label} PDF`, metadata: { activePageSlug: key } });
    store.completeAssistantMessage({ conversationId: chat.id, clientMessageId: `${label}-first`, content: `The ${label} PDF explained` });
    chats.push({ chat, key, label });
  }

  const { sessions } = await (await api.GET(new Request("http://localhost/api/hermes/sessions?surface=dashboard_terminal"))).json();
  for (const { chat, key, label } of chats) {
    const row = sessions.find((item) => item.id === chat.public_id);
    assert.ok(row, `${label} PDF chat is missing from the terminal history`);
    assert.equal(row.originLabel, "PDF Assistant");
    assert.equal(row.pageSlug, key);
    const opened = await route("[sessionId]/route.ts").GET(
      new Request("http://localhost/chat?surface=dashboard_terminal"),
      { params: Promise.resolve({ sessionId: chat.public_id }) },
    );
    assert.equal(opened.status, 200);
    assert.deepEqual((await opened.json()).session.messages.map((message) => message.content), [`Explain the ${label} PDF`, `The ${label} PDF explained`]);
  }
  const { results } = await (await route("search/route.ts").GET(new Request("http://localhost/search?surface=dashboard_terminal&q=explained"))).json();
  assert.deepEqual(new Set(results.map((hit) => hit.id)), new Set(chats.map(({ chat }) => chat.public_id)));
});

test("browser-created chats keep their origin through history, rename, reopen and search", async () => {
  const api = route("route.ts");
  const create = async (body) => {
    const response = await api.POST(new Request("http://localhost/api/hermes/sessions", {
      method: "POST", body: JSON.stringify(body),
    }));
    assert.equal(response.status, 200);
    const { session } = await response.json();
    return store.getConversationForUser(session.id, 1);
  };
  const browser = await create({ surface: "dashboard_terminal", browser: true, title: "Reading notes" });
  const terminal = await create({ surface: "dashboard_terminal", title: "General question" });
  const page = await create({ surface: "quartz_ai", browser: true, title: "Page question" });
  const temporary = await create({ surface: "dashboard_terminal", browser: true, temporary: true });
  assert.equal(browser.surface, "dashboard_terminal");
  assert.equal(presentation.presentHermesSessionSummary(browser).originLabel, "Browser");
  assert.equal(presentation.presentHermesSessionSummary(terminal).originLabel, "Terminal");
  assert.equal(presentation.presentHermesSessionSummary(page).originLabel, "Page AI");
  finish(browser, "browser-first", "Summarize this page", "The main points");
  store.renameConversation(browser, "Article takeaways");

  const { sessions } = await (await api.GET(new Request("http://localhost/api/hermes/sessions?surface=dashboard_terminal"))).json();
  assert.equal(sessions.find((chat) => chat.id === browser.public_id).originLabel, "Browser");
  assert.equal(sessions.find((chat) => chat.id === browser.public_id).title, "Article takeaways");
  assert.ok(!sessions.some((chat) => chat.id === temporary.public_id));

  const reopened = await route("[sessionId]/route.ts").GET(
    new Request("http://localhost/chat?surface=dashboard_terminal"),
    { params: Promise.resolve({ sessionId: browser.public_id }) },
  );
  assert.equal(reopened.status, 200);
  assert.deepEqual((await reopened.json()).session.messages.map((message) => message.content), ["Summarize this page", "The main points"]);
  const { results } = await (await route("search/route.ts").GET(new Request("http://localhost/search?surface=dashboard_terminal&q=Browser"))).json();
  assert.ok(results.some((hit) => hit.id === browser.public_id && hit.title === "Browser: Article takeaways"));
});

test("hub search finds message contents and source names while garden search stays local", async () => {
  const workspace = gardenChat();
  const assistant = gardenChat("assistant", 20);
  finish(workspace, "first");
  finish(assistant, "second");
  const api = route("search/route.ts");
  const result = await (await api.GET(new Request("http://localhost/search?surface=dashboard_terminal&q=resonance"))).json();
  assert.equal(result.results.length, 2);
  assert.ok(result.results.some((hit) => hit.title === "EM 1: Workspace: Circuit question"));
  assert.ok(result.results.some((hit) => hit.title === "EM 2: Explore: Circuit question"));
  const origin = await (await api.GET(new Request("http://localhost/search?surface=dashboard_terminal&q=Workspace"))).json();
  assert.deepEqual(origin.results.map((hit) => hit.id), [workspace.public_id]);
  const scoped = await (await api.GET(new Request("http://localhost/search?surface=garden_chat&gardenSlug=em-1&q=resonance"))).json();
  assert.deepEqual(scoped.results.map((hit) => hit.id), [String(workspace.legacy_chat_session_id)]);
});

test("hub replies keep source context and synchronize back into the original workspace", () => {
  const chat = gardenChat();
  const requestedSurface = surfacePolicy.conversationRequestSurface(chat, "dashboard_terminal");
  assert.equal(requestedSurface, "garden_chat");
  assert.equal(surfacePolicy.conversationRequestSurface(chat, "quartz_ai"), "quartz_ai", "other surfaces retain their mismatch for the runtime to reject");
  assert.deepEqual(surfacePolicy.conversationRequestContext(chat, "dashboard_terminal", {}), { activeGardenSlug: "em-1", activePageSlug: null });
  runtime.createRuntimeSession({ conversationId: chat.id, surface: chat.surface, userId: 1, chatSessionId: chat.legacy_chat_session_id, agentName: "breadboard-assistant", clusterId: 10, gardenId: "em-1", pageSlug: "resonance", workspaceKey: "hub-test", activeDirectory: dataRoot, filesystemMode: "restricted" });
  assert.deepEqual(surfacePolicy.conversationRequestContext(chat, "dashboard_terminal", { activeGardenSlug: "em-2", selectedText: "quoted text" }), { activeGardenSlug: "em-1", activePageSlug: "resonance", selectedText: "quoted text" });
  finish(chat, "hub-reply", "A follow-up from the terminal", "The shared answer");
  const legacy = db.prepare("SELECT content FROM chat_messages WHERE session_id = ? ORDER BY order_index").all(chat.legacy_chat_session_id);
  assert.deepEqual(legacy.map((message) => message.content), ["A follow-up from the terminal", "The shared answer"]);
  const renamed = store.renameConversation(chat, "Renamed chat");
  assert.equal(presentation.presentHermesSessionSummary(renamed).originLabel, "EM 1: Workspace");
  assert.equal(renamed.title, "Renamed chat");
});

test("message and event endpoints resolve a terminal viewer to the original runtime context", async () => {
  const chat = gardenChat();
  const received = [];
  const modules = {
    "@/lib/conversations/turn-service.ts": { startConversationTurn: async (input) => { received.push(input); return { accepted: true, run: { id: "run-test" } }; } },
    "@/lib/conversations/branch-history.ts": { parseConversationBranchHistory: () => null },
    "@/lib/chat-text-selection.ts": { normalizeChatTextSelectionReference: () => null },
    "@/lib/chat-attachments-request.ts": { parseChatAttachments: () => [] },
    "@/lib/document-attachments-server.ts": { hydrateDocumentAttachments: () => [] },
    "@/lib/colpali/retrieval.ts": { retrieveDocumentAttachments: async () => [] },
    "@/lib/hermes/current-location-context.ts": { parseCurrentLocationPayload: () => null },
    "@/lib/schedules/receipt-server.ts": { scheduledChatReceiptForUser: () => null },
    "@/lib/supervisor-control.ts": { SupervisorResourceExhaustedError: class extends Error {} },
    "@/lib/hermes/session-service.ts": { resolveConversationRuntime: async (input) => { received.push(input); return {}; } },
    "@/lib/hermes/event-stream.ts": { buildSessionEventStream: () => new Response("events") },
    "@/lib/conversations/direct-turn-service.ts": { startDirectProviderTurn: async (input) => { received.push(input); return new Response("answer"); } },
  };
  const params = { params: Promise.resolve({ sessionId: chat.public_id }) };
  for (const endpoint of ["messages", "direct"]) {
    const api = route(`[sessionId]/${endpoint}/route.ts`, modules);
    const response = await api.POST(new Request("http://localhost/chat", { method: "POST", body: JSON.stringify({ surface: "dashboard_terminal", text: "A terminal follow-up", clientMessageId: "terminal-follow-up" }) }), params);
    assert.equal(response.status, 200, await response.text());
  }
  const response = await route("[sessionId]/events/route.ts", modules).GET(new Request("http://localhost/events?surface=dashboard_terminal"), params);
  assert.equal(response.status, 200);
  assert.ok(received.every((input) => input.surface === "garden_chat" && input.conversation.public_id === chat.public_id));
  assert.equal(received[0].surfaceContext.activeGardenSlug, "em-1");
  assert.equal(received[2].activeGardenSlug, "em-1");
});

test("history versions detect an answer arriving after its pending placeholder", () => {
  const chat = gardenChat();
  store.reserveConversationTurn({ conversation: chat, clientMessageId: "pending-reply", surface: chat.surface, content: "Explain this" });
  const pending = store.summarizeConversationMessages([chat.id]).get(chat.id);
  store.completeAssistantMessage({ conversationId: chat.id, clientMessageId: "pending-reply", content: "The answer from another surface" });
  const completed = store.summarizeConversationMessages([chat.id]).get(chat.id);
  assert.equal(pending.messageCount, completed.messageCount);
  assert.notEqual(pending.transcriptVersion, completed.transcriptVersion);
  assert.equal(pending.pendingMessageCount, 1);
  assert.equal(completed.pendingMessageCount, 0);
});

test("changes from every surface invalidate the terminal summary cache", async () => {
  const originalFetch = globalThis.fetch;
  let count = 0;
  globalThis.fetch = async () => {
    count += 1;
    return Response.json({ sessions: [{ id: `conv_${count}` }] });
  };
  try {
    client.invalidateHermesSessionSummaries();
    await client.loadHermesSessionSummaries("dashboard_terminal");
    await client.loadHermesSessionSummaries("dashboard_terminal");
    assert.equal(count, 1);
    for (const surface of ["garden_chat", "quartz_ai"]) {
      client.invalidateHermesSessionSummaries(surface);
      await client.loadHermesSessionSummaries("dashboard_terminal");
    }
    assert.equal(count, 3);
  } finally {
    globalThis.fetch = originalFetch;
    client.invalidateHermesSessionSummaries();
  }
});


test("Terminal history includes older chats beyond 100 without pins consuming Recents slots", async () => {
  const chats = db.transaction(() => Array.from({ length: 1205 }, (_, index) => {
    const chat = store.createConversation({ userId: 1, title: `History ${index}`,
      surface: index % 2 ? "garden_chat" : "dashboard_terminal",
      ...(index % 2 ? { defaultGardenId: 10, scopeKind: "garden" } : {}) });
    if (index < 4) store.setConversationPinned(chat, true);
    return chat;
  }))();
  const oldest = chats[0], newest = chats.at(-1);
  finish(oldest, "old-history"); finish(newest, "new-history");
  // Same-timestamp ties still have a stable id ordering. A very old pin must
  // remain in Pinned without truncating any unpinned or other-surface chats.
  db.prepare("UPDATE conversations SET updated_at='2000-01-01 00:00:00' WHERE id=?").run(oldest.id);
  const archived = store.createConversation({ userId: 1, title: "Archived" });
  store.setConversationArchived(archived, true);
  store.createConversation({ userId: 1, temporary: true, title: "Off the record" });
  store.createConversation({ userId: 2, title: "Other account" });
  const api = route("route.ts");
  const response = await api.GET(new Request("http://localhost/api/hermes/sessions?surface=dashboard_terminal"));
  assert.equal(response.status, 200);
  const { sessions: rows } = await response.json();
  const sessions = checkPrimaryHistory(rows);
  assert.equal(sessions.length, 1205);
  assert.equal(sessions.filter(chat => chat.pinned).length, 4);
  assert.equal(sessions.filter(chat => !chat.pinned).length, 1201);
  assert.equal(new Set(sessions.map(chat => chat.id)).size, 1205);
  assert.ok(sessions.slice(0, 4).every(chat => chat.pinned));
  assert.equal(sessions.find(chat => chat.id === oldest.public_id).messageCount, 2);
  assert.equal(sessions.find(chat => chat.id === newest.public_id).messageCount, 2);
  assert.ok(sessions.every(chat => !Object.hasOwn(chat, "messages")), "history never downloads full transcripts");
  const scoped = await (await api.GET(new Request("http://localhost/api/hermes/sessions?surface=garden_chat"))).json();
  assert.equal(scoped.sessions.length, 602, "surface filtering cannot lose older chats to a global cap");
});
