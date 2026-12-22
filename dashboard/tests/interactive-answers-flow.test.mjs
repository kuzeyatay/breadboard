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
const PROGRAM = `root = Col([title, slider, total, plot])
title = Title("Loan calculator")
$amount = 1000
slider = Slider($amount, 100, 5000, 100, "Amount")
total = Text("Monthly cost: " + @Format($amount / 12, "number", 2))
plot = Plot([PlotPoint($amount, $amount / 12)], 0, 5000, 0, 500, "Loan", "Monthly cost", "One year", true)`;

// The router names what a view is for; a bare VIEW is refused.
const VIEW = JSON.stringify({ kind: "VIEW", value: "explore", does: "change the amount and see the total" });
let routeAnswer = "NONE";
let viewAnswer = PROGRAM;
// What the second look at a finished view replies: OK, a corrected program, or DROP.
const PASSED = "USEFUL: HELPFUL\nOK";
let reviewAnswer = PASSED;
// The tests below that follow a view through its review use questions nobody
// phrased as "show me", so they run with both checks on (review, then reader).
// The default, where the reader alone checks an unasked view, has its own test
// at the end of this file.
process.env.BREADBOARD_VIEW_UNASKED_CHECK = "both";
// What the second, independent reader says about a view nobody asked for.
let readerAnswer = "USEFUL: HELPFUL\nThe reader can change the amount.";
let failNextWith502 = null;
let pauseRequest;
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
    const kind = system.startsWith("You decide whether") ? "route" : system.startsWith("You choose which found pictures") ? "select" : system.startsWith("You grade a companion") ? "reader" : system.includes("Breadboard gadget") ? "gadget" : asked.includes("PROGRAM TO CHECK") ? "review" : "view";
    // One gateway hiccup, when a test asks for it: the call is answered 502 once.
    if (failNextWith502 === kind) { failNextWith502 = null; response.writeHead(502); response.end("bad gateway"); return; }
    calls.push(kind);
    if (pauseRequest?.(kind, response)) return;
    if (kind === "route") routeInputs.push(payload.messages?.[1]?.content ?? "");
    if (kind === "view") viewInputs.push(payload.messages?.[1]?.content ?? "");
    const routed = typeof routeAnswer === "function" ? routeAnswer(payload.messages?.[1]?.content ?? "") : routeAnswer;
    // The relevance check keeps the first found picture.
    const text = kind === "select" ? "[1]" : kind === "reader" ? (typeof readerAnswer === "function" ? readerAnswer() : readerAnswer) : kind === "route" ? routed : kind === "gadget" ? JSON.stringify(GADGET) : kind === "review" ? (typeof reviewAnswer === "function" ? reviewAnswer() : reviewAnswer) : viewAnswer;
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
const inbox = await import(src("chat-notifications/store.ts"));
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

function turn(question, metadata, gardenId) {
  // With a Garden, the turn belongs to a Garden chat in it from the start.
  const conversation = gardenId
    ? store.createConversation({ userId, surface: "garden_chat", title: "QA", defaultGardenId: gardenId })
    : store.createConversation({ userId, surface: "dashboard_terminal", title: "QA" });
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
  routeAnswer = VIEW;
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

// 2026-12-16: a retry of "list every nerve ending", whose failed try had no
// companion, walked back past it and showed the previous question's widget.
test("a retry never inherits the companion of an earlier question", async () => {
  routeAnswer = "GADGET";
  const t = turn("make me a sleep and screen-time habit tracker");
  await until(() => progress(t)?.status === "ready", "first question's gadget ready");
  store.completeAssistantMessage({ conversationId: t.conversation.id, clientMessageId: t.clientMessageId, content: "Here is a tracker.", metadata: { toolCalls: [] } });

  // The next question gets no companion, its answer fails, and a retry follows.
  const nextId = `${t.clientMessageId}-next`;
  store.reserveConversationTurn({ conversation: t.conversation, clientMessageId: nextId, surface: "dashboard_terminal", content: "thanks!" });
  await until(() => answers.interactiveProgress(t.conversation.id, nextId)?.status === "none", "next question skipped");
  store.completeAssistantMessage({ conversationId: t.conversation.id, clientMessageId: nextId, content: "Connection error.", metadata: { toolCalls: [] } });
  const retryId = `recovery:${nextId}`;
  store.reserveConversationTurn({
    conversation: t.conversation, clientMessageId: retryId, surface: "dashboard_terminal",
    content: "thanks!", metadata: { internalAgentContinuation: true },
  });
  const retried = await until(() => answers.interactiveProgress(t.conversation.id, retryId), "retry decided");
  assert.notEqual(retried.status, "ready", "the earlier question's gadget is not shown under the retry");
  assert.equal(retried.reason, "continuation");
});

test("small talk is skipped at once without a model call", async () => {
  routeAnswer = VIEW;
  const before = calls.length;
  const t = turn("thanks!");
  await until(() => progress(t)?.status === "none", "skip recorded");
  assert.equal(calls.length, before);
});

test("Stop cancels a pending companion request without a retry or publication", async () => {
  for (const waiting of ["route", "gadget"]) {
    const before = calls.length;
    const count = () => db.prepare("SELECT COUNT(*) n FROM hermes_artifacts WHERE kind = 'gadget'").get().n;
    const initial = count();
    let open;
    pauseRequest = (kind, response) => {
      if (kind !== waiting) return false;
      open = response;
      return true;
    };
    try {
      routeAnswer = "GADGET";
      const t = turn("Make me a tracker to log my walks.");
      await until(() => open, "request in progress");
      store.failAssistantMessage({
        conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
        status: "aborted", error: "cancelled_by_user",
      });
      await until(() => open.destroyed && progress(t)?.status === "none", "stop background request", 3000);
      assert.deepEqual(calls.slice(before), waiting === "route" ? ["route"] : ["route", "gadget"]);
      assert.equal(count(), initial);
      assert.equal(metadata(t.assistantId).interactiveAnswer?.reason,"answer_failed");
    } finally {
      pauseRequest = undefined;
      open?.destroy();
    }
  }
});

test("failed or stopped answers release waiting companions without tying up later questions", async () => {
  const before = calls.length;
  for (let i = 0; i < 10; i++) {
    const t = turn("Plot y=2*x.");
    await until(() => progress(t)?.status === "waiting", "pending graph");
    store.failAssistantMessage({
      conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
      status: i % 2 ? "failed" : "aborted", error: i % 2 ? "provider_error" : "cancelled_by_user",
    });
    await until(() => progress(t)?.status === "none", "release after a failed answer", 1500);
    assert.equal(progress(t).reason, "answer_failed");
    assert.equal(metadata(t.assistantId).interactiveAnswer?.status, "none");
  }
  assert.equal(calls.length, before);
});

test("a stop can beat the reservation import and a late callback cannot restart that turn", async () => {
  const before = calls.length;
  const t = turn("Please show me an interactive model of how a crane works.");
  const key = { conversationId: t.conversation.id, clientMessageId: t.clientMessageId };
  store.failAssistantMessage({ ...key, status: "aborted", error: "cancelled_by_user" });
  answers.beginInteractiveAnswer(key);
  await until(() => progress(t)?.status === "none", "early stop");
  assert.equal(progress(t).reason, "answer_failed");
  await answers.scheduleInteractiveAnswer(key);
  assert.equal(calls.length, before);
});

test("a reading plan mentioning a simulation makes zero companion calls, including at final save", async () => {
  routeAnswer = VIEW;
  const before = calls.length;
  const t = turn("Which book should I read first? Explain which chapters to skip. Suggest one first simulation I can try.");
  await until(() => progress(t)?.status === "none", "plan skipped");
  assert.equal(progress(t).reason, "plan");
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "Read Chapter 2 before Chapter 3. ".repeat(8), metadata: { toolCalls: [] },
  });
  await answers.scheduleInteractiveAnswer({ conversationId: t.conversation.id, clientMessageId: t.clientMessageId });
  assert.equal(calls.length, before);
  assert.equal(metadata(t.assistantId).interactiveAnswer.status, "none");
  assert.equal(metadata(t.assistantId).uiResources, undefined);
});

test("a requested function drawn in the answer uses no extra model call", async () => {
  routeAnswer = VIEW;
  const before = calls.length;
  const t = turn("Draw a graph of y = 3x + 1.");
  await until(() => progress(t)?.status === "waiting", "graph waits for the main answer");
  assert.equal(await answers.companionKindForTurn(t.conversation.id, t.clientMessageId, 100), null);
  assert.equal(calls.length, before);
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: 'At x=1, y=4.\n\n```bb-plot\n{"x":["x",0,2],"y":"y","f":"3*x+1","at":1}\n```',
    metadata: { toolCalls: [] },
  });
  await answers.scheduleInteractiveAnswer({ conversationId: t.conversation.id, clientMessageId: t.clientMessageId });
  assert.equal(progress(t).reason, "inline_plot");
  assert.equal(calls.length, before);
  assert.equal(metadata(t.assistantId).uiResources, undefined);
});

test("a missing or rejected plot still gets one chance to show the requested graph", async () => {
  routeAnswer = VIEW;
  for (const answer of ['At x=4, y=8.', '```bb-plot\n{"x":["x",0,4],"y":"y","f":"bad()"}\n```']) {
    const before = routeInputs.length;
    const t = turn("Plot y=2*x.");
    await until(() => progress(t)?.status === "waiting", "wait before fallback");
    assert.equal(routeInputs.length, before);
    store.completeAssistantMessage({
      conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
      content: answer, metadata: { toolCalls: [] },
    });
    await until(() => progress(t)?.status === "ready", "fallback view");
    assert.equal(progress(t).kind, "view");
    assert.equal(routeInputs.length, before + 1);
    assert.ok(routeInputs.at(-1).includes(answer));
  }
});

test("a teaching question waits for the actual explanation before requesting an illustration", async () => {
  routeAnswer = "NONE";
  const before = calls.length;
  const t = turn("Why is the inside of a bend shorter than the outside?");
  await until(() => progress(t)?.status === "waiting", "no early router");
  assert.equal(calls.length, before);
  assert.equal(await answers.companionKindForTurn(t.conversation.id, t.clientMessageId, 100), null);
  const content = "Imagine two runners rounding the same bend on neighbouring lanes. Both turn through half a circle. The outer runner traces a circle with a larger radius, so they have to cover more ground.";
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content, metadata: { toolCalls: [] },
  });
  await until(() => progress(t)?.status === "none", "no companion");
  assert.deepEqual(calls.slice(before), ["route"]);
  assert.ok(routeInputs.at(-1).includes(content));
});

test("a speculative route yields to a curve the answer already draws", async () => {
  routeAnswer = VIEW;
  const count = () => calls.filter(c => c === "view").length;
  const before = count();
  const t = turn("How does the total cost change with each use of this machine?");
  await until(() => progress(t)?.status === "waiting", "route before content");
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "Each use adds two. ".repeat(12) + '\n\n```bb-plot\n{"x":["Uses",0,8],"y":"Cost","f":"2*x"}\n```',
    metadata: { toolCalls: [] },
  });
  await until(() => progress(t)?.status === "none", "already drawn");
  assert.equal(progress(t).reason, "inline_plot");
  assert.equal(count(), before);
  assert.equal(metadata(t.assistantId).uiResources, undefined);
});

test("a vague question gets a second look once the answer shows it is visual", async () => {
  routeAnswer = (input) => (input.includes("ANSWER GIVEN") && /number line/.test(input) ? JSON.stringify({ kind: "VIEW", value: "picture", does: "move the closest example and see the margin" }) : "NONE");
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
  // A short follow-up names nothing to build, so it is not routed from the
  // question; it gets its one look when the answer exists.
  await until(() => progress(t)?.status === "waiting", "waiting for the answer");
  assert.equal(routeInputs.some((input) => input.includes("Call that distance gamma")), false, "no router call before the answer");
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "Gamma is the name the proof gives to the smallest distance between any training score and zero. ".repeat(3), metadata: { toolCalls: [] },
  });
  await until(() => routeInputs.some((input) => input.includes("Call that distance gamma")), "router saw the passage");
  const input = routeInputs.find((text) => text.includes("Call that distance gamma"));
  assert.match(input, /closest to zero/);
  const done = await until(() => progress(t)?.status === "none" && progress(t), "settles as none");
  assert.equal(done.reason, "not_helpful");
});

test("no view is added when the agent already drew the answer with its own visualizer", async () => {
  routeAnswer = VIEW;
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
  routeAnswer = VIEW;
  viewInputs.length = 0;
  const t = turn("show me what the curse of dimensionality is in this video https://youtu.be/BbYV8UfMJSA?si=abc");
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
  assert.equal(brief.match(/upload\.wikimedia\.org\/cube\.png/g).length, 1, "the cube stays in the answer, outside the list of permitted pictures");
  assert.doesNotMatch(brief.split("PICTURES (real images").at(-1), /cube\.png/);
});

test("a view is reviewed before it is shown, and a dropped one leaves the answer alone", async () => {
  routeAnswer = VIEW;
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

  reviewAnswer = "USEFUL: HELPFUL\nDROP: both options show the same case.";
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
    reviewAnswer = PASSED;
  }
});

test("picturesFor never lists a URL the conversation did not contain", () => {
  assert.deepEqual(answers.picturesFor("explain entropy", "", "Entropy measures disorder.", ["https://example.org/page"]), []);
  assert.deepEqual(
    answers.picturesFor("", "", "", ["https://example.org/plot.png"]),
    ["https://example.org/plot.png — an image source the answer used"],
  );
});

test("the builder can decline a view and a dead control never reaches a reader", async () => {
  const build = () => answers.generateView({ key: "qa:selective", model: "test", brief: "A possible calculation", pictureUrls: [], value: "explore" });
  try {
    let start = calls.length;
    viewAnswer = "NONE";
    assert.match((await build()).dropped, /not useful/);
    assert.deepEqual(calls.slice(start), ["view"], "a decline needs no repair or review");
    start = calls.length;
    viewAnswer = 'root = Col([Slider($x, 0, 10), Text("A fixed result")])\n$x = 5';
    assert.match((await build()).dropped, /no_effect/);
    assert.deepEqual(calls.slice(start), ["view", "view"], "one repair attempt before withholding");
  } finally {
    viewAnswer = PROGRAM;
  }
});

test("a correct view that adds nothing is not shown", async () => {
  routeAnswer = VIEW;
  reviewAnswer = "USEFUL: REDUNDANT";
  try {
    const t = turn("compare a 4000 and a 6000 loan over five years for me");
    await until(() => progress(t)?.status === "waiting", "view waiting for the answer");
    store.completeAssistantMessage({
      conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
      content: "A 4000 loan costs less in total than a 6000 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    const done = await until(() => progress(t)?.status === "none" && progress(t), "useless view settles");
    assert.equal(done.reason, "not_useful");
    assert.equal(done.usefulness, "REDUNDANT");
    assert.equal(metadata(t.assistantId).interactiveAnswer.usefulness, "REDUNDANT", "the class is kept for later counts");
    assert.equal((metadata(t.assistantId).uiResources ?? []).length, 0, "nothing is attached");
  } finally {
    reviewAnswer = PASSED;
  }
});

test("a short follow-up never gets a view, even when the router wants one", async () => {
  routeAnswer = VIEW;
  const views = calls.filter((call) => call === "view").length;
  const t = turn("so am i right");
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "Yes. OR and XOR each have exactly four input pairs, and each pair gives one point on the plane. ".repeat(3), metadata: { toolCalls: [] },
  });
  const done = await until(() => progress(t)?.status === "none" && progress(t), "settles as none");
  assert.equal(done.reason, "short_followup");
  assert.equal(calls.filter((call) => call === "view").length, views, "no view was generated");
});

test("named places get a strip of found photos under the opening paragraph", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.includes("en.wikipedia.org/api/rest_v1/page/summary/")) {
      const title = decodeURIComponent(href.split("/summary/")[1].split("?")[0]).replace(/_/g, " ");
      if (title === "Chain Bridge") return new Response("{}", { status: 404 });
      return Response.json({ type: "standard", title, thumbnail: { source: `https://upload.wikimedia.org/thumb/320px-${encodeURIComponent(title)}.jpg` } });
    }
    // Wikimedia serves only its standard thumbnail widths; a picture that does not load is not shown.
    if (href.includes("upload.wikimedia.org")) {
      return href.includes("/500px-") && !href.includes("Gell")
        ? new Response("jpeg", { headers: { "content-type": "image/jpeg" } })
        : new Response("bad size", { status: 400, headers: { "content-type": "text/html" } });
    }
    // The web image search is unreachable here: a name it would have served is left out.
    if (href.includes("duckduckgo.com")) return new Response("", { status: 403 });
    return realFetch(url, init);
  };
  routeAnswer = (input) => JSON.stringify(input.includes("ANSWER GIVEN")
    ? { kind: "PHOTOS", photos: ["Fisherman's Bastion", "Chain Bridge", "Gellért Hill", "Eiffel Tower"] }
    : { kind: "PHOTOS", photos: ["Budapest"] });
  try {
    const t = turn("what should I see in Budapest in one day");
    // Not announced: the strip appears if photos are found, and nothing promises it before.
    await until(() => progress(t)?.status === "waiting", "waiting for the answer");
    assert.equal(progress(t).kind, undefined);
    assert.equal(await answers.companionKindForTurn(t.conversation.id, t.clientMessageId, 500), null, "the main agent is told nothing");
    store.completeAssistantMessage({
      conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
      content: "Start at Fisherman's Bastion for the view over the river.\n\nThen walk across the Chain Bridge and climb Gellért Hill before sunset. The whole loop takes about five hours on foot.",
      metadata: { toolCalls: [] },
    });
    const ready = await until(() => progress(t)?.status === "ready" && progress(t), "photos ready");
    assert.equal(ready.kind, "photos");
    const resource = metadata(t.assistantId).uiResources.find((item) => item.id === ready.resourceId);
    // Only names the answer uses, and only those a photo was found for.
    assert.match(resource.data.program, /Figure\("https:[^"]+", "Fisherman's Bastion", "Wikipedia"/);
    // Its photo answered with an error page, so it is left out rather than shown blank.
    assert.doesNotMatch(resource.data.program, /Gellért Hill/);
    assert.doesNotMatch(resource.data.program, /Eiffel|Chain Bridge/);
    assert.match(resource.data.program, /500px-/);
    assert.equal(resource.data.placeAfter, "start at fisherman s bastion for");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a review verdict written as a page is read as a verdict, never shown as the view", async () => {
  // What the model really did under the view prompt: its reply dressed as openui-lang.
  const asPage = (verdict) => `root = Col([a, b])\na = Text("USEFUL: ${verdict}")\nb = Text("OK")`;
  assert.match(answers.reviewSystemPrompt(), /^You review a companion view/);
  assert.deepEqual(answers.reviewOutcome(asPage("ESSENTIAL"), PROGRAM, []), { program: PROGRAM, usefulness: "ESSENTIAL" });
  assert.deepEqual(answers.reviewOutcome(asPage("DECORATIVE"), PROGRAM, []), { dropped: "not useful: decorative", usefulness: "DECORATIVE" });
  assert.deepEqual(answers.reviewOutcome("USEFUL: HELPFUL\nOK", PROGRAM, []), { program: PROGRAM, usefulness: "HELPFUL" });
  const corrected = PROGRAM.replace("Loan calculator", "Loan cost");
  assert.deepEqual(answers.reviewOutcome(`USEFUL: HELPFUL\n${corrected}`, PROGRAM, []), { program: corrected, usefulness: "HELPFUL" });

  routeAnswer = VIEW;
  reviewAnswer = asPage("ESSENTIAL");
  try {
    const t = turn("compare a 1500 and a 2500 loan over six years for me");
    await until(() => progress(t)?.status === "waiting", "view waiting for the answer");
    store.completeAssistantMessage({
      conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
      content: "A 1500 loan costs less in total than a 2500 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    const ready = await until(() => progress(t)?.status === "ready" && progress(t), "view ready");
    const resource = metadata(t.assistantId).uiResources.find((item) => item.id === ready.resourceId);
    assert.equal(resource.title, "Loan calculator", "the built view is shown, not the verdict");
    assert.doesNotMatch(resource.data.program, /USEFUL/);
    // Nobody asked for this view, so a second reader graded it too; the more cautious grade is the one kept.
    assert.equal(ready.usefulness, "HELPFUL");
  } finally {
    reviewAnswer = PASSED;
  }
});

test("figures are looked for only in Gardens this chat is about and this user can read", () => {
  const other = Number(db.prepare("INSERT INTO users (username, email, password_hash) VALUES (?, ?, 'x')").run(`other-${Date.now()}`, `other-${Date.now()}@example.invalid`).lastInsertRowid);
  const garden = (owner, slug) => Number(db.prepare("INSERT INTO clusters (user_id, name, slug) VALUES (?, ?, ?)").run(owner, slug.toUpperCase(), slug).lastInsertRowid);
  const home = garden(userId, "telecom-qa");
  garden(userId, "math-qa");
  garden(userId, "unrelated-qa");
  garden(other, "private-qa");
  const conversation = { id: 1, public_id: "c", user_id: userId, surface: "garden_chat", default_garden_id: home, hook_id: null };
  // The chat's own Garden first, then Gardens the answer links to; never one that merely exists.
  assert.deepEqual(
    answers.gardensInScope(conversation, "See [13.1 Functions](/garden/math-qa?note=notes%2F13-1) and [theirs](/garden/private-qa?note=x)."),
    [{ slug: "telecom-qa", name: "TELECOM-QA" }, { slug: "math-qa", name: "MATH-QA" }],
  );
  assert.deepEqual(answers.gardensInScope({ ...conversation, default_garden_id: null }, "No links here."), []);
  assert.deepEqual(answers.gardensInScope({ ...conversation, default_garden_id: null },
    "![Lecture](/math-qa/assets/a.png) ![Hidden](/private-qa/assets/b.png)"), [{ slug: "math-qa", name: "MATH-QA" }]);
});

test("the builder cannot repeat an embedded photo from a source or a previous turn", () => {
  const photo = "https://example.test/a.jpg";
  const thumb = "https://example.test/thumb.jpg";
  const previous = "![Old photo](" + photo + ")";
  const gallery = '```image-results\n{"items":[{"image":"https://example.test/a.jpg","thumb":"https://example.test/thumb.jpg"}]}\n```';
  assert.deepEqual(answers.picturesFor("", previous, gallery, [photo, thumb]), []);
  assert.deepEqual(answers.picturesFor("", previous, "![Photo][id]\n\n[id]: " + photo, [photo]), []);
  assert.deepEqual(answers.picturesFor("", "", "![Photo](<" + photo + ">)", [photo]), []);
});

test("only visible pictures prevent a duplicate gallery", () => {
  assert.ok(answers.answerShowsImages("[![Lens](</math-qa/assets/a b.png>)](/garden/math-qa)"));
  assert.ok(answers.answerShowsImages("![Figure][local]\n\n[local]: /math-qa/assets/a.png"));
  assert.ok(answers.answerShowsImages('```image-results\n{"items":[{"image":"https://example.test/a.jpg"}]}\n```'));
  assert.equal(answers.answerShowsImages('```md\n![Example](a.jpg)\n```'), false);
  assert.equal(answers.answerShowsImages('```image-results\n{}\n```'), false);
});

test("an answer saved while the first look is still in flight still gets its second look", async () => {
  routeAnswer = (input) => (input.includes("ANSWER GIVEN") && /number line/.test(input) ? JSON.stringify({ kind: "VIEW", value: "picture", does: "move the closest example and see the margin" }) : "NONE");
  const t = turn("is this the margin? what is this, I don't get it at all");
  // No waiting for the question-only look: the agent answered at once.
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "Yes. Think of the scores on a number line with zero as the cutoff: the margin is how far the closest training example sits from zero. ".repeat(2),
    metadata: { toolCalls: [] },
  });
  const ready = await until(() => progress(t)?.status === "ready" && progress(t), "view after the second look");
  assert.equal(ready.kind, "view");
});

test("with no picture in the reader's documents, one drawn figure is tried and shown only if judged useful", async () => {
  const contentPath = fs.mkdtempSync(path.join(os.tmpdir(), "bb-figure-fallback-"));
  fs.mkdirSync(path.join(contentPath, "figures-qa", "sources"), { recursive: true });
  const before = process.env.QUARTZ_CONTENT_PATH;
  process.env.QUARTZ_CONTENT_PATH = contentPath;
  const gardenId = Number(db.prepare("INSERT INTO clusters (user_id, name, slug) VALUES (?, 'Figures QA', 'figures-qa')").run(userId).lastInsertRowid);
  const gardenTurn = (question) => {
    const t = turn(question);
    db.prepare("UPDATE conversations SET default_garden_id = ?, surface = 'garden_chat' WHERE id = ?").run(gardenId, t.conversation.id);
    return t;
  };
  const answer = "QPSK has four constellation points, one per quadrant, so each of the decision regions is one quadrant of the signal space. ".repeat(2);
  routeAnswer = (input) => (input.includes("ANSWER GIVEN") ? JSON.stringify({ kind: "NONE", figures: ["QPSK decision regions"] }) : "NONE");
  viewInputs.length = 0;
  try {
    const shown = gardenTurn("what do the decision regions of QPSK look like in the signal space");
    store.completeAssistantMessage({ conversationId: shown.conversation.id, clientMessageId: shown.clientMessageId, content: answer, metadata: { toolCalls: [] } });
    const ready = await until(() => progress(shown)?.status === "ready" && progress(shown), "drawn figure ready");
    assert.equal(ready.kind, "view");
    assert.equal(ready.usefulness, "HELPFUL");
    // The generator was asked for a figure of that subject, not for a page of controls.
    assert.match(viewInputs.at(-1), /figure: see this drawn: QPSK decision regions\. Draw the one figure a textbook would print/);

    reviewAnswer = "USEFUL: DECORATIVE";
    const withheld = gardenTurn("and what do the decision regions of QPSK look like when the noise is large");
    store.completeAssistantMessage({ conversationId: withheld.conversation.id, clientMessageId: withheld.clientMessageId, content: answer, metadata: { toolCalls: [] } });
    const done = await until(() => progress(withheld)?.status === "none" && progress(withheld), "useless figure withheld");
    assert.equal(done.reason, "not_useful");
    assert.equal((metadata(withheld.assistantId).uiResources ?? []).length, 0);
  } finally {
    reviewAnswer = PASSED;
    if (before === undefined) delete process.env.QUARTZ_CONTENT_PATH; else process.env.QUARTZ_CONTENT_PATH = before;
  }
});

test("an answer that already carries its own cards gets no second companion", async () => {
  routeAnswer = JSON.stringify({ kind: "PHOTOS", photos: ["Keychron C3 Pro"] });
  const views = calls.filter((call) => call === "view").length;
  const t = turn("recommend a good mechanical keyboard under 100 euros for me");
  const card = {
    schemaVersion: 1, kind: "product-search", renderer: "product-carousel", id: "product-search:qa1", title: "Products", createdAt: new Date().toISOString(),
    actions: ["open-details", "find-similar", "compare", "visit"],
    data: { query: "keyboard", products: [{ id: "product:qa1", title: "Keychron C3 Pro", merchant: "bol.com", url: "https://www.bol.com/nl/nl/p/keychron/1/", sourceIds: ["source:qa1"] }],
      sources: [{ id: "source:qa1", title: "Keychron C3 Pro", url: "https://www.bol.com/nl/nl/p/keychron/1/", site: "bol.com", accessedAt: new Date().toISOString() }] },
  };
  store.completeAssistantMessage({
    conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
    content: "I'd buy the Keychron C3 Pro: it is wired, has smooth red switches and costs under 100 euros at bol.com. ".repeat(2), metadata: { toolCalls: [], uiResources: [card] },
  });
  const done = await until(() => progress(t)?.status === "none" && progress(t), "settles as none");
  assert.equal(done.reason, "answer_has_cards");
  assert.equal(calls.filter((call) => call === "view").length, views);
  assert.deepEqual((metadata(t.assistantId).uiResources ?? []).map((item) => item.kind), ["product-search"]);
});

test("a view found confusing goes back to the builder once with the reason, instead of being thrown away", async () => {
  routeAnswer = VIEW;
  let reviews = 0;
  reviewAnswer = () => { reviews += 1; return reviews === 1 ? "USEFUL: CONFUSING\nWHY: the Compression stage draws the intake valve open" : PASSED; };
  viewInputs.length = 0;
  const views = calls.filter((call) => call === "view").length;
  try {
    const t = turn("compare a 1200 and a 2200 loan over seven years for me");
    store.completeAssistantMessage({
      conversationId: t.conversation.id, clientMessageId: t.clientMessageId,
      content: "A 1200 loan costs less in total than a 2200 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    const ready = await until(() => progress(t)?.status === "ready" && progress(t), "rebuilt view ready").catch((error) => { throw new Error(`${error.message}: now ${JSON.stringify(progress(t))}, reviews ${reviews}, calls ${calls.slice(-6).join(",")}`); });
    assert.equal(ready.usefulness, "HELPFUL");
    assert.equal(calls.filter((call) => call === "view").length, views + 2, "built, then rebuilt once");
    assert.equal(reviews, 2, "and the rebuilt page is reviewed again");
    assert.deepEqual(answers.reviewOutcome("USEFUL: CONFUSING\nWHY: the valve is open in the wrong stage", PROGRAM, []), { dropped: "not useful: confusing (the valve is open in the wrong stage)", usefulness: "CONFUSING" });

    // Confusing twice: nothing is shown, and it does not loop.
    reviews = 0;
    reviewAnswer = () => { reviews += 1; return "USEFUL: CONFUSING\nWHY: still wrong"; };
    const again = turn("compare a 1300 and a 2300 loan over eight years for me");
    store.completeAssistantMessage({
      conversationId: again.conversation.id, clientMessageId: again.clientMessageId,
      content: "A 1300 loan costs less in total than a 2300 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    const done = await until(() => progress(again)?.status === "none" && progress(again), "withheld after one rebuild");
    assert.equal(done.reason, "not_useful");
    assert.equal(reviews, 2);
  } finally {
    reviewAnswer = PASSED;
  }
});

test("an automatic view holds the notification through review and reports its loading phase", async () => {
  routeAnswer = VIEW;
  inbox.ensureChatNotificationSchema(db);
  inbox.ensureChatNotificationBaseline(db, userId);
  const quiet = turn("compare a 1400 and a 2400 loan over nine years for me");
  await until(() => progress(quiet)?.status === "waiting", "waiting for the answer");
  assert.equal(progress(quiet).kind, undefined);
  assert.equal(await answers.companionKindForTurn(quiet.conversation.id, quiet.clientMessageId, 300), null);
  const announced = () => inbox.listPendingChatNotifications(db, userId).some(item => item.id === `msg_${quiet.assistantId}`);
  let reviewPhase;
  reviewAnswer = () => {
    reviewPhase = [progress(quiet)?.status, progress(quiet)?.kind, metadata(quiet.assistantId).interactiveAnswer.status, announced()];
    return PASSED;
  };
  store.completeAssistantMessage({
    conversationId: quiet.conversation.id, clientMessageId: quiet.clientMessageId,
    content: "A 1400 loan costs less in total than a 2400 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
  });
  assert.equal(announced(), false, "no notification between the text save and the scheduler");
  const ready = await until(() => progress(quiet)?.status === "ready" && progress(quiet), "view ready");
  reviewAnswer = PASSED;
  assert.deepEqual(reviewPhase, ["generating", "view", "generating", false]);
  assert.equal(announced(), true);
  assert.equal(ready.kind, "view");

  // Asked for: it is announced from the start.
  const loud = turn("show me how a 1500 and a 2500 loan compare over ten years");
  await until(() => progress(loud)?.status === "waiting" && progress(loud).kind === "view", "announced while waiting");
  store.completeAssistantMessage({
    conversationId: loud.conversation.id, clientMessageId: loud.clientMessageId,
    content: "A 1500 loan costs less in total than a 2500 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
  });
  await until(() => progress(loud)?.status === "ready", "view ready");
});

test("a figure in the reader's own documents takes the place of a view nobody asked for", async () => {
  const contentPath = fs.mkdtempSync(path.join(os.tmpdir(), "bb-document-figure-"));
  const garden = path.join(contentPath, "loops-qa");
  fs.mkdirSync(path.join(garden, "assets"), { recursive: true });
  fs.mkdirSync(path.join(garden, "sources"), { recursive: true });
  // A 1 by 1 PNG, embedded in a source note with a caption that names the subject.
  fs.writeFileSync(path.join(garden, "assets", "loops.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwGAZJ2wOAAAAABJRU5ErkJggg==", "base64"));
  fs.writeFileSync(path.join(garden, "sources", "lecture-4.md"), "---\ntitle: Lecture 4\n---\n\n# Lecture 4\n\n![Magnetic field lines around two parallel current loops](/loops-qa/assets/loops.png)\n");
  const before = process.env.QUARTZ_CONTENT_PATH;
  process.env.QUARTZ_CONTENT_PATH = contentPath;
  const gardenId = Number(db.prepare("INSERT INTO clusters (user_id, name, slug) VALUES (?, 'Loops QA', 'loops-qa')").run(userId).lastInsertRowid);
  const answer = "Between two parallel current loops the magnetic field lines run nearly straight along the shared axis and bulge outward beyond the loops. ".repeat(2);
  routeAnswer = JSON.stringify({ kind: "VIEW", value: "mechanism", does: "move the loops apart and watch the field", figures: ["magnetic field lines"] });
  const views = calls.filter((call) => call === "view").length;
  try {
    const quiet = turn("how do the magnetic field lines of two parallel current loops look and why", undefined, gardenId);
    store.completeAssistantMessage({ conversationId: quiet.conversation.id, clientMessageId: quiet.clientMessageId, content: answer, metadata: { toolCalls: [] } });
    const ready = await until(() => progress(quiet)?.status === "ready" && progress(quiet), "document figure shown");
    assert.equal(ready.kind, "photos");
    const resource = metadata(quiet.assistantId).uiResources.find((item) => item.id === ready.resourceId);
    assert.match(resource.data.program, /Figure\("\/loops-qa\/assets\/loops\.png", "Magnetic field lines around two parallel current loops"/);
    // The view is built while the figure is being chosen (waiting for the choice first cost about ten seconds on every view); it is never shown.
    assert.ok(calls.filter((call) => call === "view").length <= views + 1);
    assert.equal(metadata(quiet.assistantId).uiResources.filter((item) => item.kind === "openui-answer").length, 1, "only the figure is attached");

    const illustrated = turn("how do the magnetic field lines of two parallel current loops look and why", undefined, gardenId);
    store.completeAssistantMessage({ conversationId: illustrated.conversation.id, clientMessageId: illustrated.clientMessageId,
      content: answer + "\n\n![Field lines](</loops-qa/assets/loops.png>)" });
    await until(() => progress(illustrated)?.status === "none", "already illustrated");
    assert.equal(progress(illustrated).reason, "answer_has_images");
    assert.equal(metadata(illustrated.assistantId).uiResources, undefined);

    // Asked to be shown something to play with: the view is built, the document figure does not replace it.
    const asked = turn("show me an interactive view of how the magnetic field lines of two parallel current loops look", undefined, gardenId);
    store.completeAssistantMessage({ conversationId: asked.conversation.id, clientMessageId: asked.clientMessageId, content: answer, metadata: { toolCalls: [] } });
    const built = await until(() => progress(asked)?.status === "ready" && progress(asked), "asked-for view built");
    assert.equal(built.kind, "view");
  } finally {
    if (before === undefined) delete process.env.QUARTZ_CONTENT_PATH; else process.env.QUARTZ_CONTENT_PATH = before;
  }
});

test("a view nobody asked for must also pass a second, independent reader", async () => {
  routeAnswer = VIEW;
  const readers = () => calls.filter((call) => call === "reader").length;
  let before = readers();
  // Not asked for, and the second reader finds it decorative: the review alone had passed it.
  readerAnswer = "USEFUL: DECORATIVE\nA fixed figure of the topic, not of what was asked.";
  try {
    const withheld = turn("compare a 1600 and a 2600 loan over eleven years for me");
    store.completeAssistantMessage({
      conversationId: withheld.conversation.id, clientMessageId: withheld.clientMessageId,
      content: "A 1600 loan costs less in total than a 2600 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    const done = await until(() => progress(withheld)?.status === "none" && progress(withheld), "withheld by the second reader");
    assert.equal(done.reason, "not_useful");
    assert.equal(done.usefulness, "DECORATIVE");
    assert.equal(readers(), before + 1);
    assert.equal((metadata(withheld.assistantId).uiResources ?? []).length, 0);

    // Asked to be shown: the user wants it, so the review decides and no second reader is asked.
    before = readers();
    const asked = turn("show me how a 1700 and a 2700 loan compare over twelve years");
    store.completeAssistantMessage({
      conversationId: asked.conversation.id, clientMessageId: asked.clientMessageId,
      content: "A 1700 loan costs less in total than a 2700 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    await until(() => progress(asked)?.status === "ready", "asked-for view shown");
    // One reader reads it while the review runs; a "decorative" from that reader does not withhold what was asked for.
    assert.equal(readers(), before + 1);
  } finally {
    readerAnswer = "USEFUL: HELPFUL\nThe reader can change the amount.";
  }
});

test("by default an unasked view is checked by the reader alone, with one rebuild when it is confusing", async () => {
  routeAnswer = VIEW;
  const count = (kind) => calls.filter((call) => call === kind).length;
  delete process.env.BREADBOARD_VIEW_UNASKED_CHECK;
  try {
    // Useful at first read: shown without a review call, which was most of the wait.
    let before = { review: count("review"), reader: count("reader"), view: count("view") };
    const quick = turn("compare a 1800 and a 2800 loan over thirteen years for me");
    store.completeAssistantMessage({
      conversationId: quick.conversation.id, clientMessageId: quick.clientMessageId,
      content: "A 1800 loan costs less in total than a 2800 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    const ready = await until(() => progress(quick)?.status === "ready" && progress(quick), "shown on the reader's word");
    // The wait a reader had is kept with the message, step by step.
    const kept = metadata(quick.assistantId).interactiveAnswer.timings;
    assert.deepEqual(Object.keys(kept).filter((step) => ["build_started", "built", "checked", "shown"].includes(step)), ["build_started", "built", "checked", "shown"]);
    assert.ok(kept.shown >= kept.built && kept.built >= kept.build_started);
    assert.equal(ready.usefulness, "HELPFUL");
    assert.equal(count("review"), before.review, "no review call");
    // Two readers, asked at the same time.
    assert.equal(count("reader"), before.reader + 2);

    // Confusing: the reason goes back to the builder once, and the rebuilt page is read again.
    before = { review: count("review"), reader: count("reader"), view: count("view") };
    // One of the two readers finds it confusing: that is enough to send it back. Both pass the rebuilt page.
    const confusing = "USEFUL: CONFUSING\nThe legend says +1 where the page draws the negative side.";
    const helpful = "USEFUL: HELPFUL\nThe reader can change the amount.";
    const replies = [helpful, confusing, helpful, helpful];
    // The fake model answers at once, so the two reads are scripted rather than swapped between polls.
    readerAnswer = () => replies.shift();
    const rebuilt = turn("compare a 1900 and a 2900 loan over fourteen years for me");
    store.completeAssistantMessage({
      conversationId: rebuilt.conversation.id, clientMessageId: rebuilt.clientMessageId,
      content: "A 1900 loan costs less in total than a 2900 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    await until(() => progress(rebuilt)?.status === "ready", "shown after one rebuild");
    assert.equal(count("view"), before.view + 2, "built twice");
    assert.equal(count("reader"), before.reader + 4);
    assert.equal(count("review"), before.review);

    // Still confusing after the rebuild: nothing is shown.
    readerAnswer = "USEFUL: CONFUSING\nThe second example is not the answer's.";
    const withheld = turn("compare a 2000 and a 3000 loan over fifteen years for me");
    store.completeAssistantMessage({
      conversationId: withheld.conversation.id, clientMessageId: withheld.clientMessageId,
      content: "A 2000 loan costs less in total than a 3000 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    const none = await until(() => progress(withheld)?.status === "none" && progress(withheld), "withheld");
    assert.equal(none.usefulness, "CONFUSING");
    assert.equal((metadata(withheld.assistantId).uiResources ?? []).length, 0);
  } finally {
    process.env.BREADBOARD_VIEW_UNASKED_CHECK = "both";
    readerAnswer = "USEFUL: HELPFUL\nThe reader can change the amount.";
  }
});

test("an asked-for view the review passed is rebuilt once when an independent reader finds it confusing", async () => {
  routeAnswer = VIEW;
  const count = (kind) => calls.filter((call) => call === kind).length;
  const before = { view: count("view"), reader: count("reader") };
  const replies = ["USEFUL: CONFUSING\nThe chart plots negative counts on an unlabeled scale.", "USEFUL: HELPFUL\nThe reader can change the amount."];
  readerAnswer = () => replies.shift() ?? "USEFUL: HELPFUL\nFine.";
  try {
    const asked = turn("show me how a 2100 and a 3100 loan compare over sixteen years");
    store.completeAssistantMessage({
      conversationId: asked.conversation.id, clientMessageId: asked.clientMessageId,
      content: "A 2100 loan costs less in total than a 3100 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
    });
    await until(() => progress(asked)?.status === "ready", "shown after the rebuild");
    assert.equal(count("view"), before.view + 2, "built twice");
    assert.equal(count("reader"), before.reader + 2, "read once per draft");
  } finally {
    readerAnswer = "USEFUL: HELPFUL\nThe reader can change the amount.";
  }
});

test("one 502 from the gateway does not lose the view", async () => {
  routeAnswer = VIEW;
  failNextWith502 = "view";
  const asked = turn("show me how a 2200 and a 3200 loan compare over seventeen years");
  store.completeAssistantMessage({
    conversationId: asked.conversation.id, clientMessageId: asked.clientMessageId,
    content: "A 2200 loan costs less in total than a 3200 loan at the same rate. ".repeat(4), metadata: { toolCalls: [] },
  });
  await until(() => progress(asked)?.status === "ready", "shown after the retry");
  assert.equal(failNextWith502, null, "the failed call happened");
});
