import test from "node:test";
import assert from "node:assert/strict";
import { parseDecisionTask } from "../src/lib/decisions/contract.ts";
import { evaluateDecisions } from "../src/lib/decisions/evaluate.ts";
import { decideChat, decisionEventStream } from "../src/lib/decisions/chat.ts";
import { DECISIONS_MODEL, formatAssistantModelName, groupAssistantModels } from "../src/lib/ai-models.ts";

const first = "data:image/png;base64,QUJD",
  second = "data:image/png;base64,REVG";
function local(respond) {
  const calls = [];
  const controller = new AbortController();
  const transport = {
    baseURL: "http://localhost:8765/v1",
    signal: controller.signal,
    fetcher: async (url, init) => {
      assert.equal(url, "http://localhost:8765/v1/responses");
      const body = JSON.parse(init.body);
      assert.equal(body.model, "gpt-6-luna");
      assert.equal(body.council, false);
      assert.equal(body.allow_model_fallback, false);
      assert.deepEqual(body.tools, []);
      assert.equal(body.tool_choice, "none");
      assert.equal(body.input.length, 1);
      assert.equal(body.input[0].role, "user");
      assert.equal(body.store, false);
      assert.equal(body.previous_response_id, undefined);
      const message = JSON.parse(body.input[0].content[0].text);
      calls.push({ message, body, session: init.headers["X-Session-Id"] });
      const result = await respond(message, calls.length, init.signal);
      if (result instanceof Response) return result;
      return Response.json({
        status: "completed",
        instructions: body.instructions,
        model: body.model,
        tools: [],
        output: [
          {
            type: "message",
            role: "assistant",
            content: [
              { type: "output_text", text: typeof result === "string" ? result : JSON.stringify(result) },
            ],
          },
        ],
        usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
      });
    },
  };
  return { calls, transport, controller };
}
const choice = { type: "choice", question: "Which?", options: [true, "true"] };

test("Decisions is a distinct first group even when free models and OpenAI arrive first", () => {
  assert.equal(formatAssistantModelName(DECISIONS_MODEL), "Decisions v1");
  const groups = groupAssistantModels(["gpt-6-luna", "freellmapi/auto", DECISIONS_MODEL]);
  assert.deepEqual(
    groups.map((g) => g.vendorLabel),
    ["Decisions API", "Free LLM API", "OpenAI"],
  );
});
test("shared evidence and images, typed values, weighted levels and ordered concurrent results", async () => {
  const { calls, transport } = local(async (task) => {
    if (task.question === "Fact?") {
      await new Promise((r) => setTimeout(r, 15));
      return "75";
    }
    if (task.question === "Which?") return { weights: [5, 95], confidence: 87 };
    if (task.question === "Rate") return { weights: [10, 70, 20], confidence: 61 };
    if (task.question === "Points") return { weights: [75, 25], confidence: 73 };
    return "X";
  });
  const result = await evaluateDecisions(
    parseDecisionTask({
      input: [
        { type: "input_text", text: "A note" },
        { type: "input_image", image_url: first },
      ],
      questions: [
        { type: "predicate", instructions: "Fact?", name: "fact" },
        { ...choice, images: [second] },
        {
          type: "score",
          question: "Rate",
          levels: ["low", { label: "mid", description: "Partial" }, "high"],
        },
        { type: "score", question: "Points", options: [2, 8] },
        { type: "predicate", question: "Refuse" },
      ],
    }),
    transport,
  );
  assert.deepEqual(result.answers[0], { name: "fact", type: "predicate", probability: 0.75 });
  assert.equal(result.answers[1].choice, "true");
  assert.equal(result.answers[1].probabilities[0].value, true);
  assert.equal(result.answers[1].confidence, 0.87);
  assert.equal(result.answers[2].score, 1.1);
  assert.equal(result.answers[3].score, 3.5);
  assert.equal(result.answers[4].type, "refusal");
  assert.equal(result.usage.totalTokens, 100);
  assert.equal(result.usage.apiCalls, 5);
  assert.equal(new Set(calls.map((c) => c.session)).size, 5);
  for (const { message, body } of calls) {
    assert.equal(message.evidence, "A note");
    assert.deepEqual(
      body.input[0].content.slice(1).map((p) => p.image_url),
      message.question === "Which?" ? [first, second] : [first],
    );
  }
});
test("reject malformed inputs, unknown fields, remote images, ambiguous or empty options", () => {
  for (const invalid of [
    {},
    { questions: [] },
    { ...choice, model: "gpt-6-luna" },
    { ...choice, options: [] },
    { ...choice, options: ["x", "x"] },
    { ...choice, choices: ["x"] },
    { ...choice, tools: [{}] },
    { ...choice, images: ["https://example.com/image.jpg"] },
    { ...choice, images: ["data:image/png;base64,@@@@"] },
    {
      questions: [
        { ...choice, name: "q" },
        { ...choice, name: "q" },
      ],
    },
    { type: "predicate", instructions: "" },
    { type: "score", instructions: "Rate", levels: ["one"] },
    { type: "score", instructions: "Rate", options: ["a", "b"] },
  ]) {
    assert.throws(() => parseDecisionTask(invalid), { status: 400 });
  }
});
test("a typed chat bypasses planning and memory, even on an attached image", async () => {
  const { transport, calls } = local(() => ({ weights: [10, 90], confidence: 77 }));
  const reply = await decideChat(
    {
      text: JSON.stringify(choice),
      attachments: [{ type: "image", dataUrl: first, name: "a.png" }],
      context: async () => assert.fail("Unexpected memory lookup"),
    },
    transport,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0].message.options.map((o) => o.value),
    [true, "true"],
  );
  assert.equal(calls[0].body.input[0].content[1].image_url, first);
  assert.equal(reply.text, '"true"');
  const events = await decisionEventStream(reply).text();
  assert.match(events, /decisions\/decisions-v1/);
  assert.match(events, /data: \[DONE\]/);
});
test("a follow-up can request this conversation once without searching older chats", async () => {
  const { calls, transport } = local((message, n) =>
    n === 1
      ? { action: "context" }
      : { action: "evaluate", results: [{ type: "predicate", probability: 88 }] },
  );
  let reads = 0;
  const result = await decideChat(
    {
      text: "What about the second offer we discussed?",
      context: async () => {
        reads++;
        return "Preference for short commutes.";
      },
      history: async () => assert.fail("Unexpected history lookup"),
    },
    transport,
  );
  assert.equal(result.text, "Yes");
  assert.equal(reads, 1);
  assert.equal(calls[0].message.context, undefined);
  assert.match(calls[1].message.context, /commutes/);
  assert.equal(calls[1].message.chatAvailable, undefined);
  assert.equal(calls[1].message.historyAvailable, undefined);
  assert.equal(result.usage.apiCalls, 2);
});
test("plain-language comparison uses one call, with images in order and no history read", async () => {
  const { calls, transport } = local(() => ({
    action: "evaluate",
    results: [{ ...choice, confidence: 80, weights: [100, 0] }],
  }));
  const never = async () => assert.fail("Unexpected context lookup");
  const result = await decideChat(
    {
      text: "Pick the boolean.",
      context: never,
      history: never,
      attachments: [first, second].map((dataUrl) => ({ type: "image", dataUrl, name: "image.png" })),
    },
    transport,
  );
  assert.equal(result.answers[0].choice, true);
  assert.equal(result.usage.totalTokens, 20);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message.request, "Pick the boolean.");
  assert.equal(calls[0].message.context, undefined);
  for (const { body } of calls)
    assert.deepEqual(
      body.input[0].content.slice(1).map((p) => p.image_url),
      [first, second],
    );
});
test("a natural batch keeps result order and the actual numeric rating scale", async () => {
  const { calls, transport } = local(() => ({
    action: "evaluate",
    results: [
      { type: "predicate", probability: 0 },
      { type: "predicate", probability: 100 },
      { type: "score", levels: [1, 2, 3, 4, 5], weights: [0, 0, 0, 10, 90], confidence: 87 },
    ],
  }));
  const result = await decideChat({ text: "Is 9 even? Is 3 odd? Rate this from 1 to 5." }, transport);
  assert.equal(calls.length, 1);
  assert.equal(result.text, "No\n\nYes\n\n4.9");
  assert.deepEqual(
    result.answers.map((a) => a.score ?? a.probability),
    [0, 1, 4.9],
  );
});
test("empty history still ends with a decision, with no second lookup", async () => {
  const { calls, transport } = local((_, n) => (n === 1 ? { action: "history" } : "17"));
  const result = await decideChat(
    { text: "Should I switch jobs based on my previous chats?", history: async () => "" },
    transport,
  );
  assert.equal(result.text, "No");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].message.historyAvailable, undefined);
});
test("binary requests yield a single verdict even with incomplete evidence, in one call", async () => {
  for (const [text, output, expected] of [
    ["should i quit being  student", "28", "No"],
    ["asnwer yes or no should i quit being a student and leave school entirely", "16", "No"],
    ["Should I accept the job offer?", "71", "Yes"],
    ["Yes/no only. Is it blue?", "100", "Yes"],
    ["Should I take the earlier train?", "X", "X"],
  ]) {
    const { calls, transport } = local(() => output);
    const reply = await decideChat(
      { text, context: async () => assert.fail("no context needed") },
      transport,
    );
    assert.equal(reply.text, expected);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message.request, text);
    assert.deepEqual(
      (await decisionEventStream(reply).text())
        .split("\n\n")
        .filter((e) => e.startsWith('data: {"type":"delta"'))
        .map((e) => JSON.parse(e.slice(6)).text),
      [expected],
    );
  }
});
test("a choice between named alternatives stays a choice and never adds a table", async () => {
  const { transport } = local(() => ({
    action: "evaluate",
    results: [{ type: "choice", choices: ["Bus", "Bike"], weights: [15, 85], confidence: 67 }],
  }));
  const result = await decideChat({ text: "Should I take the bus or bike?" }, transport);
  assert.equal(result.text, "Bike");
  assert.equal(result.answers[0].confidence, 0.67);
  assert.equal(result.answers[0].probabilities[1].probability, 0.85);
});
test("explicit probability requests keep their numeric value", async () => {
  const { transport } = local(() => ({
    action: "evaluate",
    results: [{ type: "predicate", probability: 75 }],
  }));
  assert.equal((await decideChat({ text: "What is the probability of rain?" }, transport)).text, "75%");
});
test("provider prose, clarifying questions and protocol changes cannot reach chat as verdicts", async () => {
  for (const output of [
    "No, because...",
    { action: "clarify", text: "What matters most?" },
    { action: "answer", text: "Tell me more." },
    { action: "evaluate", results: [{ type: "choice", choices: ["Why?"], weights: [100], confidence: 90 }] },
  ]) {
    await assert.rejects(decideChat({ text: "Should I quit my job?" }, local(() => output).transport), {
      code: "invalid_decision_answer",
    });
  }
});
test("invalid outputs and switched providers fail without silently choosing an option", async () => {
  for (const output of [
    "0",
    "not json",
    { weights: [90, 11], confidence: 90 },
    { weights: [100], confidence: 99 },
    { weights: [50, 50], confidence: 101 },
    Response.json({ status: "completed", model: "other" }),
  ]) {
    await assert.rejects(evaluateDecisions(parseDecisionTask(choice), local(() => output).transport), {
      code: "invalid_decision_answer",
    });
  }
  for (const text of ["01", "1%", "101", "75\n"]) {
    await assert.rejects(
      evaluateDecisions(
        parseDecisionTask({ type: "predicate", question: "Fact?" }),
        local(() => text).transport,
      ),
      { code: "invalid_decision_answer" },
    );
  }
});
test("a provider limit stops a batch instead of switching models", async () => {
  const { transport, calls } = local(() => new Response(null, { status: 429 }));
  await assert.rejects(
    evaluateDecisions(parseDecisionTask({ questions: Array(7).fill(choice) }), transport),
    { status: 429 },
  );
  assert.equal(calls.length, 4);
});
