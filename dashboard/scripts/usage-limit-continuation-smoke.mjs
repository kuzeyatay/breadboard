// Live check of usage-limit continuation on the real stack: real SQLite, turn
// service, Hermes server/AIAgent, event pump and recovery scheduler, in an
// isolated data folder. Only the model provider is a fixture, and it behaves
// like a provider whose allowance is spent: every request is refused with
// HTTP 429 until its reset time, and answered normally after it.
//
//   Part 1  Breadboard stays open over the reset: the turn fails with the
//           notice, nothing is sent while the limit holds, and the task
//           continues by itself once the reset passes.
//   Part 2  Breadboard is closed over the reset: a turn is limited, every
//           Breadboard process is killed, a launch before the reset keeps
//           waiting, and a launch after it continues the task at once.
//
// Run from dashboard: node --experimental-strip-types scripts/usage-limit-continuation-smoke.mjs
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scratch = fs.mkdtempSync(path.join(root, ".tmp-usage-limit-smoke-"));
const token = crypto.randomUUID();
const toolSecret = crypto.randomUUID();
const model = "gpt-6.1-sol";
const OPEN_WINDOW_MS = Number(process.env.BREADBOARD_LIMIT_WINDOW_MS || 120_000);
const CLOSED_WINDOW_MS = Number(process.env.BREADBOARD_LIMIT_CLOSED_WINDOW_MS || 120_000);
const logs = [];
const children = new Set();
let db;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const clock = at => new Date(at).toLocaleTimeString();
const step = text => console.log(`[${clock(Date.now())}] ${text}`);

// The provider. `limitedUntil` is its reset time; `calls` is everything it was asked.
let limitedUntil = 0;
const calls = [];
const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  if (req.url?.includes("/settings/")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ chatModel: model, servingModel: model }));
    return;
  }
  if (req.url?.endsWith("/models")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model", owned_by: "smoke-fixture" }] }));
    return;
  }
  if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404); res.end("{}"); return; }
  const request = JSON.parse(body);
  const lastUser = JSON.stringify((request.messages ?? []).findLast(m => m.role === "user")?.content ?? "");
  const marker = /TASK_[A-Z]+/.exec(lastUser)?.[0] ?? /TASK_[A-Z]+/.exec(JSON.stringify(request.messages ?? []))?.[0] ?? "untagged";
  const now = Date.now();
  if (now < limitedUntil) {
    const seconds = Math.ceil((limitedUntil - now) / 1_000);
    calls.push({ at: now, marker, outcome: "refused" });
    // No Retry-After header, like Breadboard's own gateways: with one, the
    // agent runtime sleeps inside the turn (up to ten minutes per attempt)
    // instead of failing it, and a real allowance window is hours long.
    res.writeHead(429, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { type: "usage_limit_reached", code: "usage_limit_reached",
      message: `The usage limit has been reached; it resets in ${seconds}s`, resets_in_seconds: seconds } }));
    return;
  }
  calls.push({ at: now, marker, outcome: "answered" });
  const content = `Finished ${marker} after the limit reset.`;
  if (request.stream) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ id: "smoke", object: "chat.completion.chunk", model: request.model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: "smoke", object: "chat.completion.chunk", model: request.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  } else {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "smoke", object: "chat.completion", model: request.model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }));
  }
});

function kill(child) {
  if (child?.pid && child.exitCode === null) spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  children.delete(child);
}

async function startHermes(home, port, modelBase) {
  const python = process.env.BREADBOARD_TEST_PYTHON || path.join(root, "desktop/build-resources/runtimes/python/python.exe");
  const child = spawn(python, [path.join(root, "hermes-agent/breadboard_runtime.py"), "serve", "--isolated", "--host", "127.0.0.1", "--port", String(port), "--no-open"], {
    cwd: path.join(root, "hermes-agent"), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HERMES_HOME: home, HERMES_DESKTOP: "1", HERMES_SERVE_HEADLESS: "1", OPENAI_BASE_URL: modelBase, OPENAI_API_KEY: "local-smoke-fixture" },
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

/** A separate Breadboard dashboard process running `script`; resolves with its RESULT line. */
function dashboardProcess(script, timeoutMs) {
  const child = spawn(process.execPath, [...process.execArgv, "--input-type=module", "-e", `
    await import('./scripts/learn-worker-import-hook.mjs');
    const { default: db } = await import('./src/lib/db.ts');
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const done = value => { console.log('RESULT ' + JSON.stringify(value)); process.exit(0); };
    ${script}
  `], { cwd: path.join(root, "dashboard"), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: process.env });
  children.add(child);
  let out = "";
  child.stdout.on("data", chunk => { out += String(chunk); });
  child.stderr.on("data", chunk => { logs.push(String(chunk)); });
  return Promise.race([
    new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => {
        children.delete(child);
        const line = out.split(/\r?\n/).find(text => text.startsWith("RESULT "));
        if (line) resolve(JSON.parse(line.slice(7)));
        else reject(new Error(`Dashboard process ended without a result: ${out.slice(-600)}`));
      });
    }),
    pause(timeoutMs).then(() => { kill(child); throw new Error("Dashboard process timed out"); }),
  ]);
}

const NOTICE = /^Your ChatGPT usage limit was reached\. Please select a different provider to continue, or wait until (.+) for Breadboard to continue automatically\.$/;

try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const modelBase = `${base}/v1`;
  const portServer = http.createServer();
  await new Promise(resolve => portServer.listen(0, "127.0.0.1", resolve));
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  Object.assign(process.env, {
    BREADBOARD_DATA_DIR: path.join(scratch, "data"), BREADBOARD_REPO_ROOT: root,
    HERMES_ROOT: path.join(scratch, "workspaces"), HERMES_BASE_URL: `http://127.0.0.1:${port}`,
    HERMES_DASHBOARD_SESSION_TOKEN: token, BREADBOARD_INTERNAL_URL: base,
    BREADBOARD_HERMES_TOOL_SECRET: toolSecret, CHATMOCK_BASE_URL: modelBase,
    NEXTAUTH_SECRET: crypto.randomUUID(), HERMES_FIRST_PARTY_SKILLS_ROOT: path.join(scratch, "skills"),
  });
  const home = path.join(scratch, "hermes-home");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(scratch, "skills"));
  fs.writeFileSync(path.join(home, "config.yaml"), [
    "model:", `  default: ${model}`, "  provider: custom", `  base_url: ${modelBase}`, "  context_length: 256000",
    "plugins:", "  enabled: [breadboard]",
    "toolsets: [breadboard]", "auxiliary:", "  title_generation:", "    enabled: false",
    "memory:", "  memory_enabled: false", "  user_profile_enabled: false",
    "tools:", "  tool_search:", "    enabled: on", "",
  ].join("\n"));
  let hermes = await startHermes(home, port, modelBase);
  step("Hermes ready; importing the actual Breadboard turn pipeline.");
  await import("./learn-worker-import-hook.mjs");
  ({ default: db } = await import("../src/lib/db.ts"));
  const { createConversation, listConversationMessages } = await import("../src/lib/conversations/store.ts");
  const { startConversationTurn } = await import("../src/lib/conversations/turn-service.ts");
  const { waitForSessionEventPump } = await import("../src/lib/hermes/event-stream.ts");
  const { getRuntimeRun, parseRuntimeRunDispatch } = await import("../src/lib/hermes/run-store.ts");
  db.prepare("INSERT INTO users(username,email,password_hash) VALUES ('usage-limit-smoke','limit@example.invalid','unused')").run();
  const messages = conversation => listConversationMessages(conversation.id);
  const assistant = (conversation, clientMessageId) => messages(conversation).find(m => m.client_message_id === clientMessageId && m.role === "assistant");
  const latestRun = conversation => db.prepare(`SELECT r.id FROM hermes_runs r JOIN hermes_runtime_sessions s ON s.id=r.runtime_session_id
    WHERE s.conversation_id=? ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`).get(conversation.id).id;

  // ---------------------------------------------------------------- Part 1
  step(`PART 1: Breadboard stays open. The provider's allowance is spent for the next ${OPEN_WINDOW_MS / 1000}s.`);
  limitedUntil = Date.now() + OPEN_WINDOW_MS;
  const open = createConversation({ userId: 1, title: "Limit while open" });
  const openTurn = await startConversationTurn({ conversation: open, clientMessageId: "limit-open-turn", surface: "dashboard_terminal", model, personalize: false,
    text: "TASK_OPEN: write one line confirming the report is finished." });
  assert.equal(openTurn.accepted, true, JSON.stringify(openTurn));
  await Promise.race([waitForSessionEventPump(openTurn.session), pause(180_000).then(() => { throw new Error("Limited turn did not end"); })]);
  const failed = assistant(open, "limit-open-turn");
  assert.equal(failed?.status, "failed", JSON.stringify(failed));
  const openNotice = JSON.parse(failed.metadata ?? "{}").error;
  step(`The chat shows: "${openNotice}"`);
  assert.match(openNotice, NOTICE);
  const openRunId = latestRun(open);
  const openState = parseRuntimeRunDispatch(getRuntimeRun(openRunId)).taskRecovery;
  assert.equal(openState.pending, true, JSON.stringify(openState));
  assert.equal(openState.checkpoint.code, "usage_limit_wait");
  const openReset = openState.checkpoint.usageLimit.resetAt;
  const openResume = openState.checkpoint.notBefore;
  assert.ok(Math.abs(openReset - limitedUntil) < 3_000, `reset ${clock(openReset)} should be the provider's ${clock(limitedUntil)}`);
  step(`Provider reset ${clock(limitedUntil)}; Breadboard read ${clock(openReset)} and will continue at ${clock(openResume)}. Waiting with Breadboard open.`);
  const refusedDuringTurn = calls.length;
  const recoveryId = `recovery:${openRunId}`;
  const openDeadline = openResume + 90_000;
  let continued;
  while (Date.now() < openDeadline) {
    continued = assistant(open, recoveryId);
    if (continued && continued.status !== "pending") break;
    await pause(500);
  }
  assert.equal(continued?.status, "complete", `no automatic continuation: ${JSON.stringify(continued)}`);
  const duringWait = calls.slice(refusedDuringTurn);
  assert.deepEqual(duringWait.filter(call => call.at < limitedUntil), [], "nothing was sent to the provider while the limit held");
  const openAnswered = duringWait.find(call => call.outcome === "answered");
  assert.ok(openAnswered && openAnswered.at >= openReset, "the continuation reached the provider only after the reset");
  assert.match(continued.content, /Finished TASK_OPEN after the limit reset\./);
  step(`Continued by itself at ${clock(openAnswered.at)} (${((openAnswered.at - openReset) / 1000).toFixed(1)}s after the reset): "${continued.content.trim()}"`);

  // ---------------------------------------------------------------- Part 2
  step(`PART 2: Breadboard is closed over the reset. The provider's allowance is spent for the next ${CLOSED_WINDOW_MS / 1000}s.`);
  limitedUntil = Date.now() + CLOSED_WINDOW_MS;
  const closedLimit = limitedUntil;
  const firstSession = await dashboardProcess(`
    const { createConversation, listConversationMessages } = await import('./src/lib/conversations/store.ts');
    const { startConversationTurn } = await import('./src/lib/conversations/turn-service.ts');
    const { waitForSessionEventPump } = await import('./src/lib/hermes/event-stream.ts');
    const conversation = createConversation({ userId: 1, title: 'Limit while closed' });
    const turn = await startConversationTurn({ conversation, clientMessageId: 'limit-closed-turn', surface: 'dashboard_terminal', model: ${JSON.stringify(model)}, personalize: false,
      text: 'TASK_CLOSED: write one line confirming the invoice is filed.' });
    await waitForSessionEventPump(turn.session);
    const failed = listConversationMessages(conversation.id).find(m => m.client_message_id === 'limit-closed-turn' && m.role === 'assistant');
    done({ conversationId: conversation.id, status: failed.status, notice: JSON.parse(failed.metadata ?? '{}').error });
  `, 240_000);
  assert.equal(firstSession.status, "failed");
  assert.match(firstSession.notice, NOTICE);
  step(`The chat shows: "${firstSession.notice}"`);
  const closed = { id: firstSession.conversationId };
  const closedRunId = latestRun(closed);
  const closedState = parseRuntimeRunDispatch(getRuntimeRun(closedRunId)).taskRecovery;
  assert.equal(closedState.pending, true);
  const closedResume = closedState.checkpoint.notBefore;
  kill(hermes);
  step(`Breadboard is now closed: the dashboard process exited and the agent runtime was killed. It would continue at ${clock(closedResume)}.`);
  const callsWhenClosed = calls.length;

  // What a launch runs: the recovery sweep the desktop scheduler triggers at start and every minute.
  const launch = waitMs => dashboardProcess(`
    const { resumeAbandonedRuntimeRuns } = await import('./src/lib/hermes/run-recovery.ts');
    const { listConversationMessages } = await import('./src/lib/conversations/store.ts');
    const launchedAt = Date.now();
    const found = resumeAbandonedRuntimeRuns();
    const id = ${JSON.stringify(`recovery:${closedRunId}`)};
    let message;
    while (Date.now() - launchedAt < ${waitMs}) {
      message = listConversationMessages(${closed.id}).find(m => m.client_message_id === id && m.role === 'assistant');
      if (message && message.status !== 'pending') break;
      await pause(300);
    }
    if (message?.status === 'complete') await pause(1500);
    done({ launchedAt, found, status: message?.status ?? null, content: message?.content ?? null, finishedAt: Date.now() });
  `, waitMs + 120_000);

  if (Date.now() < closedLimit - 20_000) {
    hermes = await startHermes(home, port, modelBase);
    const early = await launch(8_000);
    assert.equal(early.status, null, `a launch before the reset must keep waiting: ${JSON.stringify(early)}`);
    assert.equal(calls.length, callsWhenClosed, "a launch before the reset sends nothing to the provider");
    step(`Launched at ${clock(early.launchedAt)}, before the reset: it found the waiting chat (${early.found}) and kept waiting. Closed again.`);
    kill(hermes);
  } else {
    step("Skipping the before-reset launch: the limited turn used up most of the window.");
  }
  await pause(Math.max(0, closedResume - Date.now()) + 5_000);
  assert.equal(calls.length, callsWhenClosed, "nothing ran while Breadboard was closed");
  step(`The reset (${clock(closedLimit)}) passed while Breadboard was closed. Launching it again.`);
  hermes = await startHermes(home, port, modelBase);
  const late = await launch(120_000);
  assert.equal(late.status, "complete", `the launch after the reset did not continue: ${JSON.stringify(late)}`);
  assert.match(late.content, /Finished TASK_CLOSED after the limit reset\./);
  const closedAnswered = calls.slice(callsWhenClosed).find(call => call.outcome === "answered");
  assert.ok(closedAnswered && closedAnswered.at >= closedLimit);
  step(`Continued ${((closedAnswered.at - late.launchedAt) / 1000).toFixed(1)}s after launch: "${late.content.trim()}"`);

  const report = { passed: true, actualRuntime: "Hermes AIAgent", inference: "fixture provider refusing with HTTP 429 until its reset time",
    open: { notice: openNotice, providerReset: new Date(openReset).toISOString(), continuedAt: new Date(openAnswered.at).toISOString(),
      requestsWhileLimited: duringWait.filter(call => call.at < openReset).length, answer: continued.content.trim() },
    closed: { notice: firstSession.notice, providerReset: new Date(closedLimit).toISOString(), relaunchedAt: new Date(late.launchedAt).toISOString(),
      continuedAt: new Date(closedAnswered.at).toISOString(), answer: late.content.trim() },
    providerCalls: calls.map(call => ({ ...call, at: new Date(call.at).toISOString() })) };
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(logs.join("").split(token).join("[redacted]").split(toolSecret).join("[redacted]").slice(-9000));
  console.error(error);
  console.error("Provider calls:", JSON.stringify(calls.map(call => ({ ...call, at: clock(call.at) }))));
  process.exitCode = 1;
} finally {
  for (const child of [...children]) kill(child);
  server.closeAllConnections();
  server.close();
  db?.close();
  // Keep isolated state for diagnosing failures; never touch the user's data.
  console.log(`Smoke workspace: ${scratch}`);
  process.exit(process.exitCode ?? 0);
}
