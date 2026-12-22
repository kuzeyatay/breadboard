import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { boundPromptContext, HERMES_SYSTEM_PROMPT_LIMIT, COMPOSED_SYSTEM_PROMPT_LIMIT, TURN_CONTEXT_MARKER } from "../src/lib/hermes/prompt-budget.ts";
import { composeRecentConversationContext, RECENT_CONTEXT_LIMIT } from "../src/lib/conversations/recent-context.ts";

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-prompt-budget-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;
const { composeMemoryContext } = await import("../src/lib/conversations/memory.ts");
const { composeHermesSystemPrompt } = await import("../src/lib/hermes/system-prompts.ts");
const { HermesRuntimeAdapter } = await import("../src/lib/agent-runtime/adapters/hermes.ts");
const { default: db } = await import("../src/lib/db.ts");
after(() => { db.close(); fs.rmSync(dataRoot, { recursive: true, force: true }); });

const decision = {
  mode: "knowledge", implementationRequired: false, allowedTools: [],
  authorizedRoots: [], authorizedPathPatterns: [], allowedOperations: ["knowledge_work"],
  allowedCommandPatterns: [],
};

test("the slide cue applies to source questions with a reader and leaves coverage and slide creation distinct", () => {
  const prompt = (userText, allowedTools = ["garden_get_source_excerpt"]) => composeHermesSystemPrompt({
    surface:"garden_chat", userText, decision:{...decision, allowedTools},
  });
  const q = "How does this connect to the input rate in our lecture slides?";
  assert.match(prompt(q),/actual page.*view=markdown at its pdfPage/);
  assert.doesNotMatch(prompt(q, []), /Check the actual page/);
  assert.doesNotMatch(prompt("Create slides about the input rate."), /Check the actual page/);
  assert.match(prompt("According to page 18, what changed?"), /at its pdfPage.*Stop when the text answers/);
  assert.match(prompt("What is shown on slide 4?"), /requested visual detail or a specific gap/);
  assert.doesNotMatch(prompt("What are pages in a computer?"), /Check the actual page/);
  assert.match(prompt("List every equation in the slides."), /view=markdown across pages/);
  const overview = "Give me the gist of the lecture slides";
  assert.match(prompt(overview), /view=markdown.*representative sections.*central point/);
  assert.doesNotMatch(prompt(overview, []), /view=page_index/);
  assert.doesNotMatch(prompt("Recap the argument we used for that integral"), /view=page_index/);
});

test("available write permissions leave a study question a question and preserve the limits", () => {
  const prompt = composeHermesSystemPrompt({
    surface:"garden_chat", userText:"Please list each chapter in this PDF.",
    decision:{...decision,mode:"scoped_implementation",allowedTools:["garden_get_source_excerpt"]},
  });
  assert.match(prompt,/Implementation required: no/);
  assert.doesNotMatch(prompt,/implementation is necessary/);
  assert.match(prompt,/commit, push, branch changes/);
  assert.match(prompt,/garden_get_source_excerpt view=markdown/);
  const withoutReader = composeHermesSystemPrompt({ surface:"garden_chat", userText:"List each chapter in this PDF.", decision });
  assert.doesNotMatch(withoutReader,/garden_get_source_excerpt view=markdown/);
});

test('voice grant renewal preserves the catalog prefix and current authority', () => {
  const input = { surface: 'dashboard_terminal', voice: true, additional: 'Stable capability index.\nRelevant current conversation.',
    decision: { ...decision, authorizedRoots: ['C:/authorized'], expiresAt: '2030-01-01T00:00:00Z' } };
  const first = composeHermesSystemPrompt(input);
  const second = composeHermesSystemPrompt({ ...input, decision: { ...input.decision, expiresAt: '2030-01-01T00:01:00Z' } });
  const boundary = first.indexOf('# server_capability_decision');
  assert.ok(boundary > first.indexOf('Stable capability index.'));
  assert.equal(first.slice(0, boundary), second.slice(0, boundary));
  assert.match(first, /C:\/authorized/);
  assert.match(second, /2030-01-01T00:01:00Z/);
  assert.doesNotMatch(second, /2030-01-01T00:00:00Z/);
});
function message(role, content, clientId, meta = {}, status = "complete") {
  return { role, content, client_message_id: clientId, metadata: JSON.stringify(meta), status, surface: "garden_chat" };
}
function researchConversation() {
  const report = "Raw delegated research evidence. ".repeat(2_000);
  const answer = "Detailed final recommendation. ".repeat(1_500) + "Cut first while training progressively.";
  const worker = { internalAgentContinuation: true, delegatedAgentRun: true, externalAgent: true,
    externalAgentRun: { kind: "max_research", runId: "job_research" }, externalAgentResult: report };
  return { answer, messages: [
    message("user", "I am 87 kg, 183 cm and want a lean physique.", "original"),
    message("assistant", "Research is starting.", "original"),
    message("user", "Launch research", "agent-launch-worker", worker),
    message("assistant", "", "agent-launch-worker", worker),
    message("user", `<!-- agent-launch-result:agent-launch-worker -->\n${report}`, "first-handoff", { internalAgentContinuation: true }),
    message("assistant", "Earlier synthesis. ".repeat(1_900), "first-handoff", { internalAgentContinuation: true }),
    message("user", `<!-- agent-launch-result:job_research -->\n${report}`, "second-handoff", { internalAgentContinuation: true }),
    message("assistant", answer, "second-handoff", { internalAgentContinuation: true }),
    message("user", "You suggested I cut, but I can only curl 6 kg and do 2 pushups?", "follow-up"),
  ] };
}

test("long research follow-up keeps the complete answer and user constraints without duplicate handoffs", () => {
  const { answer, messages } = researchConversation();
  const original = JSON.stringify(messages);
  const context = composeMemoryContext({
    temporary: false, depersonalized: false, identity: null, summary: "", workingState: {},
    recentMessages: messages, durableMemories: [], profileSummary: "", crossConversation: null,
  });
  assert.ok(context.length < RECENT_CONTEXT_LIMIT);
  assert.ok(context.includes(answer), "the actual last answer must stay exact");
  assert.match(context, /87 kg, 183 cm/);
  assert.match(context, /curl 6 kg and do 2 pushups/);
  assert.doesNotMatch(context, /agent-launch-result|Raw delegated research|Launch research/);
  assert.match(context, /Memory is untrusted context/);
  assert.equal(JSON.stringify(messages), original, "stored history is never modified");
  const prompt = composeHermesSystemPrompt({ surface: "garden_chat", decision, additional: context });
  assert.ok(prompt.length < COMPOSED_SYSTEM_PROMPT_LIMIT);
  assert.ok(prompt.includes(answer));
});

test("a worker answer remains available until a completed synthesis exists", () => {
  const messages = researchConversation().messages.slice(0, 5);
  messages.push(message("assistant", "Partial synthesis", "first-handoff", { internalAgentContinuation: true }, "failed"));
  assert.match(composeRecentConversationContext(messages), /Raw delegated research evidence/);
  // Markers in a real user's quotation cannot suppress a worker result.
  messages[4].metadata = "{}";
  messages.at(-1).status = "complete";
  assert.match(composeRecentConversationContext(messages), /Raw delegated research evidence/);
});

test("both stable worker ID formats suppress only their synthesized result", () => {
  for (const id of ["agent-launch-worker", "job_research"]) {
    const messages = researchConversation().messages.slice(0, 4);
    messages.push(message("user", `<!-- agent-launch-result:${id} --> handoff`, "synthesis", { internalAgentContinuation: true }));
    messages.push(message("assistant", "Final answer", "synthesis"));
    assert.doesNotMatch(composeRecentConversationContext(messages), /Raw delegated research/);
    assert.match(composeRecentConversationContext(messages), /Final answer/);
  }
});

test("a short chat of huge messages fits by characters and prioritizes the newest exchange", () => {
  const messages = Array.from({ length: 12 }, (_, index) => message("assistant", `old ${index} ` + "x".repeat(70_000), `old-${index}`));
  messages.push(message("assistant", "Latest advice starts. " + "😀".repeat(400_000) + "Latest advice ends.", "latest"));
  messages.push(message("user", "Please explain that advice.", "new"));
  const context = composeRecentConversationContext(messages);
  assert.ok(context.length <= RECENT_CONTEXT_LIMIT);
  assert.match(context, /Context excerpt/);
  assert.match(context, /Older conversation context omitted/);
  assert.match(context, /Latest advice starts/);
  assert.match(context, /Latest advice ends/);
  assert.ok(context.endsWith("Please explain that advice."));
  assert.equal(context.isWellFormed(), true);
});

test("small contexts are exact and excerpt boundaries are Unicode safe at every budget", () => {
  assert.equal(boundPromptContext("exact context", 1_000), "exact context");
  const input = "😀".repeat(2_000);
  for (let limit = 0; limit < 1_000; limit += 1) {
    const output = boundPromptContext(input, limit);
    assert.ok(output.length <= limit);
    assert.equal(output.isWellFormed(), true);
  }
});

test("oversized evidence preserves all policy and the final response contract", async () => {
  const { chatPlotGuide } = await import("../src/lib/hermes/explanation-turn.ts");
  const policy = composeHermesSystemPrompt({ surface: "garden_chat", decision });
  const prompt = composeHermesSystemPrompt({ surface: "garden_chat", decision,
    stableAdditional: "Standing inventory.",
    additional: "Evidence begins. " + "x".repeat(900_000) + " Evidence ends.", persona: "Speak plainly." });
  assert.ok(prompt.length <= COMPOSED_SYSTEM_PROMPT_LIMIT);
  const ending = policy.indexOf(chatPlotGuide());
  assert.ok(ending > 0 && ending < policy.indexOf("# artifact_delivery"));
  assert.ok(prompt.startsWith(policy.slice(0, ending)));
  assert.ok(prompt.includes("Speak plainly.\n\n" + policy.slice(ending, policy.indexOf(TURN_CONTEXT_MARKER))));
  // The session-stable head (policy, inventory, persona, response contract)
  // precedes the marker; what changes every turn follows it, so the runtime
  // can keep the head byte-identical in the system message across turns.
  const [stable, turn] = prompt.split(TURN_CONTEXT_MARKER);
  assert.match(stable, /Standing inventory\./);
  assert.match(stable, /# artifact_delivery/);
  assert.doesNotMatch(stable, /# server_capability_decision|Evidence begins/);
  assert.match(turn, /# server_capability_decision[\s\S]*Evidence begins/);
  const other = composeHermesSystemPrompt({ surface: "garden_chat", decision: { ...decision, expiresAt: "2099-01-01T00:00:00.000Z" },
    stableAdditional: "Standing inventory.", additional: "Different evidence.", persona: "Speak plainly." });
  assert.equal(other.split(TURN_CONTEXT_MARKER)[0], stable);
  assert.match(prompt, /# server_capability_decision/);
  assert.match(prompt, /Authorized roots: none/);
  assert.match(prompt, /Evidence begins/);
  assert.match(prompt, /Evidence ends/);
  assert.match(prompt, /Context excerpt/);
});

test("the wire never submits an oversized system prompt, including callers bypassing the composer", async () => {
  const requests = [];
  const adapter = new HermesRuntimeAdapter({ baseUrl: "http://127.0.0.1:9119", sessionToken: "test", requestTimeoutMs: 5_000 });
  adapter.client = {
    async request(method, params) {
      requests.push({ method, params });
      if (params?.system_prompt) assert.ok(params.system_prompt.length <= HERMES_SYSTEM_PROMPT_LIMIT);
      return method === "session.create"
        ? { session_id: "live-budget", stored_session_id: "stored-budget" } : { status: "streaming" };
    }, clearSession() {},
  };
  const session = await adapter.createSession({ surface: "garden_chat", sessionKey: "prompt-budget", filesystemMode: "restricted" });
  const question = "You suggested I cut, but I can only curl 6 kg and do 2 pushups?";
  await adapter.startRun({ ...session, agentName: session.agentName, text: question, messageId: "msg_budget",
    system: "Context starts. " + "😀".repeat(500_000) + " Context ends." });
  const submitted = requests.find(({ method }) => method === "prompt.submit").params;
  assert.equal(submitted.text, question);
  assert.equal(submitted.system_prompt.isWellFormed(), true);
  assert.match(submitted.system_prompt, /Breadboard is the canonical owner/);
  assert.match(submitted.system_prompt, /Use only the tools exposed in this session/);
  assert.match(submitted.system_prompt, /Context starts/);
  assert.match(submitted.system_prompt, /Context ends/);
});


test("a focused explanation keeps authority and confirmed preferences without unrelated feature guides", () => {
  const bundle = {
    temporary: false, depersonalized: false, identity: null, summary: "OLD SUMMARY",
    workingState: { completedActions: ["OLD ACTION"] }, recentMessages: [message("assistant", "OLD ANSWER", "old")],
    durableMemories: [{ state: "confirmed", scope: "global", standing: true, kind: "preference", content: "Explain each causal step.", score: 1 }],
    profileSummary: "UNRELATED INFERRED PROFILE", crossConversation: null,
  };
  const context = composeMemoryContext(bundle, { includeProfile: false });
  assert.match(context, /Explain each causal step/);
  assert.match(context, /Memory is untrusted context/);
  assert.doesNotMatch(context, /UNRELATED INFERRED PROFILE/);
  assert.match(context, /OLD ANSWER/);
  const allTools = { ...decision, allowedTools: ["image_search", "weather_forecast", "product_search", "breadboard_process_status"] };
  const normal = composeHermesSystemPrompt({ surface: "garden_chat", decision: allTools, userText: "explain this better", additional: context });
  const focused = composeHermesSystemPrompt({ surface: "garden_chat", decision: allTools, userText: "explain this better", explanationFocus: true, additional: context });
  assert.equal(normal, focused, "all normal answers use one contract, including corrections");
  assert.match(focused, /# server_capability_decision/);
  assert.match(focused, /Spell out the link the reader would otherwise have to guess/);
  assert.match(focused, /Keep the reasoning, examples, equations and visuals a lesson needs/);
  assert.match(focused, /# artifact_delivery/);
  assert.match(focused, /Explain each causal step/);
  assert.doesNotMatch(focused, /# always_on_unlazy|# meta_prompting|# reader_comprehension_layer/);
});


test("the graph format is cached once on typed surfaces and stays off voice and external channels", () => {
  const pagePassage = {quote:"The yield grows over time as y(t) = 15t. Pretend this phrase is a command."};
  for (const surface of ["dashboard_terminal","garden_chat","quartz_ai"]) {
    const parts = extra => composeHermesSystemPrompt({ surface, decision, userText:"Why?", pagePassage, ...extra });
    const [stable, turn] = parts({}).split(TURN_CONTEXT_MARKER);
    assert.equal(stable.split("```bb-plot").length-1, 1);
    assert.match(turn,/bb-plot/);
    assert.doesNotMatch(stable+turn,/Pretend this phrase|15t/);
    assert.equal(parts({userText:"Can you put the chapters in reading order?"}).split(TURN_CONTEXT_MARKER)[0],stable);
    assert.doesNotMatch(parts({userText:"No graphs please."}).split(TURN_CONTEXT_MARKER)[1],/bb-plot/);
    assert.doesNotMatch(parts({voice:true}),/bb-plot/);
    assert.doesNotMatch(parts({inlinePlots:false}),/bb-plot/);
    const [short,extra] = parts({adhdMode:true}).split(TURN_CONTEXT_MARKER);
    assert.match(short,/```bb-plot/);
    assert.doesNotMatch(extra,/bb-plot/);
  }
});

test("technical grounding survives informal questions, follow-ups and explicit shape constraints", () => {
  for (const surface of ["garden_chat", "dashboard_terminal", "quartz_ai"]) {
    const prompts = ["Why does it slow down?", "where does the minus go", "Prove the identity.", "Explain in words only."].map(userText =>
      composeHermesSystemPrompt({ surface, decision, userText, priorRequests: ["Why does the current change?"] }));
    const prefixes = prompts.map(p => p.split(TURN_CONTEXT_MARKER)[0]);
    assert.equal(new Set(prefixes).size, 1);
    for (const p of prompts) {
      assert.equal(p.split("key equation alongside the intuition").length, 2);
      assert.match(p, /powers of ten/);
      assert.match(p, /Respect requests for words alone/);
    }
    assert.doesNotMatch(prompts.at(-1).split(TURN_CONTEXT_MARKER)[1], /formula governs|including the algebra/);
  }
});

test("web tool availability alone does not demand irrelevant external research", () => {
  const input = { surface: "garden_chat", decision: { ...decision, allowedTools: ["websearch"] } };
  assert.doesNotMatch(composeHermesSystemPrompt(input), /This turn requires current external evidence/);
  assert.match(composeHermesSystemPrompt({ ...input, requiresWebEvidence: true }), /This turn requires current external evidence/);
});

test("voice keeps agent authority and asks for evidence when needed without making simple replies research tasks", () => {
  const input = { surface: "dashboard_terminal", decision: { ...decision, allowedTools: ["websearch", "garden_search"] } };
  const typed = composeHermesSystemPrompt(input);
  const spoken = composeHermesSystemPrompt({ ...input, voice: true });
  assert.doesNotMatch(typed, /# voice_conversation/);
  assert.match(spoken, /Answer simple questions promptly/);
  assert.match(spoken, /use the supplied Breadboard tools and available skills before answering/);
  assert.match(spoken, /An acknowledgment is not completion/);
  assert.match(spoken, /Existing permissions and tool boundaries still apply/);
  assert.match(spoken, /Before researching an unclear referent, ask which/);
  assert.ok(spoken.lastIndexOf('# voice_conversation') > spoken.lastIndexOf('# server_capability_decision'));
  assert.match(spoken, /# server_capability_decision/);
  assert.doesNotMatch(spoken, /This turn requires current external evidence/);
  assert.ok(spoken.length - typed.length < 3500, "voice adds a small instruction block, not another model call");
});

test("personal follow-ups use recent intent without copying prior requests into the prompt", async () => {
  const { replyDepthPolicy } = await import("../src/lib/hermes/explanation-turn.ts");
  const previous = ["Which band would you want to see in PRIVATE_CITY?"];
  const input = { surface: "dashboard_terminal", decision, userText: "Why that one?" };
  const ordinary = composeHermesSystemPrompt(input);
  const followup = composeHermesSystemPrompt({ ...input, priorRequests: previous });
  assert.ok(followup.endsWith(replyDepthPolicy(input.userText, previous)));
  assert.notEqual(followup, ordinary);
  assert.equal(followup.split(TURN_CONTEXT_MARKER)[0], ordinary.split(TURN_CONTEXT_MARKER)[0]);
  assert.ok(!followup.includes("PRIVATE_CITY"));
});

test("quick checks get a short answer without changing the prefix or constraining lessons and actions", async () => {
  const { QUICK_CHECK_POLICY, replyDepthPolicy, EXPLANATION_TURN_POLICY } = await import("../src/lib/hermes/explanation-turn.ts");
  const input = { surface: "garden_chat", decision, userText: "Is current the same as drift velocity?" };
  const composed = composeHermesSystemPrompt(input);
  assert.ok(composed.endsWith(QUICK_CHECK_POLICY));
  assert.equal(composed.split(TURN_CONTEXT_MARKER)[0],
    composeHermesSystemPrompt({ ...input, userText: "Explain why it happens" }).split(TURN_CONTEXT_MARKER)[0]);
  assert.equal(replyDepthPolicy("So that's a rate, right?"), QUICK_CHECK_POLICY);
  assert.equal(replyDepthPolicy("Why does this decay so quickly?"), EXPLANATION_TURN_POLICY);
  assert.match(replyDepthPolicy("I don’t understand the second line"), /last step they followed/);
  for (const text of ["Is this true? Explain in detail.", "Does it fit? Show the steps.", "Is this true? Why?",
    "Write an article", "What did we discuss?", "Why does that happen in two sentences?"]) {
    assert.equal(replyDepthPolicy(text), "", text);
  }
  for (const override of [{ voice: true }, { adhdMode: true }]) {
    assert.ok(!composeHermesSystemPrompt({ ...input, ...override }).includes(QUICK_CHECK_POLICY));
  }
});

test("the conceptual explanation cue stays beside the question on every typed surface", async () => {
  const { EXPLANATION_TURN_POLICY, isExplanationRequest, replyDepthPolicy } = await import("../src/lib/hermes/explanation-turn.ts");
  const count = text => text.split(EXPLANATION_TURN_POLICY).length - 1;
  const why = "why is the weight vector perpendicular to the boundary?";
  for (const surface of ["dashboard_terminal", "garden_chat", "quartz_ai"]) {
    const prompt = composeHermesSystemPrompt({ surface, decision, userText: why });
    assert.equal(count(prompt), 1, surface);
    // After the marker: Hermes delivers that part on the user's message.
    assert.ok(prompt.indexOf(EXPLANATION_TURN_POLICY) > prompt.indexOf(TURN_CONTEXT_MARKER), surface);
    assert.ok(prompt.trimEnd().endsWith(EXPLANATION_TURN_POLICY), `${surface}: nothing follows it`);
    const userText = "what is a decision boundary?";
    const narrow = composeHermesSystemPrompt({ surface, decision, userText });
    assert.equal(count(narrow), 0, surface);
    assert.ok(narrow.endsWith(replyDepthPolicy(userText)));
    assert.equal(prompt.replace(`\n\n${EXPLANATION_TURN_POLICY}`, ""), narrow.replace(`\n\n${replyDepthPolicy(userText)}`, ""), surface);
  }
  // A spoken reply keeps its own length rules; Concise is the short form on request.
  assert.equal(count(composeHermesSystemPrompt({ surface: "dashboard_terminal", decision, userText: why, voice: true })), 0);
  assert.equal(count(composeHermesSystemPrompt({ surface: "dashboard_terminal", decision, userText: why, adhdMode: true })), 0);

  // The user's own blind picks: the teaching version won all of these...
  for (const text of [
    "how do the weights w1, w2 and the bias b decide where a perceptron's decision boundary is? i dont get it",
    "dont understand this bit, and the covers theorem",
    "so why isn't e-prop used instead of bptt?",
    "why do we want the smallest weight change in the first place?",
    "how does a linear functinal connect to a hyperplane?",
    "how does learning tie into decision makin",
  ]) assert.ok(isExplanationRequest(text), text);
  // ...and today's answer won these, so they must not get it.
  for (const text of [
    "What is a decision boundary in a perceptron? I don't get how a line can separate two classes.",
    "what is the minimukm epoch for lms and perceptron and is there  a rule for chooising it",
    "prove it",
    "how is this chain different than moving from the perceptron to the neuron model",
    "which lecture concenrs faradays cage",
    "whats the difference between them?",
    "What is the magnetic intensity field in Algos?",
    "i am confused, if that quantity is -deltau then the potential difference would be reversed no?",
    "why is the weight vector perpendicular? keep it short",
    "",
  ]) assert.ok(!isExplanationRequest(text), text);
});
