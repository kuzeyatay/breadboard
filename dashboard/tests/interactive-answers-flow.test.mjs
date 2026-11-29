// End-to-end flow of the fallback model's interactive companions against a
// throwaway database and a fake OpenAI-compatible model server:
//   gadget — routed from the question, built while the answer is written,
//            published *and rendered* (ready, not draft), private storage
//            saves applied without approval, status kept through the answer's
//            final save;
//   view   — routed from the question, waits for the answer, streams, attaches
//            a valid openui-answer resource to the message;
//   skip   — small talk is recorded as "none" at once, with no model call.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-interactive-"));
process.env.BREADBOARD_DATA_DIR = dataDir;
process.env.BREADBOARD_INTERACTIVE_ANSWERS = "1";

const GADGET = {
  schemaVersion: 1,
  manifest: {
    schemaVersion: 1, artifactType: "gadget", title: "Habit tracker", description: "Tick habits each day",
    purpose: "Track daily habits", entry: "index.html",
    bindings: [{ name: "store", kind: "storage", purpose: "Remember ticks", writable: true }],
    runtime: { id: "breadboard-gadget", version: "1.0.0" },
  },
  files: {
    "index.html": '<main><h1>Habits</h1><button id="tick">Walk</button></main><script src="main.js"></script>',
    "styles.css": "main{font:14px system-ui;padding:12px}",
    "main.js": "const s={done:false};document.getElementById('tick').onclick=()=>{s.done=!s.done;host.store.act('set',{key:'state',value:s});};host.ready();",
  },
  assumptions: [],
  limitations: [],
};
const PROGRAM = 'root = Col([title, slider, total])\ntitle = Title("Loan calculator")\n$amount = 1000\nslider = Slider("Amount", $amount, 100, 5000, 100)\ntotal = Text("Total: " + $amount)';

let routeAnswer = "NONE";
// What the second look at a finished view replies: OK, a corrected program, or DROP.
let reviewAnswer = "OK";
const calls = [];
const routeInputs = [];
const viewInputs = [];
const server = http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const payload = JSON.parse(body || "{}");
    const system = payload.messages?.[0]?.content ?? "";
    const asked = payload.messages?.[1]?.content ?? "";
    const kind = system.startsWith("You decide whether") ? "route" : system.includes("Breadboard gadget") ? "gadget" : asked.includes("PROGRAM TO CHECK") ? "review" : "view";
    calls.push(kind);
    if (kind === "route") routeInputs.push(payload.messages?.[1]?.content ?? "");
    if (kind === "view") viewInputs.push(payload.messages?.[1]?.content ?? "");
    const routed = typeof routeAnswer === "function" ? routeAnswer(payload.messages?.[1]?.content ?? "") : routeAnswer;
    const text = kind === "route" ? routed : kind === "gadget" ? JSON.stringify(GADGET) : kind === "review" ? reviewAnswer : PROGRAM;
    if (payload.stream) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const piece of text.match(/[\s\S]{1,40}/g)) {
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
process.env.OPENAI_LOCAL_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;

register(pathToFileURL(path.resolve(import.meta.dirname, "../scripts/learn-worker-import-hook.mjs")));
const src = (file) => pathToFileURL(path.resolve(import.meta.dirname, "../src/lib", file)).href;
const source = (file) => fs.readFileSync(path.resolve(import.meta.dirname, "../src/lib", file), "utf8");
const { default: db } = await import(src("db.ts"));
const store = await import(src("conversations/store.ts"));
const answers = await import(src("generative-ui/interactive-answers.ts"));
const gadgets = await import(src("hermes/gadget-service.ts"));

test.after(() => {
  server.close();
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const userId = Number(db.prepare("INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)").run(`qa-${Date.now()}`, `qa-${Date.now()}@example.invalid`, "x").lastInsertRowid);

async function until(check, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function turn(question, metadata) {
  const conversation = store.createConversation({ userId, surface: "dashboard_terminal", title: "QA" });
  const clientMessageId = `qa-${Math.random().toString(36).slice(2)}`;
  const reserved = store.reserveConversationTurn({ conversation, clientMessageId, surface: "dashboard_terminal", content: question, ...(metadata ? { metadata } : {}) });
  const session = Number(db.prepare(`
    INSERT INTO hermes_runtime_sessions (conversation_id, surface, user_id, hermes_session_id, external_session_id, agent_name, workspace_key)
    VALUES (?, 'dashboard_terminal', ?, ?, ?, 'qa', 'qa')
  `).run(conversation.id, userId, `qa-session-${clientMessageId}`, `qa-session-${clientMessageId}`).lastInsertRowid);
  db.prepare(`
    INSERT INTO hermes_runs (id, runtime_session_id, instruction, status, dispatch_json, started_at)
    VALUES (?, ?, ?, 'active', ?, ?)
  `).run(`run-${clientMessageId}`, session, question, JSON.stringify({ clientMessageId }), new Date().toISOString());
  return { conversation, clientMessageId, assistantId: reserved.assistantMessage.id };
}

const progress = (t) => answers.interactiveProgress(t.conversation.id, t.clientMessageId);
const metadata = (id) => JSON.parse(db.prepare("SELECT metadata FROM conversation_message_reads WHERE id = ?").get(id).metadata ?? "{}");

test("a gadget is routed from the question, built during the answer, and ready to use", async () => {
  routeAnswer = "GADGET";
  const t = turn("make me a habit tracker I can tick every day");
  // Routing starts at reservation, before any answer exists.
  await until(() => progress(t)?.kind === "gadget", "gadget routing").catch((error) => { throw new Error(error.message + " " + JSON.stringify(progress(t))); });
  // The gadget can be ready before the answer: it does not wait for it.
  const ready = await until(() => progress(t)?.status === "ready" && progress(t), "gadget ready");
  assert.equal(ready.kind, "gadget");
  const artifact = db.prepare("SELECT status, kind FROM hermes_artifacts WHERE id = ?").get(ready.artifactId);
  assert.deepEqual(artifact, { status: "ready", kind: "gadget" }, "published gadgets are rendered, not left as drafts");

  // The answer's final save replaces metadata; the status must survive it.
  store.completeAssistantMessage({ conversationId: t.conversation.id, clientMessageId: t.clientMessageId, content: "Here is a habit tracker.", metadata: { toolCalls: [] } });
  await until(() => metadata(t.assistantId).interactiveAnswer?.status === "ready", "status kept after completion");
  assert.equal(metadata(t.assistantId).interactiveAnswer.artifactId, ready.artifactId);

  // Ticking a habit saves straight away instead of waiting for approval.
  const save = await gadgets.submitGadgetActionForApproval({ artifactId: ready.artifactId, binding: "store", operation: "set", payload: { key: "state", value: { done: true } } });
  assert.equal(save.status, "applied");
  const stored = db.prepare("SELECT value_json FROM hermes_gadget_storage WHERE gadget_artifact_id = ? AND key = 'state'").get(ready.artifactId);
  assert.deepEqual(JSON.parse(stored.value_json), { done: true });
});

test("a view waits for the answer, then attaches a valid program", async () => {
  routeAnswer = "VIEW";
  const t = turn("compare a 1000 and a 5000 loan over two years");
  await until(() => progress(t)?.status === "waiting", "view waiting for the answer");
  assert.equal(calls.filter((call) => call === "view").length, 0, "no view is generated before the answer exists");
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "A 1000 loan costs less in total than a 5000 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
  });
  const ready = await until(() => progress(t)?.status === "ready" && progress(t), "view ready");
  const meta = metadata(t.assistantId);
  const resource = meta.uiResources.find((item) => item.id === ready.resourceId);
  assert.equal(resource.kind, "openui-answer");
  assert.match(resource.data.program, /^root = Col/);
  assert.equal(resource.title, "Loan calculator");
  assert.equal(meta.interactiveAnswer.status, "ready");
});

test("the main agent learns a gadget is coming, and a retry inherits it instead of building another", async () => {
  routeAnswer = "GADGET";
  const t = turn("make me a water, reading and stretching habit tracker");
  assert.equal(await answers.companionKindForTurn(t.conversation.id, t.clientMessageId, 5_000), "gadget");
  await until(() => progress(t)?.status === "ready", "first gadget ready");
  const gadgetsBefore = db.prepare("SELECT COUNT(*) n FROM hermes_artifacts WHERE kind = 'gadget'").get().n;

  // The answer fails, and an automatic retry reserves a new turn for the same question.
  store.completeAssistantMessage({ conversationId: t.conversation.id, clientMessageId: t.clientMessageId, content: "Connection error.", metadata: { toolCalls: [] } });
  const retryId = `${t.clientMessageId}-retry`;
  store.reserveConversationTurn({
    conversation: t.conversation, clientMessageId: retryId, surface: "dashboard_terminal",
    content: "make me a water, reading and stretching habit tracker", metadata: { internalAgentContinuation: true },
  });
  const first = progress(t);
  const inherited = await until(() => answers.interactiveProgress(t.conversation.id, retryId)?.status === "ready" && answers.interactiveProgress(t.conversation.id, retryId), "retry inherits");
  assert.equal(inherited.kind, "gadget");
  assert.equal(inherited.artifactId, first.artifactId, "the retry shows the gadget already built");
  assert.equal(await answers.companionKindForTurn(t.conversation.id, retryId, 100), "gadget", "and its agent is told not to build one");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM hermes_artifacts WHERE kind = 'gadget'").get().n, gadgetsBefore);
});

test("small talk is skipped at once without a model call", async () => {
  routeAnswer = "VIEW";
  const before = calls.length;
  const t = turn("thanks!");
  await until(() => progress(t)?.status === "none", "skip recorded");
  assert.equal(calls.length, before);
});

test("a vague question gets a second look once the answer shows it is visual", async () => {
  routeAnswer = (input) => (input.includes("ANSWER GIVEN") && /number line/.test(input) ? "VIEW" : "NONE");
  const t = turn("is this the margin? what is this, I don't get it");
  await until(() => progress(t)?.status === "waiting" && !progress(t).kind, "first look said none, waiting for the answer");
  // Not "routing": the main agent's turn must not wait on this.
  assert.equal(await answers.companionKindForTurn(t.conversation.id, t.clientMessageId, 2_000), null);
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "Yes. Think of the scores on a number line with zero as the cutoff: the margin is how far the closest training example sits from zero. ".repeat(2),
    metadata: { toolCalls: [] },
  });
  const ready = await until(() => progress(t)?.status === "ready" && progress(t), "view after the second look");
  assert.equal(ready.kind, "view");
});

test("a question about highlighted text reaches the router with the passage", async () => {
  routeAnswer = "NONE";
  const t = turn("what is this?", {
    textSelection: { mode: "inline", quote: "Call that distance gamma", prefix: "the score closest to zero is some positive distance from it. ", suffix: " and let R be the longest input." },
  });
  await until(() => routeInputs.some((input) => input.includes("Call that distance gamma")), "router saw the passage");
  const input = routeInputs.find((text) => text.includes("Call that distance gamma"));
  assert.match(input, /closest to zero/);
  store.completeAssistantMessage({ conversationId: t.conversation.id, clientMessageId: t.clientMessageId, content: "short", metadata: { toolCalls: [] } });
});

test("no view is added when the agent already drew the answer with its own visualizer", async () => {
  routeAnswer = "VIEW";
  const t = turn("picture how a fixed radius covers less space as dimensions grow");
  await until(() => progress(t)?.status === "waiting", "view waiting for the answer");
  // The agent's own in-chat visualizer for this answer, as the artifact store records it.
  const columns = db.prepare("PRAGMA table_info(hermes_artifacts)").all();
  const row = {
    id: `art_agent_${t.clientMessageId}`, user_id: userId, conversation_id: t.conversation.id,
    originating_message_id: t.assistantId, kind: "html", renderer_id: "interactive-visualizer",
    title: "Same radius, fewer nearby points", status: "ready", source_skill: "diagram-in-chat", source_surface: "dashboard_terminal",
    runtime_session_id: db.prepare("SELECT id FROM hermes_runtime_sessions WHERE conversation_id = ?").get(t.conversation.id).id,
    originating_run_id: `run-${t.clientMessageId}`,
  };
  for (const column of columns) {
    if (column.name in row || !column.notnull || column.dflt_value !== null || column.pk) continue;
    row[column.name] = /INT|REAL/i.test(column.type) ? 1 : column.name.endsWith("_at") ? new Date().toISOString() : "x";
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO hermes_artifacts (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...names.map((name) => row[name]));
  const viewsBefore = calls.filter((call) => call === "view").length;
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "Hold the radius fixed and add features: the share of space it covers collapses. ".repeat(4), metadata: { toolCalls: [] },
  });
  const settled = await until(() => progress(t)?.status === "none" && progress(t), "companion stood down");
  assert.equal(settled.reason, "agent_visual");
  assert.equal(calls.filter((call) => call === "view").length, viewsBefore, "no second view is generated");
});

test("a view about a linked video is briefed with a frame of it", async () => {
  routeAnswer = "VIEW";
  viewInputs.length = 0;
  const t = turn("what is curse of dimensionality here https://youtu.be/BbYV8UfMJSA?si=abc");
  await until(() => progress(t)?.status === "waiting", "view waiting for the answer");
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "In [this lecture at 2:02](https://www.youtube.com/watch?v=BbYV8UfMJSA&t=122s), points spread out as dimensions grow. ".repeat(3) +
      "![Unit cube](https://upload.wikimedia.org/cube.png)",
    metadata: { toolCalls: [] },
  });
  await until(() => progress(t)?.status === "ready", "view ready");
  const brief = viewInputs.at(-1);
  assert.match(brief, /PICTURES/);
  assert.match(brief, /https:\/\/i\.ytimg\.com\/vi\/BbYV8UfMJSA\/hqdefault\.jpg — a frame of the video the user is asking about/);
  assert.equal(brief.match(/i\.ytimg\.com/g).length, 1, "the same video is listed once");
  assert.match(brief, /upload\.wikimedia\.org\/cube\.png — Unit cube/);
});

test("a view is reviewed before it is shown, and a dropped one leaves the answer alone", async () => {
  routeAnswer = "VIEW";
  const before = calls.filter((call) => call === "review").length;
  const shown = turn("compare a 2000 and a 9000 loan over three years");
  await until(() => progress(shown)?.status === "waiting", "view waiting for the answer");
  store.completeAssistantMessage({
    conversationId: shown.conversation.id, clientMessageId: shown.clientMessageId,
    content: "A 2000 loan costs less in total than a 9000 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
  });
  await until(() => progress(shown)?.status === "ready", "reviewed view ready");
  assert.equal(calls.filter((call) => call === "review").length, before + 1, "one review per view");
  // The draft is never shown while it is unchecked.
  assert.doesNotMatch(source("generative-ui/interactive-answers.ts"), /partial: extractProgram\(/);

  reviewAnswer = "DROP: both options show the same case.";
  try {
    const dropped = turn("compare a 3000 and a 7000 loan over four years");
    await until(() => progress(dropped)?.status === "waiting", "view waiting for the answer");
    store.completeAssistantMessage({
      conversationId: dropped.conversation.id, clientMessageId: dropped.clientMessageId,
      content: "A 3000 loan costs less in total than a 7000 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    const done = await until(() => progress(dropped)?.status === "none" && progress(dropped), "dropped view settles");
    assert.equal(done.reason, "review_dropped");
    assert.equal((metadata(dropped.assistantId).uiResources ?? []).length, 0, "nothing is attached");
  } finally {
    reviewAnswer = "OK";
  }
});

test("picturesFor never lists a URL the conversation did not contain", () => {
  assert.deepEqual(answers.picturesFor("explain entropy", "", "Entropy measures disorder.", ["https://example.org/page"]), []);
  assert.deepEqual(
    answers.picturesFor("", "", "", ["https://example.org/plot.png"]),
    ["https://example.org/plot.png — an image source the answer used"],
  );
});
