// Instant steering, end to end in the browser: the real chat panel, the real
// composer, the real follow-up queue and the real session hook, against a
// scripted backend. Each scenario presses Steer in a different moment of a
// turn and checks the same promise: the message appears in the transcript at
// once with "Thinking", it is never refused, and it reaches the
// model exactly once -- as a steer when the turn can take it, as the next turn
// when it cannot.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import esbuild from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");

/** Text that would mean a steer was refused or surfaced as a failure. */
const REFUSAL = /cannot be steered|cannot steer|can.t steer|cannot take a course correction|could not be applied|Could not steer|moved on before the correction|course correction could not|Response failed/i;

let assets;
async function buildAssets() {
  if (assets) return assets;
  const bundle = await esbuild.build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React, {useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import AgentRuntimePanel from './src/app/components/hermes/agent-runtime-panel';
      import {useAgentSession} from './src/app/components/hermes/use-agent-session';
      const params = new URLSearchParams(location.search);
      localStorage.setItem('breadboard:agent-mode', String(params.get('mode') !== 'direct'));
      const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return {promise, resolve}; };
      const stream = () => { let controller; const body = new ReadableStream({start(c){controller=c;}});
        return {body, emit: value => { try { controller.enqueue(new TextEncoder().encode(value)); } catch {} },
          close: () => { try { controller.close(); } catch {} }};
      };
      const backend = window.backend = {
        requests: [], creations: [], dispatches: [], steers: [], streams: [], directs: [],
        holdCreation: params.has('cold'), holdDispatch: params.has('dispatch') || params.has('cold'),
        // What the steer endpoint answers: 'hold' keeps the request open (the
        // server waiting for the turn's next opening) until it is resolved.
        steerMode: params.get('steer') ?? 'accept',
        runs: 0,
        frame: value => 'data: ' + JSON.stringify(value) + '\\n\\n',
        emit(value) { backend.streams.at(-1)?.emit(backend.frame(value)); },
        finishTurn(text = 'Done.') {
          backend.emit({type:'delta', text});
          backend.emit({type:'done'});
        },
        acceptCreation() { backend.creations.shift()?.resolve(Response.json({session:{id:'conv_steer_test'}})); },
        acceptDispatch() {
          const request = backend.dispatches.shift();
          if (!request) return false;
          backend.runs += 1;
          request.resolve(Response.json({runId:'run-' + backend.runs}));
          return true;
        },
        answerSteer(index, kind) {
          const request = backend.steers[index];
          if (kind === 'accept') request.resolve(Response.json({accepted:true, runId:request.body.runId, mode:'steer',
            clientRequestId:request.body.clientRequestId, courseCorrectionOffset:0}));
          else if (kind === 'unavailable') request.resolve(Response.json({code:'steer_unavailable', error:'held'}, {status:409}));
          else if (kind === 'ended') request.resolve(Response.json({code:'run_not_active', error:'ended'}, {status:409}));
          else if (kind === 'crash') request.resolve(Response.json({error:'Internal error'}, {status:500}));
        },
      };
      window.fetch = async (url, init = {}) => {
        url = String(url);
        const method = init.method ?? 'GET';
        backend.requests.push({url, method});
        if (url === '/api/hermes/sessions' && method === 'POST') {
          if (backend.holdCreation) { const request = deferred(); backend.creations.push(request); return request.promise; }
          return Response.json({session:{id:'conv_steer_test'}});
        }
        if (url.includes('/events?')) {
          const entry = stream(); backend.streams.push(entry);
          entry.emit(': connected\\n\\n');
          return new Response(entry.body);
        }
        if (url.endsWith('/steer')) {
          const request = deferred(); request.body = JSON.parse(init.body); request.url = url;
          backend.steers.push(request);
          const index = backend.steers.length - 1;
          const mode = Array.isArray(backend.steerMode) ? (backend.steerMode.shift() ?? 'accept') : backend.steerMode;
          if (mode === 'network') { backend.steers[index].failed = true; throw new TypeError('Failed to fetch'); }
          if (mode !== 'hold') queueMicrotask(() => backend.answerSteer(index, mode));
          return request.promise;
        }
        if (url.endsWith('/direct')) {
          const entry = stream(); entry.request = JSON.parse(init.body); backend.directs.push(entry);
          return new Response(entry.body);
        }
        if (url.endsWith('/messages') && method === 'POST') {
          const request = deferred(); request.body = JSON.parse(init.body);
          backend.dispatches.push(request);
          if (!backend.holdDispatch) queueMicrotask(() => backend.acceptDispatch());
          return request.promise;
        }
        if (url.endsWith('/abort')) return Response.json({aborted:true});
        if (url.includes('/api/assistant-preferences')) {
          return Response.json({switches: params.has('steerOnSend') ? {steerOnSend:true} : {}});
        }
        return Response.json({settings:{}, sessions:[], models:[], messages:[], artifacts:[], success:true});
      };
      function App() {
        const session = useAgentSession('dashboard_terminal', {restoreLastConversation:false,
          botChatIds: params.has('primary') ? new Set(['conv_steer_test']) : undefined});
        const [input, setInput] = useState('');
        const [uploads, setUploads] = useState([]);
        window.attach = setUploads;
        window.session = session;
        return <AgentRuntimePanel messages={session.messages} sessionId={session.sessionId} createdSessionId={session.createdSessionId}
          surface="dashboard_terminal" activities={session.activities} connection={session.connection} runState={session.runState}
          loadingTranscript={session.loadingSession}
          input={input} onInputChange={setInput}
          pendingClarification={params.has("question") && session.activeRunId ? { requestId: "q", question: "Which section?" } : null}
          attachments={uploads} onRemoveAttachment={index => setUploads(items => items.filter((_, n) => n !== index))}
          onSubmit={() => { const text = input; setInput(''); void session.send(text); }}
          onAbort={() => void session.abort()}
          onSteer={(text, attachments, textSelection, requestId) => session.steer(text, attachments, textSelection, requestId,
            params.has("prepare") ? () => new Promise(resolve => { backend.prepared = () => resolve([{type:"text", name:"Page 3.txt", text:"frozen"}]); }) : undefined)}
          steerableRun={Boolean(session.activeRunId)}
          onSendQueued={async (text, attachments, textSelection) => { await session.send(text, {queued:true, attachments:[...attachments], textSelection}); }}
          pendingPermission={session.pendingPermission} onPermissionDecision={() => {}}
          error={session.error} steerError={session.steerError}
          model="test" models={[]} onModelChange={() => {}} reasoningEffort="medium" onReasoningEffortChange={() => {}}/>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    ` },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", outfile: "app.js",
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    loader: { ".woff2": "empty", ".woff": "empty", ".ttf": "empty" },
    plugins: [{ name: "external-services", setup(builder) {
      builder.onResolve({ filter: /^(next\/dynamic|next\/navigation)$|\/(settings-dialog|voice-conversation-overlay|speech-dictation-button|slash-command-menu|command-hub)$|^\.\/(inline-[^/.]+|generative-ui-renderer)$/ }, args =>
        // The progress notes are the thing under test; every other inline card is a leaf.
        args.path === "./inline-progress-notes" ? undefined : ({ path: args.path, namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, ({ path: modulePath }) => ({ loader: "tsx", resolveDir: root, contents:
        modulePath === "next/navigation"
          ? "export const useRouter=()=>({push(){},replace(){},refresh(){}});export const usePathname=()=>'/';export const useSearchParams=()=>new URLSearchParams();"
          : modulePath === "next/dynamic" ? "export default function dynamic(){return ()=>null;}"
          : modulePath.endsWith("command-hub") ? "export const CommandHub=()=>null;"
          : modulePath.endsWith("inline-artifact-cards")
            ? "export const primeInlineArtifacts=async()=>[];export const useInlineArtifactPrefetch=()=>true;export const useInlineArtifactScope=()=>null;export const useInlineArtifactViewer=()=>null;export const useRegisterInlineArtifact=()=>{};export const InlineArtifactCardsProvider=({children})=>children;export default function Cards(){return null;}"
          : modulePath.endsWith("inline-proposal-cards")
            ? "export const InlineProposalCardsProvider=({children})=>children;export default function Cards(){return null;}"
            : "export default function Leaf(){return null;}",
      }));
    } }],
  });
  const stylesheet = path.join(root, "src/app/globals.css");
  const cssInput = fs.readFileSync(stylesheet, "utf8").replace('@source "../**/*.{js,mjs,cjs,ts,tsx,jsx,mdx}";', '@source "./components/assistant-composer.tsx"; @source "./components/hermes/queued-follow-ups.tsx"; @source "./components/hermes/agent-runtime-panel.tsx"; @source "./components/hermes/inline-progress-notes.tsx"; @source "./components/steered-assistant-response.tsx"; @source "./components/chat-message-attachments.tsx"; @source "./components/document-attachment-card.tsx";');
  const css = (await postcss([tailwind({ base: root })]).process(cssInput, { from: stylesheet })).css;
  assets = { script: bundle.outputFiles.find(file => file.path.endsWith(".js")).text, css };
  return assets;
}

let shots = 0;
let shared;
async function environment() {
  if (shared) return shared;
  const { script, css } = await buildAssets();
  const server = http.createServer((request, response) => {
    const isScript = request.url === "/app.js";
    response.setHeader("Content-Type", isScript ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
    response.end(isScript ? script : `<!doctype html><html data-theme="light"><head><style>${css}body{margin:0;background:var(--paper-bg)}#root{height:100vh;padding:24px}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", chromium.executablePath()].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, executablePath });
  shared = { server, browser };
  return shared;
}
test.after(async () => {
  await shared?.browser.close();
  await new Promise(resolve => (shared ? shared.server.close(resolve) : resolve()));
});

/** Open a fresh chat for one scenario and hand back helpers bound to it. */
async function openChat(query = "") {
  const { server, browser } = await environment();
  const page = await browser.newPage({ viewport: { width: 1144, height: 760 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/${query}`);
  const composer = page.locator(".neu-composer");
  await composer.locator("textarea").waitFor();
  await page.waitForFunction(() => window.session && !window.session.loadingSession);
  const chat = {
    page, errors, composer,
    async type(text) {
      await composer.locator("textarea").fill(text);
      await composer.locator("textarea").press("Enter");
    },
    /** The second message of a double text: typed while the first is working. */
    async queue(text) {
      await chat.type(text);
      await composer.locator("[data-queued-message]").filter({ hasText: text }).waitFor();
    },
    steerButton: text => composer.getByRole("button", { name: `Steer the active response with: ${text}`, exact: true }),
    async steer(text) { await chat.steerButton(text).click(); },
    queuedRows: () => composer.locator("[data-queued-message]").count(),
    /** The steer drawn in the transcript, outside the composer's queue. */
    bubble: text => page.locator(".neu-chat-message-user").filter({ hasText: text }),
    waiting: () => page.locator("[data-progress-waiting]"),
    backend: fn => page.evaluate(fn),
    state: () => page.evaluate(() => ({
      runState: window.session.runState,
      activeRunId: window.session.activeRunId,
      users: window.session.messages.filter(m => m.role === "user").map(m => ({
        content: m.content, steer: m.courseCorrection === true, pending: m.courseCorrectionPending === true,
      })),
      steers: window.backend.steers.map(s => ({ text: s.body.text, runId: s.body.runId, id: s.body.clientRequestId, failed: s.failed === true })),
      dispatched: window.backend.requests.filter(r => r.url.endsWith("/messages") && r.method === "POST").length,
      directs: window.backend.directs.map(d => d.request?.message ?? d.request?.text ?? JSON.stringify(d.request).slice(0, 200)),
    })),
    /** Steer was pressed: the message is in the transcript and reads as waiting, with nothing refused. */
    async expectHeld(text) {
      await chat.bubble(text).waitFor();
      await chat.waiting().waitFor();
      assert.equal((await chat.waiting().innerText()).trim(), 'Thinking');
      assert.equal(await composer.locator("[data-queued-message]").filter({ hasText: text }).count(), 0,
        "the queued row moves into the transcript instead of showing twice");
      await chat.expectNothingRefused();
      // Set INSTANT_STEERING_SCREENSHOTS to a folder to keep a picture of each held state.
      if (process.env.INSTANT_STEERING_SCREENSHOTS) {
        shots += 1;
        await page.screenshot({ path: path.join(process.env.INSTANT_STEERING_SCREENSHOTS, `held-${String(shots).padStart(2, "0")}.png`) });
      }
    },
    async expectNothingRefused() {
      const text = await page.locator("body").innerText();
      assert.doesNotMatch(text, REFUSAL);
      assert.equal(await page.evaluate(() => window.session.error ?? window.session.steerError), null);
    },
    async close() {
      assert.deepEqual(errors, []);
      await page.close();
    },
  };
  return chat;
}

test("Bread shows a separate acknowledgment while the real turn is held at dispatch", { timeout: 90_000 }, async () => {
  const receipt = "I’ll check Canvas for the due date.";
  for (const [query, request, expected] of [
    ["?primary&dispatch", "Check Canvas for my assignment deadline.", 1],
    ["?dispatch", "Check Canvas for my assignment deadline.", 0],
    ["?primary&dispatch", "Thanks!", 0],
  ]) {
    const chat = await openChat(query);
    try {
      await chat.backend(() => window.session.ensureConversation());
      await chat.page.waitForFunction(() => window.session.sessionId === "conv_steer_test");
      await chat.type(request);
      await chat.page.waitForFunction(() => window.backend.dispatches.length === 1);
      const acknowledgment = chat.page.getByText(receipt, { exact: true });
      assert.equal(await acknowledgment.count(), expected);
      if (expected) assert.ok(await acknowledgment.isVisible());
      await chat.backend(() => window.backend.acceptDispatch());
      await chat.page.waitForFunction(() => window.backend.streams.length > 0);
      await chat.backend(() => {
        window.backend.emit({ type: "assistant.delta", payload: { text: "The assignment is due Friday." } });
        window.backend.emit({ type: "done" });
      });
      await chat.page.getByText("The assignment is due Friday.", { exact: true }).waitFor();
      assert.equal(await acknowledgment.count(), expected);
    } finally { await chat.close(); }
  }
});

test("double texting a brand-new chat: Steer pressed before the first message even has a session", { timeout: 90_000 }, async () => {
  const chat = await openChat("?cold");
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.backend.creations.length === 1);
  await chat.queue("Second message");
  await chat.steer("Second message");
  await chat.expectHeld("Second message");
  let state = await chat.state();
  assert.equal(state.steers.length, 0, "nothing can be sent to a run that does not exist yet");
  assert.deepEqual(state.users.at(-1), { content: "Second message", steer: true, pending: true });

  // The session is created, then the run registers: the held steer goes out by itself.
  await chat.backend(() => window.backend.acceptCreation());
  await chat.page.waitForFunction(() => window.backend.dispatches.length === 1);
  await chat.expectHeld("Second message");
  await chat.backend(() => window.backend.acceptDispatch());
  await chat.page.waitForFunction(() => window.backend.steers.length === 1);
  await chat.page.waitForFunction(() => window.session.messages.some(m => m.content === "Second message" && !m.courseCorrectionPending));
  state = await chat.state();
  assert.deepEqual(state.steers.map(s => [s.text, s.runId]), [["Second message", "run-1"]]);
  assert.equal(state.dispatched, 1, "it steered the first turn; it did not start a second one");
  assert.equal(await chat.bubble("Second message").count(), 1);
  assert.equal(await chat.queuedRows(), 0);
  await chat.expectNothingRefused();
  await chat.close();
});

test("double texting while the first message is still being dispatched", { timeout: 90_000 }, async () => {
  const chat = await openChat("?dispatch");
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.backend.dispatches.length === 1);
  assert.equal((await chat.state()).activeRunId, null);
  await chat.queue("Second message");
  await chat.steer("Second message");
  await chat.expectHeld("Second message");
  assert.equal((await chat.state()).steers.length, 0);
  await chat.backend(() => window.backend.acceptDispatch());
  await chat.page.waitForFunction(() => window.backend.steers.length === 1);
  await chat.page.waitForFunction(() => window.session.messages.some(m => m.content === "Second message" && !m.courseCorrectionPending));
  const state = await chat.state();
  assert.equal(state.steers[0].runId, "run-1");
  assert.equal(state.dispatched, 1);
  await chat.expectNothingRefused();
  await chat.close();
});

test("a steer the runtime is holding for its next opening reads as waiting until it lands", { timeout: 90_000 }, async () => {
  const chat = await openChat("?steer=hold");
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.session.activeRunId === "run-1");
  await chat.queue("Use SQLite instead");
  await chat.steer("Use SQLite instead");
  await chat.expectHeld("Use SQLite instead");
  await chat.page.waitForFunction(() => window.backend.steers.length === 1);
  // The server keeps the request open (a tool batch just returned, context is
  // being compressed). Nothing changes on screen and nothing is refused.
  await chat.page.waitForTimeout(1500);
  await chat.expectHeld("Use SQLite instead");
  assert.equal((await chat.state()).users.at(-1).pending, true);
  await chat.backend(() => window.backend.answerSteer(0, "accept"));
  await chat.page.waitForFunction(() => window.session.messages.some(m => m.content === "Use SQLite instead" && !m.courseCorrectionPending));
  const state = await chat.state();
  assert.equal(state.steers.length, 1);
  assert.equal(state.dispatched, 1);
  assert.equal(await chat.bubble("Use SQLite instead").count(), 1);
  await chat.expectNothingRefused();
  await chat.close();
});

test("a turn that ends before it can take the steer sends the message as the next turn, once", { timeout: 90_000 }, async () => {
  for (const ending of ["unavailable", "ended", "crash"]) {
    const chat = await openChat("?steer=hold");
    await chat.type("First message");
    await chat.page.waitForFunction(() => window.session.activeRunId === "run-1");
    await chat.queue("Second message");
    await chat.steer("Second message");
    await chat.expectHeld("Second message");
    await chat.page.waitForFunction(() => window.backend.steers.length === 1);
    // The first turn finishes; the server gives the held steer back.
    await chat.backend(() => window.backend.finishTurn("First answer."));
    await chat.backend(() => { window.backend.steerMode = "accept"; });
    await chat.page.evaluate(kind => window.backend.answerSteer(0, kind), ending);
    await chat.page.waitForFunction(() => window.backend.requests.filter(r => r.url.endsWith("/messages") && r.method === "POST").length === 2, null, { timeout: 15_000 });
    await chat.page.waitForFunction(() => window.session.activeRunId === "run-2");
    const state = await chat.state();
    assert.deepEqual(state.users.map(u => [u.content, u.steer]), [["First message", false], ["Second message", false]], ending);
    assert.equal(state.steers.length, 1, `${ending}: the steer is not sent a second time`);
    assert.equal(await chat.bubble("Second message").count(), 1, `${ending}: shown exactly once`);
    assert.equal(await chat.queuedRows(), 0, ending);
    await chat.expectNothingRefused();
    await chat.close();
  }
});

test("a turn with no run behind it (agent mode off) holds the steer and sends it when the answer ends", { timeout: 90_000 }, async () => {
  const chat = await openChat("?mode=direct");
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.backend.directs.length === 1);
  await chat.queue("Second message");
  await chat.steer("Second message");
  await chat.expectHeld("Second message");
  await chat.page.waitForTimeout(800);
  await chat.expectHeld("Second message");
  assert.equal((await chat.state()).steers.length, 0, "there is no run to send a steer to");
  // The direct answer finishes.
  await chat.backend(() => {
    const entry = window.backend.directs[0];
    entry.emit('data: ' + JSON.stringify({ type: "delta", text: "First answer." }) + '\n\n');
    entry.emit('data: ' + JSON.stringify({ type: "done" }) + '\n\n');
    entry.close();
  });
  await chat.page.waitForFunction(() => window.backend.directs.length === 2, null, { timeout: 15_000 });
  const state = await chat.state();
  assert.deepEqual(state.users.map(u => [u.content, u.steer]), [["First message", false], ["Second message", false]]);
  assert.equal(state.steers.length, 0);
  assert.equal(await chat.bubble("Second message").count(), 1);
  await chat.expectNothingRefused();
  await chat.close();
});

test("a dropped steer request is retried under the same id instead of surfacing an error", { timeout: 90_000 }, async () => {
  const chat = await openChat();
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.session.activeRunId === "run-1");
  await chat.backend(() => { window.backend.steerMode = ["network", "network", "accept"]; });
  await chat.queue("Second message");
  await chat.steer("Second message");
  await chat.expectHeld("Second message");
  await chat.page.waitForFunction(() => window.session.messages.some(m => m.content === "Second message" && !m.courseCorrectionPending));
  const state = await chat.state();
  assert.equal(state.steers.length, 3);
  assert.equal(new Set(state.steers.map(s => s.id)).size, 1, "one request identity, so the server applies it at most once");
  assert.equal(state.dispatched, 1);
  await chat.expectNothingRefused();
  await chat.close();
});

test("several steers in a row all show at once and are delivered in order, one at a time", { timeout: 90_000 }, async () => {
  const chat = await openChat("?steer=hold");
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.session.activeRunId === "run-1");
  await chat.queue("Steer one");
  await chat.queue("Steer two");
  await chat.queue("Steer three");
  await chat.steer("Steer one");
  await chat.steer("Steer two");
  await chat.steer("Steer three");
  for (const text of ["Steer one", "Steer two", "Steer three"]) await chat.bubble(text).waitFor();
  await chat.waiting().waitFor();
  assert.equal(await chat.queuedRows(), 0);
  await chat.page.waitForFunction(() => window.backend.steers.length === 1);
  await chat.page.waitForTimeout(400);
  assert.equal((await chat.state()).steers.length, 1, "the second waits for the first to land");
  for (let index = 0; index < 3; index += 1) {
    await chat.page.waitForFunction(count => window.backend.steers.length === count, index + 1);
    await chat.page.evaluate(at => window.backend.answerSteer(at, "accept"), index);
  }
  await chat.page.waitForFunction(() => window.session.messages.filter(m => m.courseCorrection && !m.courseCorrectionPending).length === 3);
  const state = await chat.state();
  assert.deepEqual(state.steers.map(s => s.text), ["Steer one", "Steer two", "Steer three"]);
  assert.equal(state.dispatched, 1);
  await chat.expectNothingRefused();
  await chat.close();
});

test("Enter in the empty composer steers one message per press in the displayed order", { timeout: 90_000 }, async () => {
  const chat = await openChat("?steer=hold");
  const { page, composer } = chat;
  const input = composer.locator("textarea");
  try {
    await chat.type("First message");
    await page.waitForFunction(() => window.session.activeRunId === "run-1");
    await chat.queue("Use examples");
    await chat.queue("Explain the units");
    await composer.getByRole("button", { name: /^Reorder queued message 2 of 2/ }).press("ArrowUp");
    await input.press("Shift+Enter");
    assert.equal(await input.inputValue(), "\n");
    await input.fill("");
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.equal(await chat.queuedRows(), 2);

    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter"); // Holding the key must not drain the queue.
    await page.keyboard.up("Enter");
    assert.equal(await chat.queuedRows(), 1);
    await chat.expectHeld("Explain the units");
    await page.keyboard.press("Enter");
    await chat.expectHeld("Use examples");
    assert.equal(await chat.queuedRows(), 0);
    await page.keyboard.press("Enter");
    await chat.backend(() => window.backend.answerSteer(0, "accept"));
    await page.waitForFunction(() => window.backend.steers.length === 2);
    await chat.backend(() => window.backend.answerSteer(1, "accept"));
    await page.waitForFunction(() => window.session.messages.filter(m => m.courseCorrection && !m.courseCorrectionPending).length === 2);
    const state = await chat.state();
    assert.deepEqual(state.steers.map(s => s.text), ["Explain the units", "Use examples"]);
    assert.equal(state.dispatched, 1);
  } finally { await chat.close(); }
});

test("Stop during a held steer keeps the message and sends it next", { timeout: 90_000 }, async () => {
  const chat = await openChat("?steer=hold");
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.session.activeRunId === "run-1");
  await chat.queue("Second message");
  await chat.steer("Second message");
  await chat.expectHeld("Second message");
  await chat.page.waitForFunction(() => window.backend.steers.length === 1);
  await chat.backend(() => { window.backend.steerMode = "accept"; });
  await chat.page.evaluate(() => { void window.session.abort(); });
  await chat.backend(() => window.backend.answerSteer(0, "ended"));
  await chat.page.waitForFunction(() => window.backend.requests.filter(r => r.url.endsWith("/messages") && r.method === "POST").length === 2, null, { timeout: 15_000 });
  const state = await chat.state();
  assert.deepEqual(state.users.map(u => [u.content, u.steer]), [["First message", false], ["Second message", false]]);
  assert.equal(await chat.bubble("Second message").count(), 1);
  await chat.expectNothingRefused();
  await chat.close();
});

test("an ordinary mid-answer steer is applied at once and the answer carries on", { timeout: 90_000 }, async () => {
  const chat = await openChat();
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.session.activeRunId === "run-1");
  await chat.backend(() => window.backend.emit({ type: "delta", text: "Working on the first idea" }));
  await chat.queue("Second message");
  await chat.steer("Second message");
  await chat.bubble("Second message").waitFor();
  await chat.page.waitForFunction(() => window.session.messages.some(m => m.content === "Second message" && !m.courseCorrectionPending));
  await chat.waiting().waitFor();
  const state = await chat.state();
  assert.equal(state.steers.length, 1);
  assert.equal(state.runState, "running");
  await chat.backend(() => window.backend.finishTurn("Answer to the second message."));
  await chat.page.waitForFunction(() => window.session.runState === "completed");
  assert.equal(await chat.waiting().count(), 0, "the waiting line goes once the turn has answered");
  assert.equal((await chat.state()).dispatched, 1);
  await chat.expectNothingRefused();
  await chat.close();
});

test("with Steer on send switched on, a double text steers by itself, even on a brand-new chat", { timeout: 90_000 }, async () => {
  const chat = await openChat("?cold&steerOnSend");
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.backend.creations.length === 1);
  // No Steer button is pressed: sending the second message is the steer.
  await chat.type("Second message");
  await chat.expectHeld("Second message");
  assert.equal((await chat.state()).steers.length, 0);
  await chat.backend(() => window.backend.acceptCreation());
  await chat.page.waitForFunction(() => window.backend.dispatches.length === 1);
  await chat.backend(() => window.backend.acceptDispatch());
  await chat.page.waitForFunction(() => window.backend.steers.length === 1);
  await chat.page.waitForFunction(() => window.session.messages.some(m => m.content === "Second message" && !m.courseCorrectionPending));
  // And again mid-answer, where it lands at once.
  await chat.type("Third message");
  await chat.bubble("Third message").waitFor();
  await chat.page.waitForFunction(() => window.backend.steers.length === 2);
  const state = await chat.state();
  assert.deepEqual(state.steers.map(s => [s.text, s.runId]), [["Second message", "run-1"], ["Third message", "run-1"]]);
  assert.equal(state.dispatched, 1, "neither message started a turn of its own");
  assert.equal(await chat.queuedRows(), 0);
  await chat.expectNothingRefused();
  await chat.close();
});

test("with Steer on send off (the default), a message sent mid-answer waits in the queue", { timeout: 90_000 }, async () => {
  const chat = await openChat();
  await chat.type("First message");
  await chat.page.waitForFunction(() => window.session.activeRunId === "run-1");
  await chat.queue("Second message");
  await chat.page.waitForTimeout(500);
  assert.equal((await chat.state()).steers.length, 0);
  assert.equal(await chat.queuedRows(), 1);
  await chat.close();
});

test("PDF preparation shows one pending steer immediately and sends the prepared page once", { timeout: 90_000 }, async () => {
  const chat = await openChat("?prepare");
  try {
    await chat.type("First message");
    await chat.page.waitForFunction(() => window.session.activeRunId === "run-1");
    await chat.queue("Check this page");
    await chat.steer("Check this page");
    await chat.expectHeld("Check this page");
    assert.equal((await chat.state()).steers.length, 0);
    await chat.backend(() => window.backend.prepared());
    await chat.page.waitForFunction(() => window.backend.steers.length === 1);
    assert.equal(await chat.backend(() => window.backend.steers[0].body.attachments[0].text), "frozen");
    assert.equal(await chat.bubble("Check this page").count(), 1);
    assert.equal(await chat.waiting().count(), 1);
    await chat.backend(() => window.backend.finishTurn());
    await chat.page.waitForFunction(() => window.session.runState === "completed");
    assert.equal((await chat.state()).dispatched, 1);
  } finally { await chat.close(); }
});

test("a steered PDF opens in its viewer and an image-only steer remains a single clickable preview", { timeout: 90_000 }, async () => {
  const chat = await openChat("?steer=hold");
  const { page } = chat;
  try {
    await page.route("**/attachments/**", route => route.fulfill({ contentType: "text/html", body: "<p>Reader</p>" }));
    await chat.type("First message");
    await page.waitForFunction(() => window.session.activeRunId === "run-1");
    await page.evaluate(() => {
      void window.session.steer("Check this file", [
        { type:"document", name:"updated guide.pdf", format:"pdf", text:"internal parsed body", blobId:"doc_" + "b".repeat(32) },
      ]);
      void window.session.steer("", [
        { type:"image", name:"notes.png", dataUrl:document.createElement("canvas").toDataURL() },
      ]);
    });
    const card = page.getByRole("button", { name: "Open updated guide.pdf preview" });
    const image = page.getByRole("button", { name: "View attached image notes.png" });
    await card.waitFor();
    await image.waitFor();
    await chat.expectHeld("Check this file");
    const timeline = page.locator("[data-inline-progress]");
    assert.equal(await timeline.getByTestId("message-document-card").count(), 1);
    assert.equal(await timeline.locator("[data-progress-waiting]").count(), 1);
    assert.equal(await page.locator("[data-thinking-locked]").count(), 1);
    assert.equal(await chat.bubble("Attached: notes.png").count(), 0);
    assert.doesNotMatch(await page.locator("body").innerText(), /internal parsed body/);
    await card.click();
    const reader = page.locator('iframe[title="updated guide.pdf PDF preview"]');
    await reader.waitFor();
    assert.match(await reader.getAttribute("src"), /doc_b{32}\/pdf\?name=updated%20guide.pdf/);
    await page.getByRole("button", {name:"Close attachment preview"}).click();
    await image.click();
    await page.getByRole("button", {name:"Close image preview"}).click();
    await chat.backend(() => window.backend.answerSteer(0, "accept"));
    await page.waitForFunction(() => window.backend.steers.length === 2);
    await chat.backend(() => window.backend.answerSteer(1, "accept"));
    await page.waitForFunction(() => window.session.messages.filter(m => m.courseCorrection && !m.courseCorrectionPending).length === 2);
    await chat.backend(() => window.backend.finishTurn());
    await page.waitForFunction(() => window.session.runState === "completed");
    assert.equal(await card.count(), 1);
    assert.equal(await image.count(), 1);
    assert.equal(await timeline.count(), 0, "after completion both files remain above the answer");
    assert.equal(await chat.waiting().count(), 0);
    assert.equal((await chat.state()).dispatched, 1);
  } finally { await chat.close(); }
});

test("a late receipt from the preceding turn cannot stall a new steer or replace its instruction", { timeout: 90_000 }, async () => {
  const chat = await openChat("?steer=hold");
  const { page } = chat;
  try {
    await chat.type("First");
    await page.waitForFunction(() => window.session.activeRunId === "run-1");
    await chat.queue("Earlier change");
    await chat.steer("Earlier change");
    await page.waitForFunction(() => window.backend.steers.length === 1);
    await chat.backend(() => window.backend.finishTurn("First answer."));
    await page.waitForFunction(() => window.session.runState === "completed");
    await chat.type("New question");
    await page.waitForFunction(() => window.session.activeRunId === "run-2");
    await chat.queue("Current instruction");
    await chat.steer("Current instruction");
    await page.waitForFunction(() => window.backend.steers.length === 2);
    assert.deepEqual((await chat.state()).steers.map(s => s.runId), ["run-1", "run-2"]);
    await chat.backend(() => window.backend.answerSteer(1, "accept"));
    await page.waitForFunction(() => window.session.activeInstruction === "Current instruction");
    await chat.backend(() => window.backend.answerSteer(0, "accept"));
    await page.waitForFunction(() => window.session.messages.every(m => !m.courseCorrectionPending));
    assert.equal(await chat.backend(() => window.session.activeInstruction), "Current instruction");
    assert.equal(await chat.bubble("Earlier change").count(), 1);
    assert.equal(await chat.bubble("Current instruction").count(), 1);
    await chat.backend(() => window.backend.finishTurn("Second answer."));
    await page.waitForFunction(() => window.session.runState === "completed");
    assert.equal((await chat.state()).dispatched, 2);
  } finally { await chat.close(); }
});

test("a clarification never consumes an attached file and a busy dispatch leaves one queue owner", { timeout: 90_000 }, async () => {
  const chat = await openChat("?question&steer=hold");
  const { page } = chat;
  try {
    await chat.type("First");
    await page.waitForFunction(() => window.session.activeRunId === "run-1");
    const rejected = await page.evaluate(async () => {
      try { await window.session.send("Busy", {queued:true}); return false; }
      catch { return true; }
    });
    assert.equal(rejected, true);
    assert.equal(await chat.queuedRows(), 0, "the session did not requeue a caller-owned row");
    await page.evaluate(() => window.attach([{ type:"document", name:"report.pdf", format:"pdf", text:"stored", blobId:"doc_" + "e".repeat(32) }]));
    await chat.queue("Use the report");
    assert.match(await chat.composer.locator("[data-queued-message]").innerText(), /report.pdf/);
    await chat.steer("Use the report");
    await chat.expectHeld("Use the report");
    await page.getByRole("button", { name: "Open report.pdf preview" }).waitFor();
    assert.equal(await chat.backend(() => window.backend.steers[0].body.attachments[0].name), "report.pdf");
    await chat.backend(() => window.backend.answerSteer(0, "accept"));
    await chat.backend(() => window.backend.finishTurn());
    await page.waitForFunction(() => window.session.runState === "completed");
    assert.equal((await chat.state()).dispatched, 1);
  } finally { await chat.close(); }
});
