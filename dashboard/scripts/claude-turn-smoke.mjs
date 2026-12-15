// Live check of a Claude turn on the real Breadboard stack: real SQLite, the
// turn service the Terminal chat uses, a real Hermes server with the
// Breadboard plugin, the event pump, and a running ChatMock as the provider,
// all in an isolated data folder. Nothing is a fixture except that folder.
//
//   Part 1  A long written answer: the chat ends with the whole essay as the
//           assistant message, not a follow-up line about it (2026-11-30: an
//           essay was filed as interim narration and the user saw only "the
//           rewritten essay above is the finished version").
//   Part 2  Stop: a running turn is cancelled, the run is recorded as
//           cancelled, and no Claude CLI is left generating.
//
// Spends real Claude quota (one essay and a few seconds of a second answer).
// Run from dashboard:
//   node --experimental-strip-types scripts/claude-turn-smoke.mjs --chatmock http://127.0.0.1:<port> [--model cliproxy/claude-opus-5-5] [--effort high]
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const chatmock = flag("--chatmock");
if (!chatmock) {
  console.error("Usage: claude-turn-smoke.mjs --chatmock <ChatMock URL, e.g. http://127.0.0.1:57200> [--model <id>] [--effort <level>]");
  process.exit(1);
}
const model = flag("--model", "cliproxy/claude-opus-5-5");
const effort = flag("--effort", "high");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const smokeRoot = path.join(root, ".tmp", "smoke");
fs.mkdirSync(smokeRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(smokeRoot, "claude-turn-smoke-"));
const token = crypto.randomUUID();
const toolSecret = crypto.randomUUID();
const logs = [];
const children = new Set();
let db;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const step = text => console.log(`[${new Date().toLocaleTimeString()}] ${text}`);

function kill(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true });
  else child.kill("SIGKILL");
  children.delete(child);
}

/** Claude CLI processes started by ChatMock (their temp folders are named for it). */
function claudeClis() {
  if (process.platform !== "win32") return [];
  const out = spawnSync("powershell", ["-NoProfile", "-Command",
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^claude' -and $_.CommandLine -match 'breadboard-claude-' } | ForEach-Object { '{0}@{1:HH:mm:ss}' -f $_.ProcessId, $_.CreationDate }"],
    { encoding: "utf8", windowsHide: true });
  return out.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}
const claudeCliCount = () => claudeClis().length;

// Tool callbacks land here. The essay and stop parts need none, so without
// --real-tools it only answers 404. With it, a Hermes tool call runs the real
// Breadboard route handler in this process, against this run's database, so a
// skill part can see its tool actually succeed.
const realTools = argv.includes("--real-tools");
const internal = http.createServer(async (req, res) => {
  const match = /^\/api\/hermes\/tools\/([a-z0-9-]+)(?:\/|\?|$)/.exec(req.url || "");
  const routeFile = match && path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/app/api/hermes/tools", match[1], "route.ts");
  if (!realTools || !routeFile || !fs.existsSync(routeFile)) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end("{}");
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const route = await import(pathToFileURL(routeFile).href);
    const handler = route[req.method || "GET"];
    if (typeof handler !== "function") throw new Error(`${match[1]} has no ${req.method} handler`);
    const response = await handler(new Request(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers: Object.entries(req.headers).filter(([, v]) => typeof v === "string"),
      body: chunks.length && req.method !== "GET" ? Buffer.concat(chunks) : undefined,
    }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    logs.push(`[real-tools] ${req.url}: ${error?.stack || error}\n`);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: String(error?.message || error) }));
  }
});

async function startHermes(home, port, modelBase) {
  const python = process.env.BREADBOARD_TEST_PYTHON || path.join(root, "desktop/build-resources/runtimes/python/python.exe");
  const child = spawn(python, [path.join(root, "hermes-agent/breadboard_runtime.py"), "serve", "--isolated", "--host", "127.0.0.1", "--port", String(port), "--no-open"], {
    cwd: path.join(root, "hermes-agent"), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HERMES_HOME: home, HERMES_DESKTOP: "1", HERMES_SERVE_HEADLESS: "1", OPENAI_BASE_URL: modelBase, OPENAI_API_KEY: "local" },
  });
  children.add(child);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { logs.push(String(chunk)); });
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`Hermes exited: ${child.exitCode}`);
    try { if ((await fetch(`${process.env.HERMES_BASE_URL}/api/status`, { signal: AbortSignal.timeout(1_000) })).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error("Hermes startup timed out");
    await pause(250);
  }
  return child;
}

let failed = false;
try {
  const modelBase = `${chatmock.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1`;
  assert.equal((await fetch(`${modelBase}/models`, { signal: AbortSignal.timeout(5_000) })).ok, true, `ChatMock is not answering at ${modelBase}`);
  await new Promise(resolve => internal.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${internal.address().port}`;
  const portServer = http.createServer();
  await new Promise(resolve => portServer.listen(0, "127.0.0.1", resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  Object.assign(process.env, {
    BREADBOARD_DATA_DIR: path.join(scratch, "data"), BREADBOARD_REPO_ROOT: root,
    HERMES_ROOT: path.join(scratch, "workspaces"), HERMES_BASE_URL: `http://127.0.0.1:${port}`,
    HERMES_DASHBOARD_SESSION_TOKEN: token, BREADBOARD_INTERNAL_URL: base,
    BREADBOARD_HERMES_TOOL_SECRET: toolSecret, CHATMOCK_BASE_URL: modelBase,
    NEXTAUTH_SECRET: crypto.randomUUID(),
    // The skill part needs the real first-party skills; the others need none.
    HERMES_FIRST_PARTY_SKILLS_ROOT: flag("--only", "").includes("skill")
      ? path.join(root, "hermes-skills", "prebuilt")
      : path.join(scratch, "skills"),
  });
  const home = path.join(scratch, "hermes-home");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(scratch, "skills"));
  fs.writeFileSync(path.join(home, "config.yaml"), [
    "model:", `  default: ${JSON.stringify(model)}`, "  provider: custom", `  base_url: ${modelBase}`, "  context_length: 256000",
    "plugins:", "  enabled: [breadboard]",
    // The same tool sets and always-visible tools the desktop app generates
    // (native/runtime-core/src/service_environment.rs), so the request this
    // check measures is the size a real chat sends.
    "toolsets: [breadboard, web, computer_use]",
    "web:", "  search_backend: ddgs", "  extract_backend: fetch",
    "auxiliary:", "  title_generation:", "    enabled: false",
    "compression:", "  protect_first_n: 0", "  threshold_tokens: 120000",
    "memory:", "  memory_enabled: false", "  user_profile_enabled: false",
    "tools:", "  tool_search:", "    enabled: on", "    always_visible:",
    ...["garden_list", "garden_search", "garden_get_page", "garden_get_source_excerpt", "document_skill_read",
      "chat_search", "browser_terminal", "weather_forecast", "garden_get_source_figure", "skill_open",
      "terminal_execute_command", "artifact_import", "mcp_call"].map(name => `      - ${name}`),
    "agent:", "  coding_context: off", "  tool_use_enforcement: false", "  api_max_retries: 3", "  image_input_mode: native", "",
  ].join("\n"));
  await startHermes(home, port, modelBase);
  step("Hermes ready; importing the actual Breadboard turn pipeline.");
  await import("./learn-worker-import-hook.mjs");
  ({ default: db } = await import("../src/lib/db.ts"));
  const { createConversation, listConversationMessages } = await import("../src/lib/conversations/store.ts");
  const { startConversationTurn } = await import("../src/lib/conversations/turn-service.ts");
  const { waitForSessionEventPump } = await import("../src/lib/hermes/event-stream.ts");
  const { cancelRuntimeSessionWork } = await import("../src/lib/hermes/session-cancel.ts");
  db.prepare("INSERT INTO users(username,email,password_hash) VALUES ('claude-turn-smoke','claude@example.invalid','unused')").run();
  const answer = (conversation, clientMessageId) =>
    listConversationMessages(conversation.id).find(m => m.client_message_id === clientMessageId && m.role === "assistant");
  const runFor = conversation => db.prepare(`SELECT r.id, r.status, r.started_at, r.finished_at FROM hermes_runs r
    JOIN hermes_runtime_sessions s ON s.id=r.runtime_session_id WHERE s.conversation_id=? ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`).get(conversation.id);

  const only = flag("--only", "essay,stop").split(",");
  if (only.includes("essay")) {
  // ---------------------------------------------------------------- Part 1
  step(`PART 1: a long written answer from ${model} at ${effort} effort.`);
  const essayChat = createConversation({ userId: 1, title: "Essay" });
  const started = Date.now();
  const essayTurn = await startConversationTurn({
    conversation: essayChat, clientMessageId: "essay-turn", surface: "dashboard_terminal", model, reasoningEffort: effort, personalize: false,
    text: "Write a 1200-word essay with headings, a few bullet lists and formulas explaining the perceptron, Cover's theorem and the curse of dimensionality for a first-year student. Start with a concrete everyday example and work up from there. Once you know the basics the rest follows. Give me the full essay here in the chat, not as a file.",
  });
  assert.equal(essayTurn.accepted, true, JSON.stringify(essayTurn).slice(0, 600));
  await Promise.race([waitForSessionEventPump(essayTurn.session), pause(600_000).then(() => { throw new Error("The essay turn did not end in 10 minutes"); })]);
  const essay = answer(essayChat, "essay-turn");
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  assert.equal(essay?.status, "complete", JSON.stringify(essay).slice(0, 600));
  const words = essay.content.trim().split(/\s+/).length;
  step(`The chat's answer: ${words} words in ${seconds}s, run ${runFor(essayChat).status}. It begins: "${essay.content.trim().slice(0, 90).replace(/\s+/g, " ")}"`);
  assert.ok(words >= 800, `the answer shown is only ${words} words: "${essay.content.slice(0, 300)}"`);
  assert.match(essay.content, /^#{1,3} /m, "the answer shown has no headings");
  assert.equal(runFor(essayChat).status, "completed");
  }
  if (only.includes("skill")) {
  // ---------------------------------------------------------------- Part 3
  // A "/" skill on Claude reaches the same tools it reaches on GPT: the turn
  // calls the skill's own function (2026-12-02: /humanize on Claude did not).
  step(`PART 3: /humanize on ${model}.`);
  const skillChat = createConversation({ userId: 1, title: "Skill" });
  const skillTurn = await startConversationTurn({
    conversation: skillChat, clientMessageId: "skill-turn", surface: "dashboard_terminal", model, reasoningEffort: effort, personalize: false,
    superAgent: true, yoloMode: true,
    text: flag("--skill-text", "/humanize this paragraph of my blog post: \"In today's fast-paced digital landscape, leveraging cutting-edge tools is paramount. Our team delved into the intricacies of remote work, unlocking a myriad of benefits that foster seamless collaboration.\""),
  });
  assert.equal(skillTurn.accepted, true, JSON.stringify(skillTurn).slice(0, 600));
  await Promise.race([waitForSessionEventPump(skillTurn.session), pause(300_000).then(() => { throw new Error("The skill turn did not end in 5 minutes"); })]);
  const reply = answer(skillChat, "skill-turn");
  const calls = (JSON.parse(reply?.metadata || "{}").toolCalls || []).map(call => `${call.toolName}:${call.success}`);
  step(`Status ${reply?.status}; tool calls: ${calls.join(", ") || "none"}. It begins: "${String(reply?.content || "").trim().slice(0, 300).replace(/\s+/g, " ")}"`);
  const expected = new RegExp(flag("--expect-tool", "^humanize_check"));
  assert.ok(calls.some(call => expected.test(call)), `the skill turn never called a tool matching ${expected}`);
  if (realTools) assert.ok(calls.some(call => expected.test(call) && call.endsWith(":true")), `no call matching ${expected} succeeded: ${calls.join(", ")}`);
  step(`First tool call: ${calls[0] || "none"}.`);
  }
  if (!only.includes("stop")) throw Object.assign(new Error("done"), { done: true });

  // ---------------------------------------------------------------- Part 2
  step("PART 2: Stop while Claude is answering.");
  const stopChat = createConversation({ userId: 1, title: "Stop" });
  const stopTurn = await startConversationTurn({
    conversation: stopChat, clientMessageId: "stop-turn", surface: "dashboard_terminal", model, reasoningEffort: effort, personalize: false,
    text: "Write a 4000-word history of the transistor as plain prose, here in the chat.",
  });
  assert.equal(stopTurn.accepted, true, JSON.stringify(stopTurn).slice(0, 600));
  const waitUntil = Date.now() + 90_000;
  while (claudeCliCount() === 0 && Date.now() < waitUntil) await pause(500);
  assert.ok(claudeCliCount() > 0, "no Claude CLI was started for the turn");
  await pause(6_000);
  const before = claudeClis();
  const row = db.prepare("SELECT * FROM hermes_runtime_sessions WHERE conversation_id=? ORDER BY id DESC LIMIT 1").get(stopChat.id);
  const pressed = Date.now();
  const report = await cancelRuntimeSessionWork(1, row);
  let gone = null;
  while (Date.now() - pressed < 30_000) {
    if (claudeCliCount() === 0) { gone = (Date.now() - pressed) / 1000; break; }
    await pause(500);
  }
  const run = runFor(stopChat);
  step(`Stop acknowledged=${report.runtimeStopAcknowledged}; run status ${run.status}; Claude CLI gone ${gone === null ? "NOT within 30s" : `after ${gone.toFixed(1)}s`}. Running at Stop: ${before.join(", ")}; still running: ${claudeClis().join(", ") || "none"}.`);
  assert.equal(run.status, "cancelled");
  assert.ok(gone !== null && gone <= 20, "the Claude CLI kept running after Stop");
  step(`PASS: ${only.includes("essay") ? "the essay reached the chat whole, and " : ""}Stop stopped Claude.`);
} catch (error) {
  if (!error?.done) {
    failed = true;
    console.error(`FAIL: ${error?.stack || error}`);
    console.error(logs.join("").split(token).join("[redacted]").split(toolSecret).join("[redacted]").slice(-6000));
  }
} finally {
  // Hermes's own account of each model call: size, cache share and latency.
  try {
    const log = fs.readFileSync(path.join(scratch, "hermes-home", "logs", "agent.log"), "utf8");
    for (const line of log.split(/\r?\n/)) {
      const call = /(API call #\d+: |OpenAI client (aborted|closed) |Streaming response handle closed|Turn ended: ).*/.exec(line);
      if (call) console.log(`  Hermes: ${call[0].trim()}`);
    }
  } catch {}
  for (const child of [...children]) kill(child);
  internal.closeAllConnections?.();
  internal.close();
  try { db?.close(); } catch {}
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
}
