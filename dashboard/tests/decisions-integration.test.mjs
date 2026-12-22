import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { after, test } from "node:test";
import { DECISIONS_MODEL } from "../src/lib/ai-models.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-decisions-"));
process.env.BREADBOARD_DATA_DIR = tmp;
process.env.OPENAI_LOCAL_BASE_URL = "http://127.0.0.1:8765/v1";
let signedIn = true;
const originalFetch = globalThis.fetch;
const hooks = registerHooks({
  resolve(id, context, next) {
    function fixture(source) {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    }
    if (id === "server-only") return fixture("");
    if (id.endsWith("sim/blocks/registry.ts"))
      return fixture(
        'export const getAllBlocks=()=>{throw Error("Unexpected workflow lookup")}; export const getBlock=getAllBlocks;',
      );
    if (id.endsWith("hooks/chat-completed.ts"))
      return fixture("export const fireSuccessfulChatHooks=async()=>{}");
    if (id.endsWith("hooks/lifecycle.ts")) return fixture("export const fireLifecycleHooks=async()=>{}");
    if (id.endsWith("/server-auth.ts") || id.endsWith("/server-auth"))
      return fixture(`
        export const requireUserId=()=>globalThis.decisionsTestUser();
        export const requireReadableClusterFromSlug=()=>{throw Error("Unexpected content lookup")};
        export const routeErrorResponse=(error)=>Response.json({error:error.message},{status:error.status??500});
        export class RouteError extends Error {}
      `);
    if (id === "next/server") return next("next/server.js", context);
    if (id.startsWith(".") && !path.extname(id) && context.parentURL?.endsWith(".ts")) {
      const source = new URL(id + ".ts", context.parentURL);
      if (fs.existsSync(source)) return next(source.href, context);
    }
    if (id.startsWith("@/"))
      return next(
        new URL("../src/" + id.slice(2) + (id.endsWith(".ts") ? "" : ".ts"), import.meta.url).href,
        context,
      );
    return next(id, context);
  },
});
globalThis.decisionsTestUser = async () => {
  if (!signedIn) throw Object.assign(new Error("Sign in"), { status: 401, code: "unauthorized" });
  return 1;
};
const { default: db } = await import("../src/lib/db.ts");
const store = await import("../src/lib/conversations/store.ts");
const { POST } = await import("../src/app/api/decisions/route.ts");
const direct = await import("../src/lib/conversations/direct-turn-service.ts");
db.prepare(
  "INSERT INTO users(id,username,email,password_hash) VALUES (1,'decision','decision@example.test','x')",
).run();
after(async () => {
  globalThis.fetch = originalFetch;
  delete globalThis.decisionsTestUser;
  await new Promise((resolve) => setImmediate(resolve));
  db.close();
  hooks.deregister();
  assert.equal(path.dirname(tmp), path.resolve(os.tmpdir()));
  assert.ok(path.basename(tmp).startsWith("breadboard-decisions-"));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function mockProvider(answer) {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "http://127.0.0.1:8765/v1/responses");
    const body = JSON.parse(init.body);
    const text = await answer(body, init.signal);
    return Response.json({
      status: "completed",
      model: "gpt-6-luna",
      instructions: body.instructions,
      tools: [],
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    });
  };
}
const invoke = (body) =>
  POST(new Request("http://localhost/api/decisions", { method: "POST", body: JSON.stringify(body) }));
const liveGateway = process.env.BREADBOARD_DECISIONS_TEST_GATEWAY;
if (liveGateway) {
  test("live Luna through the standalone route and a saved chat", async (t) => {
    const url = new URL(liveGateway);
    assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.protocol, "http:");
    const originalBase = process.env.OPENAI_LOCAL_BASE_URL;
    process.env.OPENAI_LOCAL_BASE_URL = url.origin + "/v1";
    try {
      const start = performance.now();
      const response = await invoke({ question: "Is 7 a prime number?" });
      const result = await response.json();
      assert.equal(response.status, 200, result.error);
      assert.equal(result.usage.apiCalls, 1);
      assert.equal(result.answers[0].probability, 1);
      t.diagnostic("Standalone decision took " + Math.round(performance.now() - start) + " ms");
      const conversation = store.createConversation({
        userId: 1,
        title: "Synthetic live test",
        surface: "dashboard_terminal",
      });
      const chatStart = performance.now();
      const turn = await direct.startDirectProviderTurn({
        request: new Request("http://localhost/direct"),
        conversation,
        surface: conversation.surface,
        clientMessageId: "live-choice",
        model: DECISIONS_MODEL,
        text: JSON.stringify({ type: "choice", question: "Which number is larger?", options: [42, 73] }),
      });
      assert.match(await turn.text(), /"type":"delta","text":"73"/);
      const answer = store.listConversationTranscript(conversation.id).at(-1);
      assert.equal(JSON.parse(answer.metadata).decisionAnswers[0].choice, 73);
      t.diagnostic("Saved decision took " + Math.round(performance.now() - chatStart) + " ms");
      const school = store.createConversation({
        userId: 1,
        title: "Binary questions",
        surface: "dashboard_terminal",
      });
      for (const [index, text] of [
        "should i quit being  student",
        "leaving school entirely",
        "asnwer yes or no should i quit being a student and leave school entirely",
      ].entries()) {
        const reply = await direct.startDirectProviderTurn({
          request: new Request("http://localhost/direct"),
          conversation: school,
          surface: school.surface,
          clientMessageId: "school-" + index,
          model: DECISIONS_MODEL,
          text,
        });
        const saved = store.listConversationTranscript(school.id).at(-1);
        assert.match(saved.content, /^(Yes|No)$/);
        assert.ok((await reply.text()).includes(JSON.stringify({ type: "delta", text: saved.content })));
        t.diagnostic("School turn " + (index + 1) + " returned " + saved.content);
      }
    } finally {
      process.env.OPENAI_LOCAL_BASE_URL = originalBase;
    }
  });
}
test("Garden and knowledge chats answer an unrelated question without including the current page or history", async () => {
  const garden = await import("../src/app/api/chat/route.ts");
  const knowledge = await import("../src/app/api/knowledge-chat/route.ts");
  db.prepare("INSERT INTO clusters(id, user_id, name, slug) VALUES (10, 1, 'Garden', 'garden')").run();
  const chatSessionId = Number(
    db
      .prepare(
        "INSERT INTO chat_sessions(cluster_id,user_id,title,history_surface) VALUES(10,1,'Decision','garden_chat')",
      )
      .run().lastInsertRowid,
  );
  const request = {
    clusterSlug: "garden",
    chatSessionId,
    clientMessageId: "garden-decision",
    model: DECISIONS_MODEL,
    activeMarkdown: { title: "Private page", slug: "unrelated", content: "Unrelated text" },
    messages: [
      { role: "assistant", content: "Prior message" },
      { role: "user", content: "Is 7 prime?" },
    ],
  };
  let calls = 0;
  mockProvider(async (body) => {
    calls++;
    const data = JSON.parse(body.input[0].content[0].text);
    assert.equal(data.request, "Is 7 prime?");
    assert.equal(data.evidence, undefined);
    assert.equal(data.context, undefined);
    assert.equal(data.historyAvailable, undefined);
    assert.doesNotMatch(JSON.stringify(body), /Unrelated text|Private page|Prior message/);
    return '{"action":"evaluate","results":[{"type":"predicate","probability":100}]}';
  });
  for (const route of [garden, knowledge]) {
    const response = await route.POST(
      new Request("http://localhost/api/chat", { method: "POST", body: JSON.stringify(request) }),
    );
    const text = await response.text();
    assert.equal(response.status, 200, text.slice(0, 200));
    assert.match(text, /"type":"delta","text":"Yes"/);
  }
  assert.equal(calls, 2);
  const chat = store.ensureConversationForLegacyChatSession(chatSessionId, 1);
  assert.equal(store.listConversationTranscript(chat.id).at(-1).status, "complete");
});
test("POST /api/decisions authenticates before invoking Luna and validates a batch", async () => {
  let calls = 0;
  mockProvider(async () => {
    calls++;
    return "73";
  });
  signedIn = false;
  const question = { type: "predicate", instructions: "Is the statement true?" };
  assert.equal((await invoke(question)).status, 401);
  signedIn = true;
  assert.equal((await invoke({ ...question, tools: ["test"] })).status, 400);
  assert.equal(calls, 0);
  const response = await invoke({ questions: [question] });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).answers[0].probability, 0.73);
  assert.equal(calls, 1);
});
test("plain POST is stateless, uses one pass and accepts images alongside a question", async () => {
  const image = "data:image/png;base64,QUJD";
  let calls = 0;
  mockProvider(async (body) => {
    calls++;
    const content = body.input[0].content;
    assert.deepEqual(JSON.parse(content[0].text), {
      request: "Is the disk blue?",
      evidence: "Look at the disk.",
    });
    assert.equal(content[1].image_url, image);
    return '{"action":"evaluate","results":[{"type":"predicate","probability":98}]}';
  });
  const request = { question: "Is the disk blue?", input: "Look at the disk.", images: [image] };
  assert.equal((await invoke({ ...request, history: true })).status, 400);
  assert.equal((await invoke({ ...request, images: ["file:///image.png"] })).status, 400);
  const reply = await invoke(request);
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).answers[0].probability, 0.98);
  assert.equal(calls, 1);
});
test("a reserved first decision, a follow-up, and a failed turn persist with usage and model identity", async () => {
  const text = '{"type":"choice","question":"Which?","choices":["one","two"]}';
  const chat = store.createConversationWithInitialTurn({
    conversation: { userId: 1, title: "Test", surface: "dashboard_terminal" },
    turn: {
      surface: "dashboard_terminal",
      clientMessageId: "decision-1",
      content: text,
      metadata: { decisionTurn: true },
    },
  }).conversation;
  function send(id, prompt, retry = false) {
    return direct.startDirectProviderTurn({
      request: new Request("http://localhost/direct"),
      conversation: chat,
      surface: chat.surface,
      clientMessageId: id,
      text: prompt,
      model: DECISIONS_MODEL,
      retry,
    });
  }
  mockProvider(async () => JSON.stringify({ weights: [12, 88], confidence: 81 }));
  const first = await send("decision-1", text, true);
  assert.match(await first.text(), /"type":"delta","text":"two"/);
  let rows = store.listConversationTranscript(chat.id);
  const answer = rows.at(-1);
  assert.equal(answer.status, "complete");
  assert.equal(JSON.parse(answer.metadata).model, DECISIONS_MODEL);
  assert.equal(JSON.parse(answer.metadata).interactiveAnswer.status, "none");
  assert.equal(JSON.parse(answer.token_usage).totalTokens, 12);
  await assert.rejects(send("decision-1", text), { status: 409 });
  let calls = 0;
  mockProvider(async (body) => {
    calls++;
    const data = JSON.parse(body.input[0].content[0].text);
    if (calls === 1) {
      assert.equal(data.context, undefined);
      return '{"action":"context"}';
    }
    assert.match(data.context, /two/);
    return '{"action":"evaluate","results":[{"type":"choice","choices":["one","two"],"weights":[0,100],"confidence":100}]}';
  });
  assert.match(await (await send("decision-2", "What was selected?")).text(), /"type":"delta","text":"two"/);
  assert.equal(calls, 2);
  mockProvider(async () => "malformed");
  await assert.rejects(send("decision-3", text), { status: 502 });
  rows = store.listConversationTranscript(chat.id);
  assert.equal(rows.at(-1).status, "failed");
  mockProvider(async () => '{"weights":[80,20],"confidence":90}');
  assert.match(await (await send("decision-3", text, true)).text(), /"type":"delta","text":"one"/);
  assert.equal(store.listConversationTranscript(chat.id).at(-1).status, "complete");
  mockProvider(async (body) => {
    const request = JSON.parse(body.input[0].content[0].text);
    assert.deepEqual(request, { request: "Should I quit my job?", chatAvailable: true });
    return "26";
  });
  assert.match(
    await (await send("decision-4", "Should I quit my job?")).text(),
    /"type":"delta","text":"No"/,
  );
  assert.equal(store.listConversationTranscript(chat.id).at(-1).content, "No");
  let followupCalls = 0;
  mockProvider(async (body) => {
    followupCalls++;
    const request = JSON.parse(body.input[0].content[0].text);
    assert.deepEqual(request, {
      request: "Should I quit my job?\nUser clarification: leaving the company entirely",
    });
    return "80";
  });
  const followup = await send("decision-5", "leaving the company entirely");
  assert.match(await followup.text(), /"type":"delta","text":"Yes"/);
  assert.equal(store.listConversationTranscript(chat.id).at(-1).content, "Yes");
  assert.equal(followupCalls, 1);
});
test("Stop cancels the real provider signal and releases the conversation slot", async () => {
  const conversation = store.createConversation({ userId: 1, title: "Stop", surface: "dashboard_terminal" });
  const started = Promise.withResolvers();
  mockProvider(async (_body, signal) => {
    started.resolve();
    return new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  const result = direct.startDirectProviderTurn({
    request: new Request("http://localhost/direct"),
    conversation,
    surface: conversation.surface,
    clientMessageId: "stop-test",
    text: "Choose",
    model: DECISIONS_MODEL,
  });
  await Promise.race([started.promise, result]);
  assert.equal(direct.abortDirectProviderTurn(conversation.id).clientMessageId, "stop-test");
  await assert.rejects(result, { status: 409 });
  assert.equal(direct.abortDirectProviderTurn(conversation.id), null);
  assert.equal(store.listConversationTranscript(conversation.id).at(-1).status, "aborted");
});
