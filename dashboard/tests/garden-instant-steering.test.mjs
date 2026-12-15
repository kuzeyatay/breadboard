// The Garden chat's steer, run from its real source: while this view streams
// the turn, the steer is drawn in the transcript the moment it goes out, reads
// as waiting while the runtime holds it, and is withdrawn (not shown as an
// error) when the turn ends first so the queue can send it as the next turn.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import ts from 'typescript';

// Isolate each case in a fresh context. Browser shutdown can be slow on Windows.
let browser;
test.before(async () => {
  const executablePath = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium'].find(existsSync);
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
});
test.after(async () => { await browser?.close(); });

function gardenSteerHandler(path = '../src/app/gardens/[clusterSlug]/workspace-client.tsx') {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler;
  (function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'steerActiveResponse') handler = node.getText(ast);
    ts.forEachChild(node, visit);
  })(ast);
  assert.ok(handler);
  return handler;
}

test('a Garden steer is drawn at once, waits while the runtime holds it, and is never refused', { timeout: 60_000 }, async () => {
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'tsx', contents: `
      import React, {useRef,useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {useLegacyAgentActivity} from './src/app/components/hermes/use-legacy-agent-activity';
      import {useQueuedFollowUps} from './src/app/components/hermes/queued-follow-ups';
      import {indexCourseCorrections} from './src/lib/steered-response';
      import {IntermediateTurn} from './src/app/components/hermes/inline-progress-notes';
      import {attachmentOnlyMessageText,chatMessageAttachments} from './src/lib/chat-attachments';
      import {markMessageSent} from './src/lib/sent-message-entrance';
      window.steers=[]; window.sent=[];
      window.fetch = async (url, init = {}) => {
        url = String(url);
        if (url.endsWith('/steer')) {
          let resolve; const promise = new Promise(r => resolve = r);
          window.steers.push({body: JSON.parse(init.body), answer: kind => resolve(kind === 'accept'
            ? Response.json({accepted:true})
            : Response.json({code:'steer_unavailable'}, {status:409}))});
          return promise;
        }
        return Response.json({});
      };
      const activeChatId = 42;
      function App() {
        const [busy, setBusy] = useState(true);
        const [run, setRun] = useState(null);
        const [messages, setMessages] = useState([
          {role:'user', content:'First message', clientMessageId:'turn-1'},
          {role:'assistant', content:'', clientMessageId:'turn-1', pending:true, progressNotes:[]},
        ]);
        const agentActivity = useLegacyAgentActivity({sessionReference:'conv_42',
          runtimeControl: run ? {sessionId:3, runId:run, pendingClarification:null} : undefined});
        // This view owns the turn's stream: the context the stream republishes.
        const activeSteerContextRef = useRef({sessionId:42, clientMessageId:'turn-1', messages:[]});
        const steerContextsRef = useRef(new Map([[42, activeSteerContextRef.current]]));
        const refreshChatSession = async () => {};
        const updateChatMessages = (id, updater) => setMessages(current => updater(current));
        ${gardenSteerHandler()}
        const queue = useQueuedFollowUps({conversationKey:String(activeChatId), runInFlight:busy,
          steerableRunActive:Boolean(agentActivity.activeRunId), messages,
          onSteer:steerActiveResponse, onRestoreDraft:()=>{},
          onSendQueued:async text => { window.sent.push(text); }});
        window.queue = queue.queueFollowUp; window.run = setRun; window.busy = setBusy;
        window.transcript = () => messages; window.context = () => activeSteerContextRef.current.messages;
        const corrections = indexCourseCorrections(messages, queue.pendingSteers).byAssistantIndex.get(messages.length-1);
        return <><main><IntermediateTurn live={busy} notes={[]} answer="" corrections={corrections} renderPanel={() => <p>Thinking</p>}/></main>
          {queue.headerContent}</>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    ` }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { ".module.css": "empty", ".css": "empty", ".woff2": "empty", ".woff": "empty", ".ttf": "empty" },
    external: ["@/app/garden/garden-file-viewer", "@/app/components/cad/model-viewer"],
  });
  const server = createServer((request, response) => {
    response.setHeader('content-type', request.url === '/bundle.js' ? 'text/javascript' : 'text/html');
    response.end(request.url === '/bundle.js' ? bundle.outputFiles.find(file => file.path.endsWith('.js') || file.path === '<stdout>').text
      : '<!doctype html><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let page;
  try {
    page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => typeof window.queue === 'function');
    const steerButton = text => page.getByRole('button', { name: `Steer the active response with: ${text}`, exact: true });
    const noRefusal = async () => assert.doesNotMatch(await page.locator('body').innerText(), /cannot|could not|moved on|failed/i);

    // Before dispatch registers a run, the steer belongs in the transcript already.
    await page.evaluate(() => window.queue('Second message', [
      {type:'document', name:'lecture.pdf', format:'pdf', blobId:'doc_' + 'a'.repeat(32), text:'private PDF body'},
    ]));
    await steerButton('Second message').click();
    await page.locator('main [data-progress-waiting]').waitFor();
    const card = page.getByRole('button', { name: 'Open lecture.pdf preview' });
    await card.waitFor();
    assert.equal(await card.count(), 1, 'openable PDF shown before registration');
    assert.doesNotMatch(await page.locator('main').innerText(), /private PDF body/);
    assert.equal(await page.locator('[data-queued-message]').count(), 0);
    assert.equal(await page.locator('main').getByText('Second message', {exact:true}).count(), 1);
    assert.equal(await page.locator('main [data-thinking-locked]').count(), 1, 'one activity header');
    assert.equal((await page.locator('main [data-progress-waiting]').innerText()).trim(), 'Thinking');
    assert.equal(await page.evaluate(() => window.steers.length), 0);
    await noRefusal();

    // The run registers: the steer goes out and is drawn in the turn at once.
    await page.evaluate(() => window.run('run-1'));
    await page.waitForFunction(() => window.steers.length === 1);
    await page.locator('main').getByText('Second message', { exact: true }).waitFor();
    await page.locator('main [data-progress-waiting]').waitFor();
    assert.equal((await page.locator('main [data-progress-waiting]').innerText()).trim(), 'Thinking');
    assert.equal(await page.locator('[data-queued-message]').count(), 0, 'the row steps aside for the transcript bubble');
    assert.equal(await page.evaluate(() => window.transcript().filter(m => m.courseCorrectionPending).length), 1);
    assert.equal(await page.evaluate(() => window.context().length), 1, 'the stream republishes the same steer');
    await noRefusal();
    await page.evaluate(() => window.steers[0].answer('accept'));
    await page.waitForFunction(() => window.transcript().some(m => m.content === 'Second message' && !m.courseCorrectionPending));
    assert.equal(await page.evaluate(() => window.context()[0].courseCorrectionPending), undefined);
    assert.equal(await card.count(), 1, 'the accepted copy replaces the held copy');
    assert.equal(await page.evaluate(() => window.steers[0].body.attachments[0].name), 'lecture.pdf');
    assert.match(await page.evaluate(() => window.transcript().find(m => m.content === 'Second message').clientMessageId), /^steer:/);
    assert.equal(await page.evaluate(() => window.steers[0].body.clientRequestId), await page.evaluate(() => window.transcript().find(m => m.content === 'Second message').clientMessageId.slice(6)));

    // The turn ends before it can take the next one: withdrawn, then sent as the next turn.
    await page.evaluate(() => window.queue('Third message'));
    await steerButton('Third message').click();
    await page.waitForFunction(() => window.steers.length === 2);
    await page.locator('main').getByText('Third message', { exact: true }).waitFor();
    await page.evaluate(() => window.steers[1].answer('unavailable'));
    await page.waitForFunction(() => !window.transcript().some(m => m.content === 'Third message'));
    assert.equal(await page.evaluate(() => window.context().length), 1, 'the withdrawn steer leaves the stream context too');
    await noRefusal();
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => window.sent.length === 1);
    assert.deepEqual(await page.evaluate(() => window.sent), ['Third message']);
    assert.deepEqual(errors, []);
  } finally {
    await page?.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('the Garden assistant draws its steer at once and withdraws one the turn did not take', { timeout: 60_000 }, async () => {
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../', import.meta.url)), loader: 'tsx', contents: `
      import React, {useRef,useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {useLegacyAgentActivity} from './src/app/components/hermes/use-legacy-agent-activity';
      import {useQueuedFollowUps} from './src/app/components/hermes/queued-follow-ups';
      import {indexCourseCorrections} from './src/lib/steered-response';
      import {IntermediateTurn} from './src/app/components/hermes/inline-progress-notes';
      import {attachmentOnlyMessageText,chatMessageAttachments} from './src/lib/chat-attachments';
      import {markMessageSent} from './src/lib/sent-message-entrance';
      import {resolveGardenPdfAttachments} from './src/lib/garden-pdf-view';
      type ChatMessage = any;
      window.steers=[]; window.sent=[];
      window.fetch = async (url, init = {}) => {
        url = String(url);
        if (url.endsWith('/steer')) {
          let resolve; const promise = new Promise(r => resolve = r);
          window.steers.push({body: JSON.parse(init.body), answer: kind => resolve(kind === 'accept'
            ? Response.json({accepted:true}) : Response.json({code:'steer_unavailable'}, {status:409}))});
          return promise;
        }
        return Response.json({});
      };
      function App() {
        const [busy, setBusy] = useState(true);
        const [messages, setMessages] = useState([
          {role:'user', content:'First message'}, {role:'assistant', content:'', pending:true},
        ]);
        const agentActivity = useLegacyAgentActivity({sessionReference:'conv_7',
          runtimeControl:{sessionId:7, runId:'run-7', pendingClarification:null}});
        const activeChatId = 7, activeChatIdRef = useRef(7), pdfView = null;
        const activeSteerContextRef = useRef({messages:[]});
        window.detach = () => {activeSteerContextRef.current = null};
        window.note = () => setMessages(rows => [...rows.slice(0,-1), {...rows.at(-1), progressNotes:['Checked the file.']}]);
        ${gardenSteerHandler('../src/app/garden/garden-assistant.tsx')}
        const queue = useQueuedFollowUps({conversationKey:'7', runInFlight:busy,
          steerableRunActive:Boolean(agentActivity.activeRunId), messages,
          onSteer:steerActiveResponse, onRestoreDraft:()=>{}, onSendQueued:async text => { window.sent.push(text); }});
        window.queue = queue.queueFollowUp; window.busy = setBusy;
        window.transcript = () => messages; window.context = () => activeSteerContextRef.current.messages;
        const corrections = indexCourseCorrections(messages, queue.pendingSteers).byAssistantIndex.get(messages.length-1);
        return <><main><IntermediateTurn live={busy} notes={messages.at(-1).progressNotes} answer=""
          corrections={corrections} renderPanel={() => <p>Thinking</p>}/></main>
          {queue.headerContent}</>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    ` }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { ".module.css": "empty", ".css": "empty", ".woff2": "empty", ".woff": "empty", ".ttf": "empty" },
    external: ["@/app/garden/garden-file-viewer", "@/app/components/cad/model-viewer"],
  });
  const script = bundle.outputFiles.find(file => file.path.endsWith('.js') || file.path === '<stdout>').text;
  const server = createServer((request, response) => {
    response.setHeader('content-type', request.url === '/bundle.js' ? 'text/javascript' : 'text/html');
    response.end(request.url === '/bundle.js' ? script : '<!doctype html><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let page;
  try {
    page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => typeof window.queue === 'function');
    const steerButton = text => page.getByRole('button', { name: `Steer the active response with: ${text}`, exact: true });
    const noRefusal = async () => assert.doesNotMatch(await page.locator('body').innerText(), /cannot|could not|moved on|failed/i);

    await page.evaluate(() => window.queue('Second message'));
    await steerButton('Second message').click();
    await page.waitForFunction(() => window.steers.length === 1);
    await page.locator('main').getByText('Second message', { exact: true }).waitFor();
    assert.equal((await page.locator('main [data-progress-waiting]').innerText()).trim(), 'Thinking');
    assert.deepEqual(await page.evaluate(() => window.transcript().map(m => [m.role, m.content])),
      [['user', 'First message'], ['user', 'Second message'], ['assistant', '']], 'drawn above the answer being written');
    assert.equal(await page.locator('[data-queued-message]').count(), 0);
    await noRefusal();
    await page.evaluate(() => window.steers[0].answer('accept'));
    await page.waitForFunction(() => window.transcript().some(m => m.content === 'Second message' && !m.courseCorrectionPending));
    assert.equal(await page.locator('main [data-progress-waiting]').count(), 1, 'accepted but not answered yet');
    await page.evaluate(() => window.note());
    await page.locator('main [data-progress-waiting]').waitFor({state:'detached'});
    assert.equal(await page.getByText('Second message', {exact:true}).count(), 1);
    assert.equal(await page.evaluate(() => window.context().length), 1);
    assert.equal(await page.evaluate(() => window.context()[0].courseCorrectionPending), undefined, 'the saved turn does not carry the waiting mark');

    await page.evaluate(() => window.queue('Third message'));
    await steerButton('Third message').click();
    await page.waitForFunction(() => window.steers.length === 2);
    await page.locator('main').getByText('Third message', { exact: true }).waitFor();
    await page.evaluate(() => window.steers[1].answer('unavailable'));
    await page.waitForFunction(() => !window.transcript().some(m => m.content === 'Third message'));
    assert.equal(await page.evaluate(() => window.context().length), 1);
    assert.equal(await page.evaluate(() => window.steers[1].body.progressNoteIndex), 1);

    // Reopened chat: no local stream, and two rapid corrections.
    await page.evaluate(() => {window.detach(); window.queue('Fourth', [], undefined, {steer:true}); window.queue('Fifth', [
      {type:'text', context:'pdf', name:'PDF reading context.txt', text:'snapshot', pdfPage:{title:'Book.pdf', pageNumber:4}},
      {type:'document', name:'handout.pdf', format:'pdf', blobId:'doc_' + 'c'.repeat(32), text:'extracted text'},
    ], undefined, {steer:true});});
    await page.waitForFunction(() => window.steers.length === 3);
    await page.getByText('Fifth', {exact:true}).waitFor();
    const handout = page.getByRole('button', {name:'Open handout.pdf preview'});
    await handout.waitFor();
    assert.equal(await page.getByTestId('pdf-page-attachment').count(), 1);
    assert.doesNotMatch(await page.locator('main').innerText(), /PDF reading context|extracted text/);
    assert.equal(await page.locator('main [data-progress-waiting]').count(), 1);
    assert.equal(await page.locator('[data-queued-message]').count(), 1, 'only the rejected follow-up remains');
    await page.evaluate(() => window.steers[2].answer('accept'));
    await page.waitForFunction(() => window.steers.length === 4);
    await page.evaluate(() => window.steers[3].answer('accept'));
    await page.waitForFunction(() => window.transcript().some(m => m.content === 'Fifth'));
    assert.equal(await page.getByText('Fourth', {exact:true}).count(), 1);
    assert.equal(await page.getByText('Fifth', {exact:true}).count(), 1);
    assert.equal(await handout.count(), 1);
    assert.equal(await page.getByTestId('pdf-page-attachment').count(), 1);
    assert.equal(await page.evaluate(() => window.steers[3].body.attachments.at(-1).name), 'handout.pdf');
    assert.equal(await page.locator('main [data-thinking-locked]').count(), 1, 'one activity header');
    assert.equal((await page.locator('main [data-progress-waiting]').innerText()).trim(), 'Thinking');
    await noRefusal();
    await page.evaluate(() => window.busy(false));
    await page.waitForFunction(() => window.sent.length === 1);
    assert.deepEqual(await page.evaluate(() => window.sent), ['Third message']);
    assert.deepEqual(errors, []);
  } finally {
    await page?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
