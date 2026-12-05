// Instant steering against a real Hermes runtime, without touching the app
// that is running: a throwaway Hermes server (its own HERMES_HOME, its own
// port) answers from a scripted fake model, and Breadboard's real runtime
// adapter steers it over the real WebSocket.
//
//   node scripts/instant-steering-runtime-smoke.mjs
//
// It presses "steer" in the moments Hermes cannot take one this instant -- the
// first message has not reached Hermes yet (double texting), the agent is
// still being built -- and in the moments it can, and checks that every steer
// reaches the model, and that a steer for a finished run is handed back for
// the follow-up queue instead of being sent.
//
// No model account is used and nothing is written outside the temp folders.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const dashboardRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hermesSource = path.resolve(dashboardRoot, "..", "hermes-agent");
const python = [
  path.join(hermesSource, ".venv", "Scripts", "python.exe"),
  path.join(hermesSource, ".venv", "bin", "python"),
].find((candidate) => fs.existsSync(candidate));
if (!python) throw new Error("hermes-agent/.venv is missing; this smoke test needs the Hermes runtime.");

// Never talk to the supervisor, ChatMock, or database of a running Breadboard.
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-steer-smoke-data-"));
process.env.BREADBOARD_DATA_DIR = dataRoot;
for (const name of Object.keys(process.env)) {
  if (/^(BREADBOARD_SUPERVISOR|BREADBOARD_RUNTIME|CHATMOCK|HERMES_)/.test(name)) delete process.env[name];
}

registerHooks({ resolve(specifier, context, next) {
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

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── Fake model: a slow streamed answer, and a record of what it was sent ──
const ANSWER_MS = 2_600;
const modelRequests = [];
const model = http.createServer((request, response) => {
  if (request.method !== "POST") {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }));
    return;
  }
  let raw = "";
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", async () => {
    const payload = JSON.parse(raw || "{}");
    const entry = { at: Date.now(), messages: payload.messages ?? [], finished: false, cancelled: false };
    modelRequests.push(entry);
    if (!payload.stream) {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ id: "cmpl", object: "chat.completion", model: "fake-model",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Summary." } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }));
      entry.finished = true;
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "close" });
    response.on("close", () => { if (!entry.finished) entry.cancelled = true; });
    const frame = (delta, finish = null, usage) => response.write(`data: ${JSON.stringify({
      id: "cmpl", object: "chat.completion.chunk", model: "fake-model",
      choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}),
    })}\n\n`);
    frame({ role: "assistant", content: "" });
    const pieces = Math.round(ANSWER_MS / 65);
    for (let index = 0; index < pieces && !entry.cancelled; index += 1) {
      frame({ content: `word${index} ` });
      await sleep(65);
    }
    if (entry.cancelled) return;
    frame({}, "stop", { prompt_tokens: 20, completion_tokens: pieces, total_tokens: 20 + pieces });
    response.write("data: [DONE]\n\n");
    entry.finished = true;
    response.end();
  });
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
const modelUrl = `http://127.0.0.1:${model.address().port}/v1`;

// ── Throwaway Hermes ──────────────────────────────────────────────────────
const hermesHome = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-steer-smoke-hermes-"));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-steer-smoke-work-"));
fs.writeFileSync(path.join(hermesHome, "config.yaml"), [
  "model:", "  default: fake-model", "  provider: custom", `  base_url: "${modelUrl}"`, "  api_key: smoke",
  "  context_length: 200000",
  "auxiliary:", "  title_generation:", "    enabled: false",
  "memory:", "  memory_enabled: false", "  user_profile_enabled: false",
  "compression:", "  enabled: false", "",
].join("\n"));
const port = await freePort();
const unusedPort = await freePort();
const baseUrl = `http://127.0.0.1:${port}`;
const token = crypto.randomBytes(32).toString("base64url");
const hermesLog = [];
const hermes = spawn(python, [path.join(hermesSource, "breadboard_runtime.py"), "serve", "--isolated", "--host", "127.0.0.1", "--port", String(port), "--no-open"], {
  cwd: hermesSource, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...process.env,
    HERMES_HOME: hermesHome, HERMES_DESKTOP: "1", HERMES_SERVE_HEADLESS: "1",
    HERMES_DASHBOARD_SESSION_TOKEN: token,
    // Deliberately nobody: this runtime must not reach a running Breadboard.
    BREADBOARD_INTERNAL_URL: `http://127.0.0.1:${unusedPort}`,
    BREADBOARD_HERMES_TOOL_SECRET: crypto.randomBytes(16).toString("hex"),
    TERMINAL_CWD: workspace,
  },
});
for (const stream of [hermes.stdout, hermes.stderr]) stream.on("data", (chunk) => { if (hermesLog.length < 400) hermesLog.push(String(chunk)); });
function stopHermes() {
  if (hermes.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill.exe", ["/pid", String(hermes.pid), "/T", "/F"], { windowsHide: true });
  else hermes.kill("SIGKILL");
}
process.on("exit", stopHermes);

const results = [];
let failed = false;
try {
  const deadline = Date.now() + 180_000;
  for (;;) {
    if (hermes.exitCode !== null) throw new Error(`Hermes exited before it was ready (code ${hermes.exitCode})`);
    try {
      const status = await fetch(`${baseUrl}/api/status`, { signal: AbortSignal.timeout(2_000) });
      if (status.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error("Hermes did not become ready in time");
    await sleep(300);
  }

  const { HermesRuntimeAdapter } = await import("../src/lib/agent-runtime/adapters/hermes.ts");
  const adapter = new HermesRuntimeAdapter({ baseUrl, sessionToken: token, requestTimeoutMs: 60_000 });
  async function newSession(title) {
    const created = await adapter.client.request("session.create", {
      title, cwd: workspace, messages: [], model: "fake-model", provider: "custom", close_on_disconnect: false,
    });
    assert.ok(created?.session_id && created?.stored_session_id, "Hermes created a session");
    return {
      externalSessionId: created.stored_session_id, liveSessionId: created.session_id,
      directory: workspace, workspaceKey: "instant-steering-smoke",
    };
  }
  const sharedReference = await newSession("Instant steering smoke");
  const reference = sharedReference;

  let turnCounter = 0;
  /** One turn: submit at `submitAfterMs`, steer at `steerAfterMs`, both from t=0. */
  async function trial(name, { steerAfterMs, submitAfterMs = 0 }, reference = sharedReference) {
    turnCounter += 1;
    const turnId = `smoke-turn-${turnCounter}`;
    const marker = `STEER-${turnCounter}`;
    const firstRequest = modelRequests.length;
    let runActive = true; // Breadboard's run row: active from Send until the turn has ended.
    let firstAnswer;
    const originalRequest = adapter.client.request.bind(adapter.client);
    let asks = 0;
    adapter.client.request = async (method, params) => {
      const result = await originalRequest(method, params);
      if (method === "session.redirect") { asks += 1; firstAnswer ??= result?.status; }
      return result;
    };
    const started = Date.now();
    let submittedAt = null;
    // Breadboard ends the run row when Hermes reports the turn finished; the
    // held steer watches that, so watch it here the same way, alongside it.
    const turnEnded = (async () => {
      while (submittedAt === null) await sleep(25);
      const turnDeadline = Date.now() + 90_000;
      for (;;) {
        const state = await originalRequest("session.turn_result", {
          session_id: reference.liveSessionId, turn_id: turnId, expected_user_text: `TURN-${turnCounter}: write the answer`,
        }).catch(() => null);
        if (state && state.state !== "running") break;
        if (Date.now() > turnDeadline) throw new Error(`${name}: the turn never finished`);
        await sleep(100);
      }
      runActive = false;
    })();
    const steer = (async () => {
      await sleep(steerAfterMs);
      const sentAt = Date.now();
      const accepted = await adapter.steerRun({
        ...reference, text: `${marker}: change of plan`, messageId: turnId,
        clientRequestId: crypto.randomUUID(), isCurrent: () => runActive,
      });
      return { accepted, heldMs: Date.now() - sentAt };
    })();
    await sleep(submitAfterMs);
    const submitted = await originalRequest("prompt.submit", {
      session_id: reference.liveSessionId, text: `TURN-${turnCounter}: write the answer`, client_turn_id: turnId,
    });
    submittedAt = Date.now();
    const [outcome] = await Promise.all([steer, turnEnded]);
    adapter.client.request = originalRequest;
    const turnRequests = modelRequests.slice(firstRequest);
    const result = {
      name, submitted: submitted?.status ?? "started", firstAnswer, asks, accepted: outcome.accepted, heldMs: outcome.heldMs,
      modelSawSteer: turnRequests.some((request) => JSON.stringify(request.messages).includes(marker)),
      answerRestarted: turnRequests.some((request) => request.cancelled),
      seconds: Math.round((Date.now() - started) / 100) / 10,
    };
    results.push(result);
    console.log(JSON.stringify(result));
    return { result, turnId };
  }

  // The smallest example and the hardest one: a brand-new chat, no agent
  // built yet, and the second message is steered before the first has even
  // reached Hermes.
  await trial("double text on a brand-new chat (no agent yet), steer 800 ms before the first message reaches Hermes",
    { steerAfterMs: 0, submitAfterMs: 800 }, await newSession("Brand-new chat"));
  await trial("double text on a brand-new chat, steer the instant the first message is submitted",
    { steerAfterMs: 0 }, await newSession("Brand-new chat 2"));

  // Warm-up: the first turn also builds the agent.
  await trial("warm-up, steered mid-answer", { steerAfterMs: 1_500 });

  for (const lead of [150, 600, 1_500, 3_000]) {
    await trial(`double text: steer ${lead} ms before the first message reaches Hermes`, { steerAfterMs: 0, submitAfterMs: lead });
  }
  for (const offset of [0, 60, 150, 400, 900, 1_600, 2_300]) {
    await trial(`steer ${offset} ms into the turn`, { steerAfterMs: offset });
  }
  const last = results.length;

  // A steer for a run that is already over is handed back without being sent.
  let asks = 0;
  const originalRequest = adapter.client.request.bind(adapter.client);
  adapter.client.request = async (method, params) => { if (method === "session.redirect") asks += 1; return originalRequest(method, params); };
  const before = modelRequests.length;
  const late = await adapter.steerRun({ ...reference, text: "STEER-late: too late", messageId: "smoke-turn-finished",
    clientRequestId: crypto.randomUUID(), isCurrent: () => false });
  adapter.client.request = originalRequest;
  await sleep(500);
  assert.equal(late, false, "a steer for a finished run is handed back for the follow-up queue");
  assert.equal(asks, 0, "and is never offered to Hermes");
  assert.equal(modelRequests.length, before, "so no model request is made for it");

  // A steer held for a turn that ends first stops asking as soon as it ends.
  let alive = true;
  setTimeout(() => { alive = false; }, 900);
  const abandoned = await adapter.steerRun({ ...reference, text: "STEER-abandoned", messageId: "smoke-turn-that-never-starts",
    clientRequestId: crypto.randomUUID(), isCurrent: () => alive });
  assert.equal(abandoned, false);
  assert.ok(!modelRequests.some((request) => JSON.stringify(request.messages).includes("STEER-abandoned")));

  // ── The same thing through the real steer route ─────────────────────────
  // POST /api/hermes/sessions/:id/steer with its real run store, its real
  // de-duplication and its real hold, on a real database in a temp folder;
  // only sign-in and the session lookup are stood in for.
  const { default: esbuild } = await import("esbuild");
  const { default: db } = await import("../src/lib/db.ts");
  const runs = await import("../src/lib/hermes/run-store.ts");
  const conversations = await import("../src/lib/conversations/store.ts");
  const documents = await import("../src/lib/document-attachments-server.ts");
  const { prepareDocumentContext } = await import("../src/lib/document-skills/turn.ts");
  const routeCore = await import("../src/lib/hermes/route-core.ts");
  const { hermesMessageId } = await import("../src/lib/hermes/message-id.ts");
  const routeState = globalThis.__steerSmoke = { adapter, runs, conversations, documents, prepareDocumentContext, routeCore, session: null };
  const routeBundle = await esbuild.build({
    entryPoints: [path.join(dashboardRoot, "src/app/api/hermes/sessions/[sessionId]/steer/route.ts")],
    bundle: true, platform: "node", format: "cjs", write: false,
    plugins: [{ name: "smoke-boundaries", setup(build) {
      const stubs = {
        "next/server": "export const NextResponse = Response;",
        "@/lib/server-auth": "export const requireUserId = async () => 1;",
        "@/lib/hermes/session-service.ts": "export const authorizeRuntimeReference = () => globalThis.__steerSmoke.session;",
        "@/lib/agent-runtime/runtime.ts": "export const getAgentRuntimeByKind = () => globalThis.__steerSmoke.adapter;",
        "@/lib/hermes/runtime-store.ts": "export const recordAuditEvent = () => {};",
        "@/lib/document-attachments-server.ts": "export const { hydrateDocumentAttachments, stageEditableDocumentAttachments } = globalThis.__steerSmoke.documents;",
        "@/lib/document-skills/turn.ts": "export const { prepareDocumentContext } = globalThis.__steerSmoke;",
        "@/lib/hermes/run-store.ts": `export const {
          acceptSteerRequest, failSteerRequest, getActiveRuntimeRun, getRuntimeRun, getSteerRequest,
          parseRuntimeRunDispatch, reopenSteerRequest, reserveSteerRequest
        } = globalThis.__steerSmoke.runs;`,
        "@/lib/conversations/store.ts": "export const { appendConversationSteerMessage, ConversationStoreError } = globalThis.__steerSmoke.conversations;",
        "@/lib/hermes/route-helpers.ts": `
          export const { ApiError, readJsonBody, requireString } = globalThis.__steerSmoke.routeCore;
          export const requireEnabled = () => {};
          export const apiErrorResponse = e => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 });
        `,
      };
      build.onResolve({ filter: /.*/ }, ({ path: specifier }) =>
        Object.hasOwn(stubs, specifier) ? { path: specifier, namespace: "stub" } : undefined);
      build.onLoad({ filter: /.*/, namespace: "stub" }, ({ path: specifier }) => ({ contents: stubs[specifier], loader: "js" }));
    } }],
  });
  const routeModule = { exports: {} };
  new Function("require", "module", "exports", routeBundle.outputFiles[0].text)(createRequire(import.meta.url), routeModule, routeModule.exports);
  const { POST } = routeModule.exports;

  db.prepare("INSERT INTO users(id, username, email, password_hash) VALUES (1, 'steer', 'steer@example.test', 'x')").run();
  const routeReference = await newSession("Route double text");
  async function routeTrial(name, { submitAfterMs, endRunAfterMs = null }) {
    turnCounter += 1;
    const clientMessageId = `route-turn-${turnCounter}`;
    const turnId = hermesMessageId(clientMessageId);
    const marker = `STEER-R${turnCounter}`;
    const firstRequest = modelRequests.length;
    const chat = conversations.createConversation({ userId: 1, title: name });
    conversations.reserveConversationTurn({ conversation: chat, clientMessageId, surface: "dashboard_terminal", content: "First message" });
    const row = db.prepare("INSERT INTO hermes_runtime_sessions (surface, agent_name, workspace_key, conversation_id) VALUES (?, ?, ?, ?)")
      .run("dashboard_terminal", "breadboard-terminal", `route-${turnCounter}`, chat.id);
    routeState.session = {
      row: { id: Number(row.lastInsertRowid), conversation_id: chat.id, chat_session_id: null, surface: "dashboard_terminal" },
      runtimeKind: "hermes", ...routeReference, activeDirectory: workspace,
    };
    // Send: the run row exists at once; Hermes gets the prompt a moment later.
    const run = runs.beginRuntimeRun({ runtimeSessionId: routeState.session.row.id, instruction: "First message", dispatch: { clientMessageId } });
    const post = (clientRequestId, text) => POST(new Request("http://smoke/steer", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: run.id, clientRequestId, text, attachments: [], assistantContentOffset: 0 }),
    }), { params: Promise.resolve({ sessionId: routeReference.externalSessionId }) });
    const startedAt = Date.now();
    // The double text: the steer request arrives before the first message has reached Hermes.
    const steerResponse = post(`${marker}-request`, `${marker}: change of plan`);
    if (endRunAfterMs !== null) setTimeout(() => runs.finishRuntimeRun(run.id, "completed"), endRunAfterMs);
    let submitted = false;
    if (submitAfterMs !== null) {
      await sleep(submitAfterMs);
      await adapter.client.request("prompt.submit", { session_id: routeReference.liveSessionId, text: `TURN-R${turnCounter}: write the answer`, client_turn_id: turnId });
      submitted = true;
    }
    const response = await steerResponse;
    const body = await response.json();
    const heldMs = Date.now() - startedAt;
    if (submitted) {
      for (;;) {
        const turn = await adapter.client.request("session.turn_result", { session_id: routeReference.liveSessionId, turn_id: turnId, expected_user_text: `TURN-R${turnCounter}: write the answer` }).catch(() => null);
        if (turn && turn.state !== "running") break;
        await sleep(100);
      }
    }
    if (endRunAfterMs === null) runs.finishRuntimeRun(run.id, "completed");
    const saved = db.prepare("SELECT COUNT(*) AS count FROM conversation_messages WHERE conversation_id = ? AND client_message_id = ?")
      .get(chat.id, `steer:${marker}-request`).count;
    const result = {
      name, status: response.status, accepted: body.accepted === true, code: body.code ?? null, heldMs,
      modelSawSteer: modelRequests.slice(firstRequest).some((request) => JSON.stringify(request.messages).includes(marker)),
      savedToTranscript: saved,
    };
    console.log(JSON.stringify(result));
    // After the run is over, the route answers "not active" without touching Hermes.
    const after = await post(`${marker}-late`, "too late");
    assert.equal(after.status, 409, `${name}: a steer for a finished run is refused by the route`);
    assert.equal((await after.json()).code, "run_not_active");
    return result;
  }
  const routed = [
    await routeTrial("route: double text, steer 900 ms before the first message reaches Hermes", { submitAfterMs: 900 }),
    await routeTrial("route: double text, steer 2500 ms before the first message reaches Hermes", { submitAfterMs: 2_500 }),
  ];
  for (const result of routed) {
    assert.equal(result.status, 200, `${result.name}: the route accepted it`);
    assert.equal(result.accepted, true);
    assert.equal(result.modelSawSteer, true, `${result.name}: the model received it`);
    assert.equal(result.savedToTranscript, 1, `${result.name}: saved to the conversation exactly once`);
    assert.ok(result.heldMs >= 800, `${result.name}: the route held the request until Hermes could take it`);
  }
  const givenBack = await routeTrial("route: the run ends while the steer is still held", { submitAfterMs: null, endRunAfterMs: 1_200 });
  assert.equal(givenBack.status, 409);
  assert.equal(givenBack.code, "steer_unavailable", "handed back for the follow-up queue, not an error page");
  assert.equal(givenBack.modelSawSteer, false);
  assert.equal(givenBack.savedToTranscript, 0);
  db.close();

  const steered = results.slice(0, last);
  const refusedFirst = steered.filter((result) => result.firstAnswer === "rejected");
  console.log("\n== summary ==");
  console.log(`steers sent into a working turn:      ${steered.length}`);
  console.log(`refused by Hermes on the first ask:   ${refusedFirst.length}  (each was the old "cannot steer" case)`);
  console.log(`applied anyway (held until taken):    ${refusedFirst.filter((result) => result.accepted).length}`);
  console.log(`longest hold:                         ${Math.max(0, ...steered.map((result) => result.heldMs))} ms`);
  console.log(`steers the model received:            ${steered.filter((result) => result.modelSawSteer).length} of ${steered.length}`);
  for (const result of steered) {
    assert.equal(result.accepted, true, `${result.name}: applied`);
    assert.equal(result.modelSawSteer, true, `${result.name}: the model received it`);
  }
  assert.ok(refusedFirst.length >= 4, "the double-text cases really were moments Hermes refuses a steer");
  console.log("RESULT: PASS");
} catch (error) {
  failed = true;
  console.error("RESULT: FAIL");
  console.error(error);
  console.error(hermesLog.join("").slice(-3_000));
} finally {
  stopHermes();
  model.close();
  for (const folder of [hermesHome, workspace, dataRoot]) {
    // Best effort: a database handle can outlive the run for a moment on Windows.
    try { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left for the OS temp sweep */ }
  }
}
process.exit(failed ? 1 : 0);
