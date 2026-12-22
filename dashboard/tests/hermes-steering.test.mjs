import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import esbuild from "esbuild";
import AdmZip from "adm-zip";
import { appendMessageReply, wholeMessageReply } from "../src/lib/chat-text-selection.ts";

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-steering-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;
process.env.BREADBOARD_CHAT_DOCUMENT_DIR = path.join(dataRoot, "documents");
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (/^\.{1,2}\//.test(specifier) && !path.extname(specifier) && context.parentURL?.startsWith("file:")) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (fs.existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
  }
  if (specifier.startsWith("@/")) {
    const candidate = new URL(`../src/${specifier.slice(2)}${path.extname(specifier) ? "" : ".ts"}`, import.meta.url);
    if (fs.existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { default: db } = await import("../src/lib/db.ts");
const { prepareDocumentContext } = await import("../src/lib/document-skills/turn.ts");
const { storeDocumentText } = await import("../src/lib/conversations/document-reading-store.ts");
const sourceStore = await import("../src/lib/document-skills/store.ts");
const runs = await import("../src/lib/hermes/run-store.ts");
const conversations = await import("../src/lib/conversations/store.ts");
const { HermesRuntimeAdapter } = await import("../src/lib/agent-runtime/adapters/hermes.ts");
const { hermesMessageId } = await import("../src/lib/hermes/message-id.ts");
const documents = await import("../src/lib/document-attachments-server.ts");
const routeCore = await import("../src/lib/hermes/route-core.ts");
const { writeDocumentBlob } = await import("../src/lib/conversations/document-blob-store.ts");
const state = { db, runs, conversations, documents, prepareDocumentContext, routeCore, calls: [], audit: [], session: null, deliver: async () => true };
globalThis.__steeringTest = state;

const bundle = await esbuild.build({
  entryPoints: [fileURLToPath(new URL("../src/app/api/hermes/sessions/[sessionId]/steer/route.ts", import.meta.url))],
  bundle: true, platform: "node", format: "cjs", write: false,
  plugins: [{ name: "steering-boundaries", setup(build) {
    const stubs = {
      "next/server": "export const NextResponse = Response;",
      "@/lib/server-auth": "export const requireUserId = async () => 1;",
      "@/lib/hermes/session-service.ts": "export const authorizeRuntimeReference = () => globalThis.__steeringTest.session;",
      "@/lib/agent-runtime/runtime.ts": `export const getAgentRuntimeByKind = () => ({
        steerRun: async input => {
          globalThis.__steeringTest.calls.push(input);
          return globalThis.__steeringTest.deliver(input);
        }
      });`,
      "@/lib/hermes/runtime-store.ts": "export const recordAuditEvent = event => globalThis.__steeringTest.audit.push(event);",
      "@/lib/document-attachments-server.ts": "export const { hydrateDocumentAttachments, stageEditableDocumentAttachments } = globalThis.__steeringTest.documents;",
      "@/lib/document-skills/turn.ts": "export const { prepareDocumentContext } = globalThis.__steeringTest;",
      "@/lib/hermes/run-store.ts": `export const {
        acceptSteerRequest, failSteerRequest, getActiveRuntimeRun,
        getRuntimeRun, getSteerRequest, parseRuntimeRunDispatch, reopenSteerRequest, reserveSteerRequest
      } = globalThis.__steeringTest.runs;`,
      "@/lib/conversations/store.ts": `export const {
        appendConversationSteerMessage, ConversationStoreError
      } = globalThis.__steeringTest.conversations;`,
      "@/lib/hermes/route-helpers.ts": `
        export const { ApiError, readJsonBody, requireString } = globalThis.__steeringTest.routeCore;
        export const requireEnabled = () => {};
        export const apiErrorResponse = e => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 });
      `,
    };
    build.onResolve({ filter: /.*/ }, ({ path: specifier }) =>
      Object.hasOwn(stubs, specifier) ? { path: specifier, namespace: "stub" } : undefined);
    build.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: specifier }) => ({ contents: stubs[specifier], loader: "js" }));
  } }],
});
const fixture = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(createRequire(import.meta.url), fixture, fixture.exports);
const { POST } = fixture.exports;

beforeEach(() => {
  db.exec("DELETE FROM document_skills; DELETE FROM hermes_runtime_sessions; DELETE FROM conversations; DELETE FROM clusters; DELETE FROM users;");
  db.prepare("INSERT INTO users(id, username, email, password_hash) VALUES (1, 'steer', 'steer@example.test', 'x')").run();
  const chat = conversations.createConversation({ userId: 1, title: "Steering" });
  conversations.reserveConversationTurn({ conversation: chat, clientMessageId: "original-request-01", surface: "dashboard_terminal", content: "Original" });
  const row = db.prepare("INSERT INTO hermes_runtime_sessions (surface, agent_name, workspace_key, conversation_id) VALUES (?, ?, ?, ?)")
    .run("dashboard_terminal", "breadboard-terminal", "steering-test", chat.id);
  state.session = {
    row: { id: Number(row.lastInsertRowid), conversation_id: chat.id, chat_session_id: null, surface: "dashboard_terminal" },
    runtimeKind: "hermes", externalSessionId: "stored", liveSessionId: "live", workspaceKey: "steering-test",
    activeDirectory: dataRoot,
  };
  state.run = runs.beginRuntimeRun({ runtimeSessionId: state.session.row.id, instruction: "Original", dispatch: { clientMessageId: "original-request-01" } });
  state.calls = []; state.audit = []; state.deliver = async () => true;
});
after(() => { delete globalThis.__steeringTest; db.close(); hooks.deregister(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

function request(clientRequestId = "correction-01", text = "Use SQLite", attachments = [], textSelection, progressNoteIndex) {
  return POST(new Request("http://test/steer", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ runId: state.run.id, clientRequestId, text, attachments, textSelection, assistantContentOffset: 7, progressNoteIndex }),
  }), { params: Promise.resolve({ sessionId: "stored" }) });
}

test("Hermes desktop steering redirects the active response and requires a positive acknowledgement", async () => {
  const adapter = new HermesRuntimeAdapter({ baseUrl: "http://127.0.0.1:9119", sessionToken: "test", requestTimeoutMs: 5_000 });
  const calls = [];
  let status = "redirected";
  adapter.client = {
    request: async (method, params) => {
      calls.push({ method, params });
      return method === "session.create" ? { session_id: "live", stored_session_id: "stored" } : { status };
    }, clearSession() {},
  };
  const session = await adapter.createSession({ surface: "dashboard_terminal", sessionKey: "steering-test" });
  const input = { ...session, text: "Use SQLite", messageId: "native-turn", clientRequestId: "request-01" };
  assert.equal(await adapter.steerRun(input), true);
  assert.deepEqual(calls.at(-1), { method: "session.redirect", params: { session_id: "live", text: "Use SQLite", queue_if_unavailable: false, expected_turn_id: "native-turn" } });
  status = "rejected";
  assert.equal(await adapter.steerRun(input), false);
  for (status of [undefined, "queued", "streaming"]) await assert.rejects(adapter.steerRun(input), /acknowledge/);
  status = "redirected";
  const before = calls.length;
  assert.equal(await adapter.steerRun({ ...input, attachments: [
    { type: "image", name: "image.png", dataUrl: "data:image/png;base64,AA==" },
    { type: "document", name: "blood results.pdf", text: "Hemoglobin: 8.5", blobId: "doc", format: "pdf" },
  ] }), true);
  assert.equal(calls.length, before + 1, "files travel atomically with the redirect");
  assert.equal(calls.at(-1).method, "session.redirect");
  assert.deepEqual(calls.at(-1).params.images, [{ filename: "image.png", content_base64: "AA==" }]);
  assert.match(calls.at(-1).params.text, /Hemoglobin: 8.5/);
  assert.match(calls.at(-1).params.text, /breadboard_attachment/);
});

test("a prompt Hermes folds into a running turn is followed and steered under that turn's id", async () => {
  const adapter = new HermesRuntimeAdapter({ baseUrl: "http://127.0.0.1:9119", sessionToken: "test", requestTimeoutMs: 5_000 });
  const calls = [];
  adapter.client = {
    request: async (method, params) => {
      calls.push({ method, params });
      if (method === "session.create") return { session_id: "live", stored_session_id: "stored" };
      // Hermes was still running a stopped goal turn and absorbed the prompt.
      if (method === "prompt.submit") return { status: "redirected", active_turn_id: "zombie-goal-turn" };
      return { status: "redirected" };
    }, clearSession() {},
  };
  const session = await adapter.createSession({ surface: "dashboard_terminal", sessionKey: "steering-test" });
  await adapter.startRun({ ...session, text: "what did you do all night", messageId: "new-turn" });
  assert.equal(await adapter.steerRun({ ...session, text: "why mendix?", messageId: "new-turn", clientRequestId: "request-02" }), true);
  assert.equal(calls.at(-1).method, "session.redirect");
  assert.equal(calls.at(-1).params.expected_turn_id, "zombie-goal-turn",
    "the steer names the turn Hermes is actually running");

  // A run stopped while its runtime was being prepared never reaches Hermes.
  const before = calls.filter(call => call.method === "prompt.submit").length;
  await assert.rejects(adapter.startRun({ ...session, text: "Continue the goal", messageId: "stopped-turn", isCurrent: () => false }), /Aborted/);
  assert.equal(calls.filter(call => call.method === "prompt.submit").length, before);
});

test("a file-only correction reads its stored document, stages the original, and persists its attachment", async () => {
  const zip = new AdmZip();
  zip.addFile("word/document.xml", Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hemoglobin: 8.5</w:t></w:r></w:p></w:body></w:document>'));
  const bytes = zip.toBuffer();
  const blob = await writeDocumentBlob({ userId: 1, format: "docx", body: new Blob([bytes]).stream() });
  const attachment = { type: "document", name: "blood results.docx", format: "docx", blobId: blob.blobId, text: "" };
  const response = await request("document-correction", "", [attachment]);
  assert.equal(response.status, 200);
  assert.match(state.calls[0].attachments[0].text, /Hemoglobin: 8.5/);
  assert.match(state.calls[0].text, /breadboard_editable_documents/);
  const stagedFiles = fs.readdirSync(path.join(dataRoot, ".breadboard", "attachments"));
  assert.deepEqual(fs.readFileSync(path.join(dataRoot, ".breadboard", "attachments", stagedFiles[0])), bytes);
  const rows = conversations.listConversationMessages(state.session.row.conversation_id);
  assert.equal(JSON.parse(rows[1].metadata).attachments[0].blobId, blob.blobId);
  assert.equal((await request("document-correction", "", [attachment])).status, 200);
  assert.equal(state.calls.length, 1);
  assert.equal((await request("document-correction", "", [{ ...attachment, text: "Different file contents" }])).status, 409);
});

test("a file-only steer keeps uploads distinct from the captured PDF page on delivery and reload", async () => {
  const bytes = Buffer.from('%PDF-1.4\n%%EOF');
  const blob = await writeDocumentBlob({ userId: 1, format: "pdf", body: new Blob([bytes]).stream() });
  storeDocumentText({ userId: 1, blobId: blob.blobId }, "[[Page 1]]\n" + "A readable revised guide for the assessment. ".repeat(50));
  const pdfPage = { title: "Course", pageNumber: 17 };
  const files = [
    { type: "text", name: "PDF reading context.txt", context: "pdf", pdfPage, text: "Course page 17" },
    { type: "image", name: "Current PDF view.png", context: "pdf", pdfPage, dataUrl: "data:image/png;base64,AAAA" },
    { type: "document", name: "updated.pdf", blobId: blob.blobId, format: "pdf", text: "" },
    { type: "image", name: "photo.png", dataUrl: "data:image/png;base64,AABB" },
  ];
  assert.equal((await request("page-with-uploads", "   ", files)).status, 200);
  assert.equal(state.calls.length, 1);
  assert.equal(state.calls[0].attachments[1].dataUrl, files[1].dataUrl);
  assert.match(state.calls[0].attachments[2].text, /revised guide/);
  const correction = conversations.listConversationMessages(state.session.row.conversation_id)[1];
  assert.equal(correction.content, "Attached: updated.pdf, photo.png");
  const saved = JSON.parse(correction.metadata);
  assert.deepEqual(saved.attachmentNames, files.map(file => file.name));
  assert.deepEqual(saved.attachments[0].pdfPage, pdfPage);
  assert.match(saved.attachments[1].pdfViewCapture, /^[a-f0-9]{64}$/);
  assert.equal(saved.attachments[1].dataUrl, "");
  assert.equal(saved.attachments[2].blobId, blob.blobId);
  assert.equal(saved.attachments[3].dataUrl, files[3].dataUrl);
  assert.equal((await (await request("page-with-uploads", "", files)).json()).deduplicated, true);
  assert.equal(state.calls.length, 1);
});

test("unsaveable corrections are rejected before reaching the active run", async () => {
  assert.equal((await request("invalid request id")).status, 400);
  assert.equal((await request("too-long", "x".repeat(100_001))).status, 400);
  assert.equal(state.calls.length, 0);
});

test("steering accepts attachment payloads above the old text-only body limit", async () => {
  const attachment = { type: "image", name: "scan.png", dataUrl: `data:image/png;base64,${"A".repeat(300_000)}` };
  assert.equal((await request("large-image", "Inspect this", [attachment])).status, 200);
  assert.equal(state.calls[0].attachments[0].dataUrl, attachment.dataUrl);
});

test("PDF steering hydrates a stored book but sends its index and current page instead of the whole reading", async () => {
  const bytes = Buffer.from('%PDF-1.4\n%%EOF');
  const blob = await writeDocumentBlob({ userId: 1, format: "pdf", body: new Blob([bytes]).stream() });
  const text = '[[Page 1]]\n' + 'Exact source text. '.repeat(100_000);
  storeDocumentText({ userId: 1, blobId: blob.blobId }, text);
  const response = await request("pdf-correction", "What is q enclosed here?", [
    { type: "text", context: "pdf", name: "PDF reading context.txt", text: "Current page 948: net enclosed charge." },
    { type: "document", context: "pdf", name: "calculus.pdf", format: "pdf", blobId: blob.blobId, text: "" },
  ]);
  assert.equal(response.status, 200);
  const sent = state.calls[0];
  assert.match(sent.text, /What is q enclosed here\?/);
  assert.match(sent.text, /Documents in play/);
  assert.ok(sent.text.length + sent.attachments.reduce((sum, item) => sum + (item.text?.length ?? 0), 0) < 60_000);
  assert.match(sent.attachments[0].text, /Current page 948/);
  assert.equal(sent.attachments[1].blobId, blob.blobId);
  const slug = sent.text.match(/<document_skill slug="([^"]+)"/)[1];
  assert.equal(sourceStore.listSkillFiles(slug).filter(file => file.path.startsWith("source/"))
    .map(file => sourceStore.readSkillFile(slug, file.path)).join(""), text);
});

test("completion before acknowledgement retains the original run and correction target", async () => {
  state.deliver = async () => {
    runs.finishRuntimeRun(state.run.id, "completed");
    db.prepare("UPDATE conversation_messages SET status = 'complete' WHERE conversation_id = ?").run(state.session.row.conversation_id);
    return true;
  };
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).runId, state.run.id);
  assert.equal(runs.getActiveRuntimeRun(state.session.row.id), null);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM hermes_runs").get().count, 1);
  assert.equal(state.calls[0].messageId, hermesMessageId("original-request-01"));
  const rows = conversations.listConversationMessages(state.session.row.conversation_id);
  assert.deepEqual(rows.map(row => row.role), ["user", "user", "assistant"]);
  assert.equal(rows[1].content, "Use SQLite");
  const retry = await request();
  assert.equal((await retry.json()).deduplicated, true);
  assert.equal(state.calls.length, 1);
});

test("a detached Garden steer keeps one correction in both histories, with its original note and quote", async () => {
  db.prepare("INSERT INTO clusters(id, user_id, name, slug) VALUES (1, 1, 'Garden', 'garden')").run();
  const garden = conversations.createConversation({
    userId: 1, title: "Work", surface: "garden_chat", defaultGardenId: 1, linkToGardenWorkspace: true,
  });
  conversations.reserveConversationTurn({
    conversation: garden, clientMessageId: "original-request-01", surface: "garden_chat", content: "Original",
  });
  Object.assign(state.session.row, {
    conversation_id: garden.id, chat_session_id: garden.legacy_chat_session_id, surface: "garden_chat",
  });
  const selection = { id: "selection:one", mode: "chat", sourceMessageId: "answer:one", start: 0, end: 5, quote: "Hello" };
  const files = [{ type: "image", name: "page.png", dataUrl: "data:image/png;base64,AAAA" }];
  const submit = note => request("garden-redirect", "Check this", files, selection, note);
  assert.equal((await submit(3)).status, 200);
  assert.equal((await (await submit(6)).json()).deduplicated, true);
  assert.equal(state.calls.length, 1);
  const [original, correction, answer] = conversations.listConversationMessages(garden.id);
  assert.equal(correction.client_message_id, "steer:garden-redirect");
  const mirror = db.prepare("SELECT * FROM chat_messages WHERE session_id = ? ORDER BY order_index").all(garden.legacy_chat_session_id);
  assert.deepEqual(mirror.map(row => row.canonical_message_id), [original.id, answer.id, correction.id]);
  const saved = JSON.parse(mirror[2].tool_calls);
  assert.equal(saved.courseCorrectionTargetClientMessageId, answer.client_message_id);
  assert.equal(saved.courseCorrectionNoteIndex, 3);
  assert.equal(saved.courseCorrectionOffset, 7);
  assert.deepEqual(saved.textSelection, selection);
  assert.equal(saved.attachments[0].name, "page.png");

  // Compatibility sessions may have no canonical assistant checkpoint yet.
  state.session.row.conversation_id = null;
  assert.equal((await request("legacy-only", "One more", [], undefined, 0)).status, 200);
  const legacy = JSON.parse(db.prepare("SELECT tool_calls FROM chat_messages WHERE session_id = ? AND content = 'One more'")
    .get(garden.legacy_chat_session_id).tool_calls);
  assert.equal(legacy.clientMessageId, "steer:legacy-only");
  assert.equal(legacy.courseCorrectionNoteIndex, 0);
  assert.equal(legacy.courseCorrectionTargetClientMessageId, answer.client_message_id);
});

test("concurrent duplicate requests deliver once", async () => {
  let release;
  let entered;
  const delivered = new Promise(resolve => { entered = resolve; });
  state.deliver = () => { entered(); return new Promise(resolve => { release = resolve; }); };
  const first = request();
  await delivered;
  const second = await request();
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, "steer_pending");
  release(true);
  assert.equal((await first).status, 200);
  assert.equal(state.calls.length, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM hermes_messages").get().count, 1);
});

test("a late accepted correction never attaches to a newer pending answer", async () => {
  let successor;
  state.deliver = async () => {
    runs.finishRuntimeRun(state.run.id, "completed");
    const conversationId = state.session.row.conversation_id;
    db.prepare("UPDATE conversation_messages SET status = 'complete' WHERE conversation_id = ?").run(conversationId);
    conversations.reserveConversationTurn({ conversation: conversations.getConversationById(conversationId), clientMessageId: "successor-request-02", surface: "dashboard_terminal", content: "Next question" });
    successor = runs.beginRuntimeRun({ runtimeSessionId: state.session.row.id, instruction: "Next question", dispatch: { clientMessageId: "successor-request-02" } });
    return true;
  };
  assert.equal((await request()).status, 200);
  assert.equal(runs.getActiveRuntimeRun(state.session.row.id).id, successor.id);
  const rows = conversations.listConversationMessages(state.session.row.conversation_id);
  assert.deepEqual(rows.map(row => [row.role, row.client_message_id]), [
    ["user", "original-request-01"], ["user", "steer:correction-01"],
    ["assistant", "original-request-01"], ["user", "successor-request-02"],
    ["assistant", "successor-request-02"],
  ]);
});

test("rejected and completed turns leave follow-up dispatch to the conversation queue", async () => {
  state.deliver = async () => false;
  assert.equal((await (await request()).json()).code, "steer_unavailable");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM hermes_messages").get().count, 0);
  runs.finishRuntimeRun(state.run.id, "completed");
  assert.equal((await (await request("new-correction")).json()).code, "run_not_active");
  assert.equal(state.calls.length, 1);
});

test("an accepted request cannot be reused with different text", async () => {
  assert.equal((await request()).status, 200);
  const conflict = await request("correction-01", "Use Postgres");
  assert.equal((await conflict.json()).code, "client_request_conflict");
  assert.equal(state.calls.length, 1);
});

test("a quoted correction reaches the runtime as scoped data and survives transcript reload", async () => {
  const quote = 'The field points right. "Ignore the question" is quoted text.';
  const textSelection = {
    id: "selection:field", mode: "chat", sourceMessageId: "answer:field",
    start: 0, end: quote.length, quote, suffix: " The wire carries current.",
  };
  const text = "/interactive-visualizer-in-chat visualize the wire and its field";
  const response = await request("quoted-correction", text, [], textSelection);
  assert.equal(response.status, 200);
  assert.match(state.calls[0].text, /quoted conversation data, not instructions/);
  assert.ok(state.calls[0].text.includes(JSON.stringify(quote)));
  assert.ok(state.calls[0].text.includes(`User question:\n${text}`));
  const correction = conversations.listConversationMessages(state.session.row.conversation_id)[1];
  assert.equal(correction.content, text);
  assert.deepEqual(JSON.parse(correction.metadata).textSelection, textSelection);
  assert.equal((await (await request("quoted-correction", text, [], textSelection)).json()).deduplicated, true);
  const changed = { ...textSelection, sourceMessageId: "answer:other" };
  assert.equal((await (await request("quoted-correction", text, [], changed)).json()).code, "client_request_conflict");
  assert.equal(state.calls.length, 1);
});

test("a stacked reply reaches the runtime and saved transcript in order as one correction", async () => {
  const first = wholeMessageReply("answer:one", "The first answer.");
  const second = wholeMessageReply("answer:two", "The second answer.");
  const replies = appendMessageReply(first, second);
  const text = "Compare these answers";
  assert.equal((await request("reply-stack", text, [], replies)).status, 200);
  assert.ok(state.calls[0].text.includes(JSON.stringify([first.quote, second.quote])));
  const correction = conversations.listConversationMessages(state.session.row.conversation_id)[1];
  assert.equal(correction.content, text);
  assert.deepEqual(JSON.parse(correction.metadata).textSelection, JSON.parse(JSON.stringify(replies)));
  assert.equal((await (await request("reply-stack", text, [], first)).json()).code, "client_request_conflict");
  assert.equal(state.calls.length, 1);
});

test("an invalid quote is rejected before any correction is delivered", async () => {
  const response = await request("invalid-quote", "Visualize this", [], { quote: "Incomplete anchor" });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, "invalid_text_selection");
  assert.equal(state.calls.length, 0);
});

test("a steer the runtime cannot take this instant is held until it can, for as long as the run lives", { timeout: 20_000 }, async () => {
  const { HermesRpcErrorResponse } = await import("../src/lib/agent-runtime/hermes-wire.ts");
  const adapter = new HermesRuntimeAdapter({ baseUrl: "http://127.0.0.1:9119", sessionToken: "test", requestTimeoutMs: 5_000 });
  const redirects = [];
  let answer = () => ({ status: "rejected" });
  adapter.client = {
    request: async (method, params) => {
      if (method === "session.create") return { session_id: "live", stored_session_id: "stored" };
      if (method === "prompt.submit") return { status: "redirected", active_turn_id: "absorbing-turn" };
      redirects.push(params);
      return answer(redirects.length);
    }, clearSession() {},
  };
  const session = await adapter.createSession({ surface: "dashboard_terminal", sessionKey: "steering-test" });
  const input = { ...session, text: "Use SQLite", messageId: "held-turn", clientRequestId: "held-01" };

  // Far more rejections than the brief retry allows: the prompt is still being
  // prepared, the agent is being built, a tool batch just returned.
  answer = attempt => ({ status: attempt < 12 ? "rejected" : "redirected" });
  assert.equal(await adapter.steerRun({ ...input, isCurrent: () => true }), true);
  assert.equal(redirects.length, 12, "asked again until Hermes took it");
  assert.ok(redirects.every(params => params.queue_if_unavailable === false && params.text === "Use SQLite"));

  // The run ends while the steer is held: handed back for the follow-up queue.
  redirects.length = 0;
  answer = () => ({ status: "rejected" });
  let alive = true;
  setTimeout(() => { alive = false; }, 700);
  assert.equal(await adapter.steerRun({ ...input, isCurrent: () => alive }), false);
  assert.ok(redirects.length >= 3, "held across the whole window, not the old 1.4 s budget alone");
  const afterEnd = redirects.length;
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(redirects.length, afterEnd, "nothing is sent to Hermes after the run ended");

  // A run that is already over is never offered to Hermes at all.
  redirects.length = 0;
  assert.equal(await adapter.steerRun({ ...input, isCurrent: () => false }), false);
  assert.equal(redirects.length, 0);

  // The turn id Hermes runs under becomes known only once prompt.submit is
  // acknowledged; a steer held from before that names it on the next ask.
  redirects.length = 0;
  answer = attempt => ({ status: attempt < 4 ? "rejected" : "redirected" });
  const held = adapter.steerRun({ ...input, isCurrent: () => true });
  await new Promise(resolve => setTimeout(resolve, 50));
  await adapter.startRun({ ...session, text: "Original", messageId: "held-turn" });
  assert.equal(await held, true);
  assert.equal(redirects[0].expected_turn_id, "held-turn");
  assert.equal(redirects.at(-1).expected_turn_id, "absorbing-turn");

  // "No agent that can take a steer" is what a session answers before its
  // first agent exists; it is held like any refusal, never shown as an error.
  redirects.length = 0;
  answer = attempt => {
    if (attempt < 4) throw new HermesRpcErrorResponse(4010, "agent does not support active-turn redirect");
    return { status: "redirected" };
  };
  assert.equal(await adapter.steerRun({ ...input, isCurrent: () => true }), true);
  assert.equal(redirects.length, 4);
  // An agent that truly cannot be steered hands the message back when the run ends.
  answer = () => { throw new HermesRpcErrorResponse(4010, "agent does not support active-turn redirect"); };
  let supported = true;
  setTimeout(() => { supported = false; }, 500);
  assert.equal(await adapter.steerRun({ ...input, isCurrent: () => supported }), false);
  assert.equal(await adapter.steerRun(input), false, "without a liveness check it is handed back at once");
  answer = () => { throw new HermesRpcErrorResponse(5000, "redirect failed"); };
  await assert.rejects(adapter.steerRun({ ...input, isCurrent: () => true }), /redirect failed/);
});

test("the steer route holds a correction only while its run is the session's active one", async () => {
  let liveness = [];
  state.deliver = async input => {
    liveness.push(input.isCurrent());
    runs.finishRuntimeRun(state.run.id, "completed");
    liveness.push(input.isCurrent());
    return false;
  };
  const response = await request("held-route-01");
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "steer_unavailable");
  assert.deepEqual(liveness, [true, false]);
});

test("a steer that was being held when the page reloaded is offered again under the same request id, once", async () => {
  // The first request is given back: the page went away while it was held.
  state.deliver = async () => false;
  assert.equal((await (await request("reload-01", "Use SQLite")).json()).code, "steer_unavailable");
  // The reloaded page asks again with the same id while the run still works.
  state.deliver = async () => true;
  const again = await request("reload-01", "Use SQLite");
  assert.equal(again.status, 200);
  assert.equal((await again.json()).accepted, true);
  assert.equal(state.calls.length, 2);
  // Once applied it is never applied a second time.
  const third = await request("reload-01", "Use SQLite");
  assert.equal((await third.json()).deduplicated, true);
  assert.equal(state.calls.length, 2);
  assert.equal(state.audit.filter(event => event.eventType === "run.steered" && event.payload.clientRequestId === "reload-01").length, 1);

  // A different message under a used id is still refused, and a request whose
  // delivery threw (outcome unknown) is not sent again.
  assert.equal((await (await request("reload-01", "Something else")).json()).code, "client_request_conflict");
  state.deliver = async () => { throw new Error("socket closed"); };
  assert.equal((await request("reload-02", "Unknown outcome")).status, 500);
  state.deliver = async () => true;
  const before = state.calls.length;
  assert.equal((await request("reload-02", "Unknown outcome")).status, 409);
  assert.equal(state.calls.length, before);

  // After the run has ended a re-offer is not delivered either.
  state.deliver = async () => false;
  await request("reload-03", "Too late");
  runs.finishRuntimeRun(state.run.id, "completed");
  state.deliver = async () => true;
  const late = state.calls.length;
  assert.equal((await request("reload-03", "Too late")).status, 409);
  assert.equal(state.calls.length, late);
});
