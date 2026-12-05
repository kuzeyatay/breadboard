import assert from "node:assert/strict";
import test, { after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import ts from "typescript";
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright-core";
import { commandCatalog } from "./helpers/command-catalog-fixture.mjs";
import { activeFallback } from "./helpers/active-fallback.mjs";
import { allowedToolsForSurface } from "../src/lib/hermes/tool-scopes.ts";

// All writes go into this test's temporary database, never the running app.
// Completion hooks can launch other agent runs; they are outside this test.
const fixtureHooks = registerHooks({ resolve(specifier,context,next) {
  if(specifier.endsWith("/hooks/chat-completed.ts")) return {url:"data:text/javascript,export const fireSuccessfulChatHooks=async()=>{}",shortCircuit:true};
  if(specifier.endsWith("/hooks/lifecycle.ts")) return {url:"data:text/javascript,export const fireLifecycleHooks=async()=>{}",shortCircuit:true};
  return next(specifier,context);
} });
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-bots-test-"));
const liveFallback = process.env.BREADBOARD_TEST_LIVE_BOT_CONTEXT === "1" ? activeFallback() : null;
process.env.BREADBOARD_DATA_DIR = dataRoot;
const { default: db } = await import("../src/lib/db.ts");
const conversations = await import("../src/lib/conversations/store.ts");
const botModule = await import("../src/lib/bots/store.ts");
const { botsStore } = await import("../src/lib/bots/server.ts");
const core = await import("../src/lib/hermes/route-core.ts");
const { botPersonalityPrompt } = await import("../src/lib/bots/types.ts");
db.prepare("INSERT INTO users(id,username,email,password_hash) VALUES (1,'bots-test','bots@example.test','x'),(2,'bots-other','other@example.test','x')").run();
after(async () => {
  await new Promise(resolve => setImmediate(resolve));
  db.close(); fixtureHooks.deregister();
  assert.equal(path.dirname(path.resolve(dataRoot)),path.resolve(os.tmpdir()));
  assert.ok(path.basename(dataRoot).startsWith("breadboard-bots-test-"));
  fs.rmSync(dataRoot, { recursive: true, force: true });
});

function loadModule(file, modules) {
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const exports = {};
  new Function("require", "exports", code)(id => {
    assert.ok(Object.hasOwn(modules, id), `Missing fixture module ${id}`);
    return modules[id];
  }, exports);
  return exports;
}
let userId = 1;
let conversationStoreLoads = 0;
const api = loadModule(new URL("../src/app/api/bots/route.ts", import.meta.url), {
  "next/server": { NextResponse: { json: Response.json } },
  "@/lib/server-auth": { requireUserId: async () => { if (!userId) throw new core.ApiError(401, "unauthorized", "Sign in."); return userId; } },
  "@/lib/hermes/route-helpers": { ...core, apiErrorResponse: error => { const { status, body } = core.describeError(error); return Response.json(body, { status }); } },
  get "@/lib/conversations/store"() { conversationStoreLoads++; return conversations; },
  "@/lib/conversations/primary": await import("../src/lib/conversations/primary.ts"),
  "@/lib/bots/server": { botsStore },
  "@/lib/bots/store": botModule,
  "@/lib/bots/mentions": await import("../src/lib/bots/mentions.ts"),
});
const input = { name: "Test Luna", description: "Astronomy companion", personality: "Speak warmly with astronomy analogies.", avatar: { shape: "star", color: "#dba92f", face: "mouth" } };
function call(method, body, query = "") { return api[method](new Request(`http://localhost/api/bots${query}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })); }

test("Bots HTTP handlers persist to canonical chats, enforce ownership and reject invalid input", async () => {
  assert.equal(conversationStoreLoads, 0, "loading the roster route must not load the chat runtime");
  assert.equal((await (await call("GET")).json()).bots.length, 6);
  const created = await call("POST", input);
  assert.equal(created.status, 201);
  const { bot } = await created.json();
  assert.equal(conversationStoreLoads, 0, "listing and saving bots must not load the chat runtime");
  const { conversationId } = await (await call("POST", { action: "chat", id: bot.id })).json();
  assert.ok(conversationStoreLoads > 0, "opening a chat loads the canonical chat store on demand");
  const chat = conversations.getConversationForUser(conversationId, 1);
  assert.equal(chat.surface, "dashboard_terminal");
  assert.equal((await (await call("POST", { action: "chat", id: bot.id })).json()).conversationId, conversationId);
  conversations.reserveConversationTurn({ conversation: chat, clientMessageId: "test-saved-message", surface: chat.surface, content: "Explain the Moon." });
  conversations.completeAssistantMessage({ conversationId: chat.id, clientMessageId: "test-saved-message", content: "A saved bot reply." });
  assert.equal((await call("PATCH", { ...input, id: bot.id, name: "Updated Luna" })).status, 200);
  // A bot can think harder than the chat default (orgo-teammates' per-bot effort); empty follows the chat.
  assert.equal(bot.effort, null);
  assert.equal((await call("PATCH", { ...input, id: bot.id, name: "Updated Luna", effort: "max" })).status, 400);
  assert.equal((await (await call("PATCH", { ...input, id: bot.id, name: "Updated Luna", effort: "xhigh" })).json()).bot.effort, "xhigh");
  const { turnRespondent } = await import("../src/lib/bots/team.ts");
  assert.equal(turnRespondent(1, chat.public_id, "@updated-luna how far is the Moon?")?.effort, "xhigh", "the answering bot's effort reaches the turn");
  assert.equal(turnRespondent(1, chat.public_id, "@bread hi"), null);
  assert.equal((await (await call("PATCH", { ...input, id: bot.id, name: "Updated Luna", effort: "" })).json()).bot.effort, null);
  assert.equal((await (await call("GET", undefined, `?conversationId=${conversationId}`)).json()).bot.name, "Updated Luna");
  userId = 2;
  for (const [method, body, query] of [["GET", undefined, `?conversationId=${conversationId}`], ["POST", { action: "chat", id: bot.id }], ["PATCH", { ...input, id: bot.id }], ["DELETE", { id: bot.id }]]) assert.equal((await call(method, body, query)).status, 404);
  userId = 0;
  assert.equal((await call("GET")).status, 401);
  userId = 1;
  assert.equal((await call("PATCH", { ...input, id: "" })).status, 404);
  assert.equal((await call("POST", { ...input, personality: "" })).status, 400);
  assert.equal((await call("POST", { ...input, personality: "x".repeat(40_000) })).status, 413);
  assert.equal((await call("DELETE", { id: bot.id })).status, 200);
  assert.equal((await (await call("GET", undefined, `?conversationId=${conversationId}`)).json()).bot.archived, true);
  assert.equal(conversations.listRecentConversationMessages(chat.id, 20).at(-1).content, "A saved bot reply.");
});

test("Bread and each default bot join Bots after the owner's first message in their dedicated chat", async () => {
  const open = async id => {
    const response = await call("POST", { action: "chat", id });
    assert.equal(response.status, 200);
    return conversations.getConversationForUser((await response.json()).conversationId, userId);
  };
  const send = (conversation, clientMessageId, metadata) => {
    conversations.reserveConversationTurn({ conversation, clientMessageId, surface: conversation.surface, content: "Hello", metadata });
    conversations.completeAssistantMessage({ conversationId: conversation.id, clientMessageId, content: "Hello there." });
  };
  const bread = await open("bread");
  assert.equal(bread.origin_label, "Primary");
  const roster = botsStore().list(1).filter(bot => bot.prebuilt);
  const chats = await Promise.all(roster.map(bot => open(bot.id)));
  const summaries = () => botsStore().defaultChatSummaries(1, bread.id);
  assert.equal(summaries().size, chats.length + 1);
  conversations.appendConversationAssistantMessage({ conversation: bread, surface: bread.surface, clientMessageId: "notice-1", content: "A reminder." });
  send(chats[0], "schedule-1");
  send(chats[0], "continuation", { internalAgentContinuation: true });
  send(chats[0], "cross-chat", { chatCoordination: { sourceChatId: "conv_elsewhere" } });
  assert.ok([...summaries().values()].every(item => !item.defaultBotContacted));
  send(bread, "telegram-42");
  assert.equal((await open("bread")).id, bread.id);
  assert.deepEqual(summaries().get(bread.id), { title: "Bread", defaultBotId: "bread", defaultBotContacted: true });
  for (const [i, chat] of chats.entries()) {
    assert.equal(summaries().get(chat.id).defaultBotContacted, false);
    send(chat, "desktop-first");
    assert.equal((await open(roster[i].id)).public_id, chat.public_id);
    assert.deepEqual(summaries().get(chat.id), { title: roster[i].name, defaultBotId: roster[i].id, defaultBotContacted: true });
    conversations.reserveConversationTurn({ conversation: chat, clientMessageId: "look-into-work", surface: chat.surface, content: "Research the latest releases online." });
    const receipt = conversations.listConversationTranscript(chat.id).filter(row => row.client_message_id.startsWith("primary-ack:"));
    assert.equal(receipt.length, 1, roster[i].name + " acknowledges research before the answer");
    conversations.completeAssistantMessage({ conversationId: chat.id, clientMessageId: "look-into-work", content: "The research is ready." });
  }
  const custom = (await (await call("POST", { ...input, name: "Custom helper" })).json()).bot;
  const customChat = await open(custom.id);
  send(customChat, "desktop-first");
  assert.equal(summaries().has(customChat.id), false);
  userId = 2;
  try {
    botsStore().list(2);
    const otherBread = await open("bread");
    assert.notEqual(otherBread.id, bread.id);
    const other = await open(roster[0].id);
    assert.equal(botsStore().defaultChatSummaries(2, otherBread.id).get(other.id).defaultBotContacted, false);
    assert.equal(summaries().has(other.id), false);
    botsStore().archive(2, roster[0].id);
    assert.equal(botsStore().defaultChatSummaries(2, otherBread.id).has(other.id), false);
  } finally { userId = 1; }
});

test("called bots retain a source-linked exchange across surfaces and can answer a follow-up in their own chat", async () => {
  const { botTurnPersona } = await import("../src/lib/bots/team.ts");
  const open = async id => (await (await call("POST", { action: "chat", id })).json()).conversationId;
  const bread = await open("bread"), sage = await open("sage"), byte = await open("byte");
  const sources = [];
  function exchange(conversation, id, question, reply, metadata) {
    const clientMessageId = id + "-fixture";
    const turn = conversations.reserveConversationTurn({ conversation, clientMessageId, surface: conversation.surface, content: question, metadata });
    conversations.completeAssistantMessage({ conversationId: conversation.id, clientMessageId, content: reply });
    return turn;
  }
  for (const surface of ["dashboard_terminal", "quartz_ai", "garden_chat"]) {
    const source = conversations.createConversation({ userId: 1, title: `Filter notes in ${surface}`, surface });
    sources.push(source);
    exchange(source, "earlier", "We have 17 coefficients for the FIR filter.", "That gives 16 delays.");
    const ask = "@sage @bread can you explain this passage?";
    const answer = "Use eight pairs around the central coefficient.";
    const metadata = { textSelection: { quote: "symmetric impulse response" } };
    exchange(source, "called", ask, answer, metadata);
    exchange(source, "called", ask, answer, metadata);
    for (const target of [sage, bread]) {
      const { mentions } = await (await call("GET", undefined, `?conversationId=${target}`)).json();
      const notes = mentions.filter(note => note.sourceId === source.public_id);
      assert.equal(notes.length, 1);
      assert.equal(notes[0].request, ask);
      assert.equal(notes[0].reply, answer);
      assert.equal(notes[0].selection, "symmetric impulse response");
      assert.match(notes[0].preceding, /17 coefficients/);
      const prompt = botTurnPersona({ userId: 1, conversationPublicId: target, text: "How many coefficients did we have?" });
      assert.match(prompt, /17 coefficients/);
      assert.match(prompt, /eight pairs/);
    }
    assert.deepEqual(botsStore().mentionContext(1, byte), []);
    assert.deepEqual(botsStore().mentionContext(2, sage), []);
  }
  const temporary = conversations.createConversation({ userId: 1, title: "Temporary", temporary: true });
  exchange(temporary, "temporary", "@byte private request", "private answer");
  exchange(sources[0], "schedule-routine", "@byte automated", "automatic reply");
  exchange(sources[0], "quoted", "Mail me@example.org and quote `@byte`.", "Understood.");
  assert.deepEqual(botsStore().mentionContext(1, byte), []);
  conversations.deleteConversation(sources[0]);
  assert.ok(botsStore().mentionContext(1, sage).every(note => note.sourceId !== sources[0].public_id));
});

test("the active fallback answers a bot-chat follow-up using a mention from another surface", { skip: !liveFallback, timeout: 150_000 }, async t => {
  const { askBackgroundJson } = await import("../src/lib/initiative/minds.ts");
  const { botTurnPersona } = await import("../src/lib/bots/team.ts");
  const source = conversations.createConversation({ userId: 1, title: "Instrument handover", surface: "garden_chat" });
  const code = "LARK-" + Math.random().toString(36).slice(2, 8).toUpperCase();
  conversations.reserveConversationTurn({ conversation: source, surface: source.surface, clientMessageId: "calibration-request", content: "@byte record the calibration tag " + code });
  conversations.completeAssistantMessage({ conversationId: source.id, clientMessageId: "calibration-request", content: "The tag is recorded." });
  const { conversationId } = await (await call("POST", { action: "chat", id: "byte" })).json();
  const user = "What was the calibration tag from the instrument handover? Return JSON with the field tag.";
  const system = botTurnPersona({ userId: 1, conversationPublicId: conversationId, text: user });
  const served = [];
  const result = await askBackgroundJson({ ...liveFallback, system, user, timeoutMs: 65_000, fetcher: async (url, init) => {
    const response = await fetch(url, init);
    if (response.ok) served.push(response.headers.get("x-breadboard-answer-model"));
    return response;
  } });
  assert.equal(result?.tag, code);
  assert.deepEqual(served, [liveFallback.model]);
  t.diagnostic(`Recovered the generated tag using ${liveFallback.model} on port ${new URL(liveFallback.baseUrl).port}.`);
});

test("a delegated exchange carries its context but only a direct message puts the bot in the sidebar", async () => {
  const { recordBotDelegation } = await import("../src/lib/bots/mention-context.ts");
  const { ensurePrimaryConversation } = await import("../src/lib/conversations/primary.ts");
  db.prepare("INSERT INTO users(id,username,email,password_hash) VALUES(4,'delegation','delegation@example.test','x')").run();
  const source = conversations.createConversation({ userId: 4, title: "Instrument plan" });
  const reserve = (id, content) => conversations.reserveConversationTurn({ conversation: source, surface: source.surface, clientMessageId: id, content });
  reserve("delegated-plan", "Prepare a calibration plan.");
  recordBotDelegation(source, "delegated-plan", "byte");
  const target = botsStore().chat(4, "byte", () => assert.fail("Delegation should have established the dedicated chat."));
  const targetRow = conversations.getConversationForUser(target, 4);
  const bread = ensurePrimaryConversation(4);
  const contacted = () => botsStore().defaultChatSummaries(4, bread.id).get(targetRow.id).defaultBotContacted;
  assert.equal(contacted(), false);
  conversations.completeAssistantMessage({ conversationId: source.id, clientMessageId: "delegated-plan", content: "Check gain first." });
  assert.equal(botsStore().mentionContext(4, target)[0].reply, "Check gain first.");
  reserve("direct-follow-up", "@byte why gain first?");
  recordBotDelegation(source, "direct-follow-up", "byte");
  assert.equal(contacted(), true);
  assert.equal(botsStore().mentionContext(4, target).length, 2);
});

test("the default team does real work, and an existing unedited default is upgraded in place", async () => {
  const { LEGACY_PREBUILT_PERSONALITIES } = await import("../src/lib/bots/presets.ts");
  db.prepare("INSERT INTO users(id,username,email,password_hash) VALUES (3,'bots-legacy','legacy@example.test','x')").run();
  const legacy = db.prepare("INSERT INTO conversation_bots(user_id,id,name,description,personality,avatar,prebuilt) VALUES (3,?,?,?,?,?,1)");
  legacy.run("byte", "Byte", "old", LEGACY_PREBUILT_PERSONALITIES.byte[0], JSON.stringify({ shape: "mech", color: "#809bd4", face: "eyes" }));
  legacy.run("nova", "Nova", "old", LEGACY_PREBUILT_PERSONALITIES.nova[1], JSON.stringify({ shape: "circle", color: "#ac7bea", face: "eyes" }));
  legacy.run("boo", "Boo", "mine", "You are Boo, my own edit.", JSON.stringify({ shape: "ghost", color: "#e8e4f0", face: "mouth" }));
  const team = Object.fromEntries(botsStore().list(3).map(bot => [bot.id, bot]));
  assert.match(team.byte.personality, /engineer[\s\S]*run it or its tests/, "an untouched default gets its job");
  assert.equal(team.byte.effort, "high");
  assert.match(team.nova.personality, /research_begin/, "a v2 default gets the tool names too");
  assert.equal(team.boo.personality, "You are Boo, my own edit.", "a default the user edited is theirs");
  for (const id of ["sage", "spark", "moss", "byte", "nova"]) {
    // Every default names where it works from, its method, its outputs, its bar and its handoffs.
    assert.match(team[id].personality, /Works from:[\s\S]*Method:[\s\S]*Delivers:[\s\S]*Quality bar:[\s\S]*Hands off:[\s\S]*do the work instead of describing it/, id);
    assert.ok(team[id].personality.length < 6000, `${id} fits the editor's limit`);
  }
});

test("the provider turn sends the saved personality, persists the reply and uses subsequent edits", async () => {
  const calls = [];
  const file = new URL("../src/lib/conversations/direct-turn-service.ts", import.meta.url);
  const replacements = {
    "server-only": {},
    "openai": class FakeProvider {
      responses = { create: body => {
        calls.push(body);
        const data = (async function* () {
          yield { type: "response.output_text.delta", output_index: 0, delta: "Hello from your bot." };
          yield { type: "response.completed", response: { usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 } } };
        })();
        return { withResponse: async () => ({ data, response: { headers: new Headers() } }) };
      } };
    },
    "./deliver-completed-hyperframes.ts": { deliverCompletedHyperframes: async () => null },
    "./memory.ts": { retrieveExplicitCrossConversationContext: () => null, composeExplicitCrossConversationContext: () => "" },
    "./memory-profile.ts": { scheduleMemoryProfileSynthesisForConversation: () => {} },
    "./title-service.ts": { shouldGenerateConversationTitleForTurn: () => false },
    "../hermes/browser-terminal-context.ts": { browserTerminalPrompt: async () => "" },
    "../hermes/run-store.ts": { getActiveRuntimeRun: () => null },
    "../weather/forecast.ts": { fetchWeatherForecast: async () => { throw Error("unexpected weather request"); } },
  };
  const compiled = ts.transpileModule(fs.readFileSync(file,"utf8"), { compilerOptions:{ module:ts.ModuleKind.CommonJS } }).outputText;
  const modules = { ...replacements };
  for (const [,id] of compiled.matchAll(/require\("([^"]+)"\)/g)) {
    if (!Object.hasOwn(modules,id)) modules[id] = await import(new URL(id,file).href);
  }
  const { startDirectProviderTurn } = loadModule(file, modules);
  const bot = botsStore().save(1,{...input,name:"Orbit",personality:"Be concise, playful, and use astronomy analogies."});
  const id = botsStore().chat(1,bot.id,name=>conversations.createConversation({userId:1,title:name,surface:"dashboard_terminal"}));
  const conversation = conversations.getConversationForUser(id,1);
  const run = async (chat,clientMessageId,text="Introduce yourself.") => {
    const response = await startDirectProviderTurn({ request:new Request("http://localhost/test"),conversation:chat,surface:chat.surface,clientMessageId,text,model:"fixture-model",reasoningEffort:"none" });
    assert.match(await response.text(),/Hello from your bot/);
  };
  await run(conversation,"bot-first");
  assert.match(calls[0].instructions,/your name is "Orbit"/);
  assert.match(calls[0].instructions,/Be concise, playful, and use astronomy analogies/);
  assert.equal(calls[0].model,"fixture-model");
  assert.equal(conversations.listRecentConversationMessages(conversation.id,20).at(-1).content,"Hello from your bot.");
  botsStore().save(1,{...input,name:"Orbit",personality:"Now use a patient, reflective tone."},bot.id);
  await run(conversation,"bot-second");
  assert.match(calls[1].instructions,/patient, reflective tone/);
  assert.doesNotMatch(calls[1].instructions,/Be concise, playful/);
  assert.equal(calls[1].input.some(item=>item.role==="assistant" && item.content==="Hello from your bot."),true);
  await run(conversations.createConversation({userId:1,title:"Ordinary",surface:"dashboard_terminal"}),"ordinary-first");
  assert.doesNotMatch(calls[2].instructions,/Selected conversation bot|your name is "Orbit"/);
  assert.match(calls[2].instructions,/Bread \(@bread\) is the primary bot/);
  // "@orbit" in an ordinary chat brings Orbit in for that message; "@bread" in Orbit's own chat reaches Bread.
  await run(conversations.createConversation({userId:1,title:"Mention",surface:"dashboard_terminal"}),"mention-first","hey @orbit, what is a tide?");
  assert.match(calls[3].instructions,/your name is "Orbit"/);
  assert.match(calls[3].instructions,/@mentioned you, Orbit/);
  await run(conversation,"bot-bread","@bread what's on my calendar?");
  assert.doesNotMatch(calls[4].instructions,/your name is "Orbit"/);
  botsStore().archive(1,bot.id);
});

test("Bread delegates to a bot: [persona: bot-<handle>] resolves to that user's bot and nobody else's", async () => {
  // The route Hermes' delegate_task calls (tools/agency_personas.py) for a persona tag.
  const session = { id: 7, user_id: 1, conversation_id: 70 };
  const route = loadModule(new URL("../src/app/api/hermes/tools/system-prompts/route.ts", import.meta.url), {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/conversations/store.ts": { getConversationById: () => ({ id: 70, user_id: session.user_id }) },
    "@/lib/hermes/tool-service-auth.ts": { capabilityForInternalToolRequest: () => "token" },
    "@/lib/hermes/capability-token.ts": { verifyCapabilityToken: () => ({ ok: true, token: { breadboardSessionId: "7", userId: session.user_id, conversationId: 70, hermesSessionId: "h" } }) },
    "@/lib/hermes/runtime-store.ts": { getRuntimeSessionById: () => session, runtimeExternalSessionId: () => "h" },
    "@/lib/hermes/run-store.ts": { getActiveRuntimeRun: () => null, parseRuntimeRunDispatch: () => ({}) },
    "@/lib/bots/mention-context.ts": await import("../src/lib/bots/mention-context.ts"),
    "@/lib/hermes/route-helpers.ts": { ...core, requireEnabled: () => {}, apiErrorResponse: error => { const { status, body } = core.describeError(error); return Response.json(body, { status }); } },
    "@/lib/hermes/agency-agents.ts": { findAgencyAgent: () => null, renderAgencyAgentPersona: () => "" },
    "@/lib/bots/server.ts": { botsStore },
    "@/lib/bots/team.ts": await import("../src/lib/bots/team.ts"),
    "@/lib/bots/types.ts": { botPersonalityPrompt },
  });
  const ask = async slug => (await (await route.POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ action: "system_prompt_persona", args: { slug } }) }))).json()).persona;
  const tutor = botsStore().save(1, { ...input, name: "Math Tutor", personality: "Teach with worked examples." });
  assert.match(await ask("bot-math-tutor"), /your name is "Math Tutor"[\s\S]*Teach with worked examples/);
  assert.match(await ask("bot-sage"), /your name is "Sage"/, "prebuilt bots are delegable too");
  assert.equal(await ask("bot-nobody"), null);
  session.user_id = 2;
  assert.equal(await ask("bot-math-tutor"), null, "another account's bot never resolves");
  session.user_id = 1;
  botsStore().archive(1, tutor.id);
});

test("each bot keeps its own memory: bot_memory remembers, recalls, forgets, and feeds the bot's prompt", async () => {
  // The real turn token must carry the tool, or the route refuses every call.
  for (const surface of ["dashboard_terminal", "garden_chat"]) assert.ok(allowedToolsForSurface(surface).includes("bot_memory"), surface);
  assert.ok(!allowedToolsForSurface("quartz_ai").includes("bot_memory"));
  const session = { id: 8, user_id: 1, conversation_id: 80, surface: "dashboard_terminal" };
  let allowed = true;
  const route = loadModule(new URL("../src/app/api/hermes/tools/bot-memory/route.ts", import.meta.url), {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/hermes/route-helpers.ts": { ...core, requireEnabled: () => {}, apiErrorResponse: error => { const { status, body } = core.describeError(error); return Response.json(body, { status }); } },
    "@/lib/hermes/tool-service-auth.ts": { capabilityForInternalToolRequest: () => "token" },
    "@/lib/hermes/capability-token.ts": { verifyCapabilityToken: () => ({ ok: true, token: { breadboardSessionId: "8", conversationId: 80, hermesSessionId: "h" } }), tokenAllows: () => allowed },
    "@/lib/hermes/runtime-store.ts": { getRuntimeSessionById: () => session, runtimeExternalSessionId: () => "h" },
    "@/lib/bots/server.ts": { botsStore },
    "@/lib/bots/store.ts": botModule,
    "@/lib/bots/mentions.ts": await import("../src/lib/bots/mentions.ts"),
  });
  const call = async args => { const response = await route.POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ action: "bot_memory", args }) })); return { status: response.status, body: await response.json() }; };
  const saved = (await call({ action: "remember", bot: "@sage", text: "  Kuzey studies   electromagnetics at TU/e. " })).body.data.saved;
  assert.equal(saved.text, "Kuzey studies electromagnetics at TU/e.");
  await call({ action: "remember", bot: "sage", text: "Prefers worked examples over theory." });
  assert.equal((await call({ action: "recall", bot: "sage", query: "electromagnetics" })).body.data.memories[0].id, saved.id, "recall ranks matching memories first");
  assert.deepEqual(botsStore().recall(1, "byte"), [], "memories belong to one bot");
  assert.equal((await call({ action: "remember", bot: "bread", text: "x" })).status, 400, "Bread keeps the account memory");
  assert.equal((await call({ action: "remember", bot: "nobody", text: "x" })).status, 404);
  session.user_id = 2;
  assert.deepEqual((await call({ action: "recall", bot: "sage" })).body.data.memories, [], "another account's Sage remembers nothing of this one");
  session.user_id = 1;
  const { botTurnPersona } = await import("../src/lib/bots/team.ts");
  const chat = conversations.createConversation({ userId: 1, title: "Memory", surface: "dashboard_terminal" });
  const persona = botTurnPersona({ userId: 1, conversationPublicId: chat.public_id, text: "@sage help me with electromagnetics" });
  assert.match(persona, /What Sage remembers[\s\S]*studies electromagnetics/);
  assert.doesNotMatch(botTurnPersona({ userId: 1, conversationPublicId: chat.public_id, text: "hello" }), /What Sage remembers/, "Bread's turn carries no bot memory");

  // Live, a bot told "remember this" called save_memory anyway: the route files it with the bot.
  const accountSaves = [];
  const run = { id: "run-1", instruction: "@sage please remember I like worked examples" };
  const memoryRoute = loadModule(new URL("../src/app/api/hermes/tools/memory/route.ts", import.meta.url), {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/hermes/route-helpers.ts": { ...core, requireEnabled: () => {}, apiErrorResponse: error => { const { status, body } = core.describeError(error); return Response.json(body, { status }); } },
    "@/lib/hermes/tool-service-auth.ts": { capabilityForInternalToolRequest: () => "token" },
    "@/lib/hermes/capability-token.ts": { verifyCapabilityToken: () => ({ ok: true, token: { breadboardSessionId: "8", conversationId: chat.id, hermesSessionId: "h" } }), tokenAllows: () => true },
    "@/lib/hermes/runtime-store.ts": { getRuntimeSessionById: () => ({ ...session, conversation_id: chat.id }), runtimeExternalSessionId: () => "h", recordAuditEvent: () => {} },
    "@/lib/hermes/run-store.ts": { getActiveRuntimeRun: () => run },
    "@/lib/conversations/memory.ts": { durableMemoryExclusionReason: () => null, inferMemoryKind: () => "preference", saveDurableMemory: input => { accountSaves.push(input); return { id: 1 }; } },
    "@/lib/conversations/store.ts": conversations,
    "@/lib/bots/team.ts": await import("../src/lib/bots/team.ts"),
    "@/lib/bots/server.ts": { botsStore },
  });
  const save = async () => (await memoryRoute.POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ args: { content: "Likes worked examples." } }) }))).json();
  assert.match((await save()).data.note, /Sage's own memory/);
  assert.ok(botsStore().recall(1, "sage").some(memory => memory.text === "Likes worked examples."));
  assert.equal(accountSaves.length, 0, "the account memory is untouched");
  run.instruction = "please remember I like worked examples";
  await save();
  assert.equal(accountSaves.length, 1, "Bread's turn still saves to the account");
  assert.equal((await call({ action: "forget", bot: "sage", id: saved.id })).body.data.forgotten, true);
  assert.equal(botsStore().recall(1, "sage").some(memory => memory.id === saved.id), false);
  allowed = false;
  assert.equal((await call({ action: "recall", bot: "sage" })).status, 403, "the turn's capability grant gates the tool");
});

test("Bread manages the team from plain requests: bot_manage creates, updates and removes", async () => {
  for (const surface of ["dashboard_terminal", "garden_chat"]) assert.ok(allowedToolsForSurface(surface).includes("bot_manage"), surface);
  assert.ok(!allowedToolsForSurface("quartz_ai").includes("bot_manage"));
  const session = { id: 9, user_id: 1, conversation_id: 90, surface: "garden_chat" };
  let allowed = true;
  const route = loadModule(new URL("../src/app/api/hermes/tools/bot-manage/route.ts", import.meta.url), {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/hermes/route-helpers.ts": { ...core, requireEnabled: () => {}, apiErrorResponse: error => { const { status, body } = core.describeError(error); return Response.json(body, { status }); } },
    "@/lib/hermes/tool-service-auth.ts": { capabilityForInternalToolRequest: () => "token" },
    "@/lib/hermes/capability-token.ts": { verifyCapabilityToken: () => ({ ok: true, token: { breadboardSessionId: "9", conversationId: 90, hermesSessionId: "h" } }), tokenAllows: () => allowed },
    "@/lib/hermes/runtime-store.ts": { getRuntimeSessionById: () => session, runtimeExternalSessionId: () => "h" },
    "@/lib/bots/server.ts": { botsStore },
    "@/lib/bots/store.ts": botModule,
    "@/lib/bots/mentions.ts": await import("../src/lib/bots/mentions.ts"),
    "@/lib/bots/presets.ts": await import("../src/lib/bots/presets.ts"),
    "@/lib/bots/types.ts": await import("../src/lib/bots/types.ts"),
  });
  const call = async args => { const response = await route.POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify({ args }) })); return { status: response.status, body: await response.json() }; };
  const job = name => `You are ${name}, the user's chess coach. Works from: their games and the web. Method: review each game move by move and find the turning point. Delivers: annotated games and drills. Quality bar: every line checked. Hands off: reading lists to Nova.`;
  assert.equal((await call({ action: "create", name: "Rook", description: "", personality: "You are Rook. Be nice." })).status, 400, "a one-line persona is sent back for a real job");
  const made = await call({ action: "create", name: "Rook", description: "Chess coach.", personality: job("Rook"), memories: ["Rated about 1200 on Lichess.", "  "] });
  assert.equal(made.status, 200);
  assert.equal(made.body.data.created.handle, "rook");
  assert.equal(made.body.data.created.memories, 1);
  assert.match(made.body.data.note, /schedule_create[\s\S]*@rook/, "Bread is pointed at routines for recurring jobs");
  const rook = botsStore().list(1).find(bot => bot.name === "Rook");
  assert.match(rook.personality, /chess coach[\s\S]*do the work instead of describing it/, "every created bot gets the team's work rules");
  assert.ok(rook.avatar.shape && /^#[0-9a-f]{6}$/i.test(rook.avatar.color), "a missing avatar is chosen for it");
  assert.deepEqual(botsStore().recall(1, rook.id).map(memory => memory.text), ["Rated about 1200 on Lichess."], "the request's facts are its first memories");
  assert.equal((await call({ action: "create", name: "rook", description: "", personality: job("rook") })).status, 409, "handle clash");
  assert.equal((await call({ action: "create", name: "Bread", description: "", personality: job("Bread") })).status, 409, "Bread is taken");
  assert.equal((await call({ name: "Pawn", description: "", personality: job("Pawn"), avatar: { shape: "cat", color: "#123456", face: "mouth" }, effort: "high" })).body.data.created.avatar.shape, "cat", "create is the default action");
  assert.equal((await call({ action: "create", name: "Bad", description: "", personality: job("Bad"), effort: "turbo" })).status, 400);

  // "Give Rook a red avatar and make it think harder": only those fields change.
  const updated = await call({ action: "update", bot: "@rook", avatar: { color: "#e5484d" }, effort: "high" });
  assert.equal(updated.status, 200);
  const rook2 = botsStore().get(1, rook.id);
  assert.deepEqual([rook2.avatar.shape, rook2.avatar.color, rook2.effort, rook2.personality], [rook.avatar.shape, "#e5484d", "high", rook.personality]);
  assert.equal((await call({ action: "update", bot: "rook", name: "Pawn" })).status, 409, "a rename cannot take a teammate's handle");
  assert.equal((await call({ action: "update", bot: "rook", personality: "short" })).status, 400);
  assert.equal((await call({ action: "update", bot: "bread", description: "x" })).status, 400, "Bread is not a bot to edit");
  assert.equal((await call({ action: "update", bot: "nobody", description: "x" })).status, 404);
  assert.equal((await call({ action: "update", bot: "sage", description: "Exam coach." })).body.data.updated.description, "Exam coach.", "defaults can be tuned too");
  botsStore().save(1, { ...botsStore().get(1, "sage"), description: "Study coach." }, "sage");

  session.user_id = 2;
  assert.equal(botsStore().list(2).some(bot => bot.name === "Rook"), false, "created on the caller's team only");
  assert.equal((await call({ action: "remove", bot: "rook" })).status, 404, "another account cannot touch it");
  session.user_id = 1;
  assert.equal((await call({ action: "remove", bot: "pawn" })).body.data.removed, "Pawn");
  assert.equal(botsStore().list(1).some(bot => bot.name === "Pawn"), false);
  allowed = false;
  assert.equal((await call({ action: "create", name: "Knight", description: "", personality: job("Knight") })).status, 403);
  for (const bot of botsStore().list(1).filter(bot => ["Rook", "Pawn"].includes(bot.name))) botsStore().archive(1, bot.id);
});

test("a routine whose prompt names a bot runs as that bot (orgo/rakazo routines)", async () => {
  const sent = [];
  const runner = loadModule(new URL("../src/lib/schedules/runner.ts", import.meta.url), {
    "../conversations/store.ts": conversations,
    "../conversations/turn-service.ts": { startConversationTurn: async input => { sent.push(input); return { accepted: false, error: "stop here" }; } },
    "../plan/agent-tracking.ts": { trackScheduledChatStarted: () => {}, trackScheduledChatFinished: () => {} },
    "../hermes/event-stream.ts": { startSessionEventPump: () => {}, waitForSessionEventPump: async () => {} },
    "../hermes/run-store.ts": { getRuntimeRun: () => null },
    "../hermes/route-core.ts": { requireEnabled: () => {} },
    "../hermes/session-service.ts": { authorizeGardenAccess: () => null, resolveConversationRuntime: async () => ({}) },
    "./bot.ts": await import("../src/lib/schedules/bot.ts"),
    "./types.ts": await import("../src/lib/schedules/types.ts"),
    "./conversation-policy.ts": await import("../src/lib/schedules/conversation-policy.ts"),
    "../db.ts": { __esModule: true, default: db },
  });
  const { botTurnPersona } = await import("../src/lib/bots/team.ts");
  const job = { id: 41, user_id: 1, surface: "dashboard_terminal", garden_slug: null, prompt: "@nova summarize this week's AI research news",
    conversation_policy: "always", delivery_mode: "chat", delivery_channel: null, model: null, reasoning_effort: null };
  await runner.runScheduledChatJob(job);
  assert.equal(sent.length, 1, "the routine dispatched one ordinary turn");
  const turn = sent[0];
  assert.equal(turn.text, job.prompt, "the routine's prompt is the turn's text, mention included");
  const persona = botTurnPersona({ userId: 1, conversationPublicId: turn.conversation.public_id, text: turn.text });
  assert.match(persona, /your name is "Nova"/, "the routine runs as Nova");
  assert.match(persona, /schedule_create with a prompt like "@nova/, "bots are told how to own a routine");
  assert.match(persona, /computer and browser, the user's connected apps/, "bots know they share Bread's toolset");
  const plain = botTurnPersona({ userId: 1, conversationPublicId: turn.conversation.public_id, text: "summarize the news" });
  assert.doesNotMatch(plain, /your name is "Nova"/, "a routine with no handle runs as Bread");

  // orgo-teammates check-ins never interrupt: a message in the last 20 minutes skips the run.
  const checkin = { ...job, id: 42, prompt: "[check-in] my exams", conversation_policy: "open_when_objective_met" };
  conversations.reserveConversationTurn({ conversation: turn.conversation, clientMessageId: "active-now", surface: "dashboard_terminal", content: "hi" });
  assert.deepEqual(await runner.runScheduledChatJob(checkin), { status: "ok", conversationId: null, objectiveDecision: "pending" });
  assert.equal(sent.length, 1, "no check-in turn while the user is chatting");
  db.prepare("UPDATE conversation_messages SET created_at = datetime('now', '-1 hour') WHERE role = 'user'").run();
  await runner.runScheduledChatJob(checkin);
  assert.equal(sent.length, 2, "a quiet user gets the check-in");
  assert.match(sent[1].text, /proactive check-in[\s\S]*my exams/);
});

test("Capabilities Bots editor, saved avatars, chat navigation and lifecycle work in Chromium", { timeout: 120_000 }, async () => {
  userId = 1;
  const root = fileURLToPath(new URL("../", import.meta.url));
  const bundle = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React, {useEffect,useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {CommandHub} from './src/app/components/hermes/command-hub';
      import {BotConversationProvider,BotConversationIdentity,MentionedBot} from './src/app/components/bots/bot-conversation';
      import {UserMessageText} from './src/app/components/hermes/command-text';
      import TerminalSidebar from './src/app/components/hermes/terminal-sidebar';
      import BotSettingsDialog from './src/app/components/bots/bot-settings-dialog';
      import AssistantResponseMeta from './src/app/components/assistant-response-meta';
      function App() {
        const [open,setOpen]=useState(true), [chat,setChat]=useState(localStorage.getItem('test-chat'));
        const [active,setActive]=useState(true), [label,setLabel]=useState('Thinking');
        const [editing,setEditing]=useState(null);
        useEffect(()=> { const fn=e=>{setChat(e.detail.chatId);localStorage.setItem('test-chat',e.detail.chatId)}; window.addEventListener('breadboard:chat-notification-open-request',fn); return ()=>window.removeEventListener('breadboard:chat-notification-open-request',fn); },[]);
        if (location.search === '?rail') return <main><TerminalSidebar chats={['Bread','Sage'].map(title => ({
          id:'conv_'+title, title, defaultBotId:title.toLowerCase(), defaultBotContacted:true,
          updatedAt:'', active:false, pinned:false, unread:false, highlight:null,
        }))} showBots onEditBot={botId=>setEditing({botId})} loading={false} collapsed={false} onOpenChat={()=>{}} />
          {editing && <BotSettingsDialog botId={editing.botId} onClose={()=>setEditing(null)} />}</main>;
        return <main><h1>Breadboard · Bot conversation</h1><BotConversationProvider conversationId={chat}>
          <BotConversationIdentity/><div data-bot-chat><AssistantResponseMeta active={active} label={label} onDisclosureToggle={()=>{}} /></div>
        </BotConversationProvider><output data-chat>{chat||'Ordinary chat'}</output>
        <section aria-label="Mention reply"><UserMessageText content="@byte explain flux, mail me@x.com"/>
          <MentionedBot text="@byte explain flux, mail me@x.com"><AssistantResponseMeta active={false} label="Thinking"/></MentionedBot></section>
        <div><button onClick={()=>{setActive(true);setLabel('Thinking')}}>Think</button><button onClick={()=>{setActive(true);setLabel('Waiting for your answer')}}>Wait</button><button onClick={()=>setActive(false)}>Complete</button><button onClick={()=>setChat(null)}>Ordinary chat</button></div>
        <div style={{position:'fixed',bottom:24,left:24}}><CommandHub open={open} onOpenChange={setOpen} onSelect={()=>{}} surface="dashboard_terminal"/></div></main>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    ` }, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "framework-and-unrelated-panels", setup(builder) {
      builder.onResolve({ filter: /^\.\/artifact-panel$/ }, () => ({ path: "artifact-icon", namespace: "rail-icon" }));
      builder.onLoad({ filter: /.*/, namespace: "rail-icon" }, () => ({ contents: "export const ArtifactArchiveIcon=()=>null" }));
      builder.onResolve({ filter: /^next\/(dynamic|navigation)$/ }, args => ({ path: args.path, namespace: "fixture" }));
      // Keep the real capabilities shell and all bot components; omit unrelated agents' settings.
      builder.onResolve({ filter: /(?:settings-dialog|preferences-dialog|browser-operator|skills-catalog-panel|workflow-templates-panel|reference-chats-panel)$/ }, args =>
        args.path.endsWith("/bot-settings-dialog") ? undefined : { path: args.path, namespace: "empty-panel" });
      builder.onLoad({ filter: /.*/, namespace: "empty-panel" }, () => ({ contents: "export default function Panel(){return null} export const BrowserOperatorDialog=Panel;" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ resolveDir: root, loader: "tsx", contents: args.path === "next/dynamic" ? "import React,{lazy,Suspense} from 'react'; export default function dynamic(load,{loading:Loading}={}){const Component=lazy(async()=>{if(Loading && window.deferBotsModule) await new Promise(resolve=>{window.releaseBotsModule=resolve});const m=await load();return typeof m==='function'?{default:m}:m});return props=><Suspense fallback={Loading?<Loading/>:null}><Component {...props}/></Suspense>}" : "export const usePathname=()=>'/dashboard'; export const useRouter=()=>({push:url=>{window.pushedUrl=url}});" }));
    } }],
  });
  const css = await postcss([tailwind()]).process('@import "tailwindcss" source(none); @source "../src/app/components/bots"; @source "../src/app/components/hermes/command-hub.tsx"; @source "../src/app/components/hermes/loading-rows.tsx";', { from: path.join(root,"tests/bots-test.css") });
  const theme = `:root{--ink:#303731;--ink-heading:#203528;--ink-muted:#697367;--paper:#f6f5ee;--paper-surface:#fffef8;--paper-raised:#f9f8f1;--paper-strong:#eaece1;--line:#dce0d4;--botanical:#46664d;--danger:#a73737}body{background:var(--paper);font-family:Arial,sans-serif;color:var(--ink)}main{max-width:800px;margin:40px auto;padding:20px}h1{margin-bottom:20px}main>div>button{padding:8px} .assistant-response-meta canvas{vertical-align:middle}`;
  const serverErrors = [];
  const server = createServer(async (request,response) => {
    try {
      const url = new URL(request.url,"http://localhost");
      if (url.pathname === "/bundle.js") { response.setHeader("content-type","text/javascript"); response.end(bundle.outputFiles[0].text); }
      else if (url.pathname === "/style.css") { response.setHeader("content-type","text/css");response.end(css.css+theme); }
      else if (url.pathname === "/api/telegram/initiative") {
        response.setHeader("content-type","application/json");
        response.end(JSON.stringify({ settings: { mode: "off", sources: {} }, recent: [], watching: [] }));
      }
      else if (url.pathname === "/api/bots") {
        const chunks=[]; for await (const chunk of request) chunks.push(chunk);
        const body=Buffer.concat(chunks).toString();
        const result=await api[request.method](new Request(url,{method:request.method,...(body?{body}:{})}));
        response.writeHead(result.status,Object.fromEntries(result.headers));response.end(await result.text());
      } else if (url.pathname.startsWith("/api/")) {
        response.setHeader("content-type","application/json");
        response.end(JSON.stringify(url.pathname === "/api/hermes/commands" ? commandCatalog() : { items: [], skills: [], agents: [] }));
      } else { response.setHeader("content-type","text/html");response.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>'); }
    } catch (error) {serverErrors.push(error);response.writeHead(500);response.end(error.message);}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  let browser;
  try {
    const executablePath=["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe","C:/Program Files/Microsoft/Edge/Application/msedge.exe","/usr/bin/chromium"].find(fs.existsSync);
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    const page=await browser.newPage({viewport:{width:1100,height:900}});
    page.setDefaultTimeout(10_000);
    const errors=[];page.on("pageerror",error=>{errors.push(error.message);process.stderr.write(error.stack+"\n");});
    let releaseRoster;
    let rosterReady = new Promise(resolve => { releaseRoster = resolve; });
    let rosterRequests = 0;
    await page.route("**/api/bots", async route => {
      if (route.request().method() === "GET") { rosterRequests++; await rosterReady; }
      await route.continue();
    });
    const preloaded = page.waitForRequest(request => new URL(request.url()).pathname === "/api/bots");
    await page.goto(`http://127.0.0.1:${server.address().port}/dashboard`);
    await preloaded;
    await page.evaluate(() => { window.deferBotsModule = true; });
    await page.getByRole("tab",{name:"Bots",exact:true}).click();
    await page.getByRole("status", { name: "Loading bots", exact: true }).waitFor();
    assert.equal(await page.getByRole("textbox", { name: "Search bots", exact: true }).count(), 1, "the Bots panel is available without waiting for a dynamic chunk");
    await page.evaluate(() => { window.deferBotsModule = false; });
    await page.getByRole("textbox", { name: "Search bots", exact: true }).waitFor();
    assert.equal(await page.getByRole("status", { name: "Loading bots", exact: true }).count(), 1, "data loading keeps the same skeleton rows");
    releaseRoster();
    await page.getByRole("button",{name:"Chat with Sage",exact:true}).waitFor();
    // An @mention is chat blue, and the mentioned bot's reply wears its icon as in its own chat.
    const mention = page.locator("section[aria-label='Mention reply'] [data-bot-mention]");
    assert.deepEqual(await mention.allTextContents(), ["@byte"], "the bot mention is marked; the email is not");
    assert.match(await mention.getAttribute("class"), /text-\[var\(--chat-link\)\]/);
    await page.locator("section[aria-label='Mention reply'] .assistant-response-meta [data-bot-avatar=mech]").waitFor({ timeout: 10_000 });
    assert.equal(rosterRequests, 1, "mounting the tab reuses its pending preload");
    assert.equal(await page.locator("section[aria-label=Bots] [data-bot-avatar]").count(),botsStore().list(1).length, "every bot draws its own avatar");
    assert.equal(await page.locator("section[aria-label=Bots] [data-primary-bot=bread] [role=img], section[aria-label=Bots] [data-primary-bot=bread] canvas").count(),0, "Bread, the primary bot, leads the roster by name with no avatar");
    const avatar = page.getByRole("button", { name: "Chat with Sage", exact: true }).locator("canvas");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await avatar.scrollIntoViewIfNeeded();
    const firstFrame = await avatar.evaluate(canvas => canvas.toDataURL());
    await page.waitForFunction(before => document.querySelector('[aria-label="Chat with Sage"] canvas')?.toDataURL() !== before, firstFrame);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator('[aria-label="Chat with Sage"] [data-bot-paused="true"]').waitFor();
    const reducedFrame = await avatar.evaluate(canvas => canvas.toDataURL());
    await page.waitForTimeout(200);
    assert.equal(await avatar.evaluate(canvas => canvas.toDataURL()), reducedFrame, "roster avatars respect reduced motion");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.locator('[aria-label="Chat with Sage"] [data-bot-paused="false"]').waitFor();
    await page.getByRole("tab", { name: "Agents", exact: true }).click();
    await page.getByRole("tab", { name: "Bots", exact: true }).click();
    await page.getByRole("button", { name: "Chat with Sage", exact: true }).waitFor();
    assert.equal(rosterRequests, 1, "returning to Bots uses the cached roster");
    assert.equal(await page.getByRole("status", { name: "Loading bots", exact: true }).count(), 0);
    // A long chat used to let the 30-second cache expire and blank the tab.
    // Hold revalidation open to prove an expired roster stays immediately usable.
    rosterReady = new Promise(resolve => { releaseRoster = resolve; });
    await page.getByRole("tab", { name: "Agents", exact: true }).click();
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 5 * 60_000 + 1; });
    const refreshStarted = page.waitForRequest(request => new URL(request.url()).pathname === "/api/bots");
    await page.getByRole("tab", { name: "Bots", exact: true }).click();
    await refreshStarted;
    assert.equal(await page.getByRole("button", { name: "Chat with Sage", exact: true }).count(), 1, "expired cached bots paint before refresh finishes");
    assert.equal(await page.getByRole("status", { name: "Loading bots", exact: true }).count(), 0);
    assert.equal(rosterRequests, 2, "tab preload and mount share one background refresh");
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/bots");
    releaseRoster();
    await (await refreshed).finished();
    await page.unroute("**/api/bots");
    const screenshotRoot=path.resolve(process.env.BOTS_QA_DIR || path.join(root,"../qa"));fs.mkdirSync(screenshotRoot,{recursive:true});
    await page.screenshot({path:path.join(screenshotRoot,"bots-capabilities.png")});
    const source = conversations.createConversation({ userId: 1, title: "Antenna bench log", surface: "quartz_ai" });
    conversations.reserveConversationTurn({ conversation: source, surface: source.surface, clientMessageId: "antenna-reading", content: "@bread keep this reading for the next run." });
    conversations.completeAssistantMessage({ conversationId: source.id, clientMessageId: "antenna-reading", content: "The reading was 27 millivolts." });
    await page.locator('[data-primary-bot="bread"]').getByRole("button", { name: "Open chat", exact: true }).click();
    const breadId = db.prepare("SELECT public_id FROM conversations WHERE user_id = 1 AND origin_label = 'Primary'").get().public_id;
    await page.waitForFunction(id => document.querySelector("[data-chat]")?.textContent === id, breadId);
    await page.getByText(/^Recent work in other chats/).click();
    assert.ok((await page.getByRole("link", { name: "Antenna bench log" }).getAttribute("href")).includes(source.public_id));
    await page.getByText("The reading was 27 millivolts.", { exact: true }).waitFor();
    await page.getByRole("button",{name:"Open capabilities",exact:true}).click();
    await page.getByRole("button",{name:"New bot",exact:true}).click();
    await page.getByLabel("Name",{exact:true}).fill("Luna Browser");
    await page.getByLabel("Short description").fill("A curious astronomy companion");
    await page.getByLabel("Personality",{exact:true}).fill("Speak warmly. Explain astronomy with playful analogies.");
    await page.getByRole("button",{name:"cat avatar",exact:true}).click();
    await page.getByLabel("Avatar color").fill("#aa66dd");
    await page.getByLabel("Avatar face",{exact:true}).selectOption("mouth");
    await page.getByLabel("Preview activity").selectOption("sleeping");
    assert.equal(await page.locator("form [data-bot-state=sleeping]").count(),1);
    let rejectFirstSave=true;
    await page.route("**/api/bots",route=>{
      if(rejectFirstSave && route.request().method()==="POST") {
        rejectFirstSave=false;
        return route.fulfill({status:503,contentType:"application/json",body:JSON.stringify({error:"Temporary save failure"})});
      }
      return route.continue();
    });
    await page.getByRole("button",{name:"Create bot",exact:true}).click();
    await page.getByRole("alert").filter({hasText:"Temporary save failure"}).waitFor();
    assert.equal(await page.getByLabel("Name",{exact:true}).inputValue(),"Luna Browser","a failed save must preserve the draft");
    await page.getByRole("button",{name:"Create bot",exact:true}).click();
    await page.getByRole("button",{name:"Chat with Luna Browser",exact:true}).waitFor();
    const saved=botsStore().list(1).find(bot=>bot.name==="Luna Browser");
    assert.deepEqual(saved.avatar,{shape:"cat",color:"#aa66dd",face:"mouth"});
    await page.getByRole("button",{name:"Edit Luna Browser",exact:true}).click();
    assert.equal(await page.getByLabel("Personality",{exact:true}).inputValue(),"Speak warmly. Explain astronomy with playful analogies.");
    await page.getByLabel("Name",{exact:true}).fill("Luna Revised");
    await page.getByRole("button",{name:"star avatar",exact:true}).click();
    await page.getByRole("button",{name:"Save changes",exact:true}).click();
    await page.getByRole("button",{name:"Chat with Luna Revised",exact:true}).click();
    await page.locator(`[data-conversation-bot="${saved.id}"]`).waitFor();
    const chatId=await page.locator("[data-chat]").textContent();
    assert.equal(botPersonalityPrompt(botsStore().forConversation(1,chatId)).includes("Luna Revised"),true);
    assert.equal(await page.locator("[data-bot-chat] .assistant-response-meta [data-bot-state=working]").count(),1);
    const avatarSelector = "[data-bot-chat] .assistant-response-meta canvas[data-bot-avatar]";
    const chatAvatar = page.locator(avatarSelector);
    const working=await chatAvatar.evaluate(canvas=>canvas.toDataURL());
    await page.waitForFunction(({ selector, before }) => {
      const canvas = document.querySelector(selector);
      return canvas && canvas.toDataURL() !== before;
    }, { selector: avatarSelector, before: working });
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.locator('[data-bot-chat] .assistant-response-meta [data-bot-paused="true"]').waitFor();
    const still=await chatAvatar.evaluate(canvas=>canvas.toDataURL());
    await page.waitForTimeout(200);
    assert.equal(await chatAvatar.evaluate(canvas=>canvas.toDataURL()),still,"reduced-motion changes must stop a live avatar");
    await page.emulateMedia({reducedMotion:"no-preference"});
    await page.locator('[data-bot-chat] .assistant-response-meta [data-bot-paused="false"]').waitFor();
    await page.getByRole("button",{name:"Wait",exact:true}).click();
    assert.equal(await page.locator("[data-bot-chat] .assistant-response-meta [data-bot-state=default]").count(),1);
    await page.getByRole("button",{name:"Complete",exact:true}).click();
    assert.equal(await page.locator("[data-bot-chat] .assistant-response-meta [data-bot-state=sleeping]").count(),1);
    assert.equal(await page.locator('[data-bot-chat] .assistant-response-meta [data-bot-paused="true"]').count(),1);
    // Saved identity survives a reload and changing between regular and bot chats.
    await page.reload();
    await page.getByRole("tab",{name:"Bots",exact:true}).click();
    await page.getByRole("button",{name:"Chat with Luna Revised",exact:true}).click();
    assert.equal(await page.locator("[data-chat]").textContent(),chatId);
    await page.locator("[data-bot-chat] .assistant-response-meta [data-bot-state=working]").waitFor();
    await page.screenshot({path:path.join(screenshotRoot,"bots-thinking.png")});
    await page.getByRole("button",{name:"Ordinary chat",exact:true}).click();
    assert.equal(await page.locator("[data-bot-chat] .assistant-response-meta [data-bot-avatar]").count(),0);
    await page.getByRole("button",{name:"Open capabilities",exact:true}).click();
    await page.getByRole("button",{name:"Duplicate Luna Revised",exact:true}).click();
    assert.equal(await page.getByLabel("Name",{exact:true}).inputValue(),"Luna Revised-2");
    await page.getByRole("button",{name:"Create bot",exact:true}).click();
    await page.getByRole("button",{name:"Remove Luna Revised-2",exact:true}).click();
    await page.getByRole("button",{name:"Remove bot",exact:true}).click();
    await page.getByRole("button",{name:"Chat with Luna Revised-2",exact:true}).waitFor({state:"detached"});
    await page.setViewportSize({width:390,height:844});
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.getByRole("button",{name:"New bot",exact:true}).click();
    await page.screenshot({path:path.join(screenshotRoot,"bots-editor-mobile.png")});
    await page.getByRole("button",{name:"Cancel",exact:true}).scrollIntoViewIfNeeded();
    await page.screenshot({path:path.join(screenshotRoot,"bots-editor-mobile-options.png")});
    await page.goto(`http://127.0.0.1:${server.address().port}/dashboard?rail`);
    await page.getByRole("button", { name: "Manage bots", exact: true }).click();
    const rosterDialog = page.getByRole("dialog", { name: "Manage bots" });
    await rosterDialog.getByRole("button", { name: "Chat with Sage" }).waitFor();
    await page.keyboard.press("Escape");
    await rosterDialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Sage", exact: true }).hover();
    await page.getByRole("button", { name: "Edit Sage", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Bot settings" });
    await dialog.getByLabel("Short description").fill("Sidebar edit saved in the bot directory.");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(botsStore().get(1, "sage").description, "Sidebar edit saved in the bot directory.");
    await page.getByRole("button", { name: "Bread", exact: true }).hover();
    await page.getByRole("button", { name: "Edit Bread", exact: true }).click();
    await dialog.getByText("Suggestions from Bread", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true,"mobile layout must not overflow");
    assert.deepEqual(errors,[]);assert.deepEqual(serverErrors,[]);
  } finally {await browser?.close();await new Promise(resolve=>server.close(resolve));}
});
