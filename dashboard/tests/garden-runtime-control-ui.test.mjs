import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import ts from 'typescript';
import { attachmentOnlyMessageText, chatMessageAttachments } from '../src/lib/chat-attachments.ts';
import { indexCourseCorrections } from '../src/lib/steered-response.ts';

function gardenSteerHandler() {
  const path = '../src/app/gardens/[clusterSlug]/workspace-client.tsx';
  const source = readFileSync(new URL(path, import.meta.url),'utf8');
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let handler;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'steerActiveResponse') handler = node.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(handler);
  return handler;
}

test('rapid PDF steers stay with the chat and turn that accepted them', async () => {
  const script = ts.transpileModule(gardenSteerHandler(), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const contexts = new Map(), transcripts = new Map(), requests = [];
  for (const id of [41, 42]) {
    const clientMessageId = 'turn-' + id;
    contexts.set(id, { sessionId: id, clientMessageId, messages: [] });
    transcripts.set(id, [
      { role: 'user', clientMessageId, content: 'Start' },
      { role: 'assistant', clientMessageId, content: '', progressNotes: ['Checking the page'] },
      { role: 'assistant', clientMessageId: 'side-' + id, content: 'Nested', textSelection: { mode: 'inline' } },
    ]);
  }
  const steer = (id, text, requestId) => {
    const dependencies = {
      activeChatId: id, messages: transcripts.get(id), steerContextsRef: { current: contexts },
      attachmentOnlyMessageText, chatMessageAttachments, markMessageSent: () => {},
      updateChatMessages: (owner, update) => transcripts.set(owner, update(transcripts.get(owner))),
      agentActivity: { steer: (...args) => new Promise(resolve => requests.push({ id, args, resolve })) },
    };
    const handler = new Function(...Object.keys(dependencies), script + '\nreturn steerActiveResponse;')(...Object.values(dependencies));
    const file = { type: 'document', name: id + '.pdf', format: 'pdf', blobId: 'doc_' + 'a'.repeat(32), text: 'Evidence' };
    const selection = { id: 'selection-' + id, mode: 'chat', sourceMessageId: 'original-' + id, quote: 'passage', start: 0, end: 7 };
    return handler(text, [file], selection, requestId);
  };
  const first = steer(41, '', 'req-one');
  const second = steer(42, 'Use the appendix', 'req-two');
  const third = steer(41, 'This will be stopped', 'req-three');
  assert.equal(requests.length, 3);
  assert.equal(requests[0].args[0], 'Attached: 41.pdf');
  assert.equal(requests[0].args[1][0].text, 'Evidence');
  assert.equal(requests[0].args[2].sourceMessageId, 'original-41');
  assert.equal(requests[0].args[4], 1);
  assert.equal(contexts.get(41).messages.length, 2);
  assert.equal(contexts.get(42).messages.length, 1);
  requests[1].resolve(true);
  requests[2].resolve(false);
  requests[0].resolve(true);
  assert.deepEqual(await Promise.all([first,second,third]), [true,true,false]);
  for (const id of [41, 42]) {
    const context = contexts.get(id);
    assert.equal(context.messages.length, 1);
    const rows = transcripts.get(id);
    const corrections = indexCourseCorrections(rows).byAssistantIndex;
    assert.equal(corrections.size, 1);
    const [item] = corrections.get(rows.findIndex(row => row.role === 'assistant'));
    assert.equal(item.attachments[0].name, id + '.pdf');
    assert.equal(item.textSelection.sourceMessageId, 'original-' + id);
    assert.equal(context.messages[0].courseCorrectionPending, undefined);
  }
  assert.equal(await steer(41, '', 'req-one'), true);
  assert.equal(requests.length, 3, 'already accepted retries are not dispatched again');
  assert.equal(contexts.get(41).messages.length, 1);
});

test('a reopened Garden chat shows its question, answers once, and steers without the original stream', { timeout: 180_000 }, async () => {
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../',import.meta.url)), loader:'tsx', contents:`
      import React, {useRef,useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {useLegacyAgentActivity} from './src/app/components/hermes/use-legacy-agent-activity';
      import {InlineSelectionAnswerPopover} from './src/app/components/chat-text-selection-ui';
      import {useQueuedFollowUps} from './src/app/components/hermes/queued-follow-ups';
      import {attachmentOnlyMessageText,chatMessageAttachments} from './src/lib/chat-attachments';
      window.results=[]; window.refreshed=[];
      function App() {
        const [activeChatId, setChat] = useState(42);
        const [controls, setControls] = useState({42:{sessionId:3,runId:'run3',pendingClarification:{requestId:'q1',question:'Which lesson should I use?',choices:['Lesson one','Lesson two']}},43:{sessionId:4,runId:'run4',pendingClarification:null}});
        const agentActivity = useLegacyAgentActivity({sessionReference:'conv_'+activeChatId,runtimeControl:controls[activeChatId]});
        const steerContextsRef = useRef(new Map());
        const messages = [{role:"assistant",clientMessageId:"active",content:"",pending:true}];
        const addToast = message => {throw new Error(message)};
        const refreshChatSession = async id => {window.refreshed.push(id)};
        const updateChatMessages = () => {throw new Error('No local stream owns this restored turn')};
        ${gardenSteerHandler()}
        const queue = useQueuedFollowUps({conversationKey:String(activeChatId),runInFlight:Boolean(agentActivity.activeRunId),steerableRunActive:Boolean(agentActivity.activeRunId),onSteer:steerActiveResponse,onSendQueued:async()=>{throw new Error('Unexpected new turn')},onRestoreDraft:()=>{}});
        window.chat=setChat; window.control=(id,value)=>setControls(current=>({...current,[id]:value}));
        window.poll=()=>setControls(current=>structuredClone(current)); window.queue=queue.queueFollowUp;
        window.answer=text=>agentActivity.respondToClarification(text).then(value=>window.results.push(value));
        window.start=()=>{window.owner=agentActivity.start('conv_'+activeChatId);agentActivity.handleEvent({type:'runtime',sessionId:3,runId:'local'},window.owner)};
        window.event=event=>agentActivity.handleEvent(event,window.owner);
        return <><output>{activeChatId}:{agentActivity.activeRunId}:{agentActivity.connection}</output>
          <InlineSelectionAnswerPopover anchor={{left:10,top:10,right:20,bottom:20,width:10,height:10}}
            pending={Boolean(agentActivity.activeRunId)} question="Explain this passage" answer="Here is the first part."
            onClose={()=>{}} onDelete={()=>{}} pendingClarification={agentActivity.pendingClarification}
            onClarificationAnswer={answer=>void agentActivity.respondToClarification(answer)}/>
          {queue.headerContent}</>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    ` }, bundle:true, write:false, format:'iife', platform:'browser', jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"','process.env':'{}'}, loader:{'.css':'empty','.module.css':'empty'}, outfile:'fixture.js',
  });
  let answerStatus = 200;
  let holdAnswer;
  const answers=[]; const steers=[];
  const server=createServer(async(req,res)=>{
    if(req.url==='/bundle.js') {res.setHeader('content-type','text/javascript; charset=utf-8');res.end(bundle.outputFiles.find(file=>file.path.endsWith('.js')).text);return;}
    if(req.method==='POST') {
      let body=''; for await(const chunk of req) body+=chunk;
      const value=JSON.parse(body);
      if(req.url.includes('/clarifications/')) {
        answers.push(value);
        if(holdAnswer) await new Promise(resolve=>{holdAnswer.resolve=resolve});
        res.statusCode=answerStatus;
        res.end(JSON.stringify(answerStatus === 200 ? {ok:true} : {error:answerStatus === 410 ? 'Question expired' : 'Offline'}));
      } else {steers.push({url:req.url,...value});res.end(JSON.stringify({accepted:true}));}
      return;
    }
    res.setHeader('content-type','text/html; charset=utf-8');res.end('<!doctype html><div id="root"></div><script src="/bundle.js"></script>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    const executablePath=['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(existsSync);
    browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
    const page=await browser.newPage(); const errors=[]; page.on('pageerror',error=>errors.push(error.message));
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.getByRole('button',{name:'Lesson one',exact:true}).waitFor();
    const dialog = page.getByRole('dialog',{name:'Answer about highlighted text'});
    const timer = dialog.getByRole('timer');
    assert.equal(await timer.count(),0,'questions without a deadline have no countdown');
    const text = await dialog.innerText();
    assert.ok(text.includes('Here is the first part.') && text.indexOf('Here is the first part.') < text.indexOf('Which lesson should I use?'));
    await page.reload(); // question was raised while this view was absent
    await page.getByRole('button',{name:'Lesson two',exact:true}).waitFor();
    await page.evaluate(()=>window.chat(43));
    await page.getByRole('button',{name:'Lesson one',exact:true}).waitFor({state:'detached'});
    await page.evaluate(()=>window.chat(42));
    await page.getByRole('button',{name:'Lesson one',exact:true}).waitFor();
    answerStatus=503;
    const failedAnswer = page.waitForResponse(response=>response.url().includes('/clarifications/') && response.status()===503);
    await page.getByRole('button',{name:'Lesson one',exact:true}).click();
    await failedAnswer;
    await page.getByRole('button',{name:'Lesson one',exact:true}).waitFor();
    answerStatus=200;
    holdAnswer={};
    await page.evaluate(()=>{window.answer('Use the chat above');window.answer('Use the chat above')});
    await page.waitForFunction(()=>window.results.includes(false));
    while(!holdAnswer.resolve) await new Promise(resolve=>setTimeout(resolve,10));
    holdAnswer.resolve(); holdAnswer=null;
    await page.waitForFunction(()=>window.results.includes(true));
    assert.equal(answers.length,2,'failed delivery plus exactly one accepted retry');
    assert.deepEqual(answers[1],{sessionId:3,answer:'Use the chat above'});
    await page.evaluate(()=>window.poll());
    assert.equal(await page.getByRole('button',{name:'Lesson one',exact:true}).count(),0,'stale polls cannot revive an answered question');
    await page.evaluate(()=>window.control(42,{sessionId:3,runId:'run3',pendingClarification:{requestId:'q2',question:'Any extra context?',choices:[]}}));
    await page.getByRole('textbox',{name:"Answer the agent's question"}).fill('The Laplace notes');
    const typedAnswer=page.waitForResponse(response=>response.url().includes('/clarifications/q2'));
    await page.getByRole('button',{name:'Answer',exact:true}).click();await typedAnswer;
    await page.getByRole('textbox',{name:"Answer the agent's question"}).waitFor({state:'detached'});
    assert.deepEqual(answers[2],{sessionId:3,answer:'The Laplace notes'});
    await page.evaluate(()=>window.queue('Focus on the second lesson'));
    await page.getByRole('button',{name:'Steer the active response with: Focus on the second lesson',exact:true}).click();
    await page.waitForFunction(()=>window.refreshed.length===1);
    assert.equal(steers.length,1);assert.equal(steers[0].runId,'run3');assert.equal(steers[0].url,'/api/hermes/sessions/3/steer');
    await page.evaluate(()=>{window.start();window.event({type:'clarify',requestId:'live',question:'New live question?',choices:[]})});
    await page.getByText('New live question?',{exact:true}).waitFor();
    await page.evaluate(()=>window.poll());
    assert.equal(await page.getByText('New live question?',{exact:true}).count(),1,'old poll cannot erase a live question');
    await page.clock.install({time:new Date('2026-12-01T10:00:00Z')});
    await page.clock.pauseAt(new Date('2026-12-01T10:00:01Z'));
    await page.evaluate(()=>window.event({type:'clarify', requestId:'timed', question:'Pick a chapter?', choices:['Chapter one'], expiresAtMs:Date.now()+300_000}));
    const choice=page.getByRole('button',{name:'Chapter one',exact:true});
    await choice.waitFor();
    await timer.filter({hasText:'Breadboard continues in 5:00'}).waitFor();
    await page.clock.fastForward(1_000);
    await timer.filter({hasText:'Breadboard continues in 4:59'}).waitFor();
    await page.clock.fastForward(298_000);
    await timer.filter({hasText:'Breadboard continues in 0:01'}).waitFor();
    assert.equal(await choice.count(),1);
    await page.clock.fastForward(1_000);
    await choice.waitFor({state:'detached'});
    assert.equal(await timer.count(),0);
    assert.equal(await page.locator('output').textContent(),'42:local:streaming');
    assert.equal(answers.length,3,'timing out does not submit an answer');
    await page.evaluate(()=>{
      window.event({type:'clarify',requestId:'next',question:'Next question?',choices:[]});
      window.event({type:'clarify_expired',requestId:'timed'});
    });
    await page.getByText('Next question?',{exact:true}).waitFor();
    assert.equal(await page.locator('output').textContent(),'42:local:waiting');
    answerStatus=410;
    await page.evaluate(()=>window.answer('Arrived after the gateway stopped waiting'));
    await page.getByText('Next question?',{exact:true}).waitFor({state:'detached'});
    assert.equal(await page.locator('output').textContent(),'42:local:streaming');
    await page.evaluate(()=>window.chat(43));
    await page.waitForFunction(()=>document.querySelector('output').textContent.startsWith('43:run4'));
    await page.evaluate(()=>window.event({type:'clarify',requestId:'late',question:'Wrong chat',choices:[]}));
    assert.equal(await page.getByText('Wrong chat',{exact:true}).count(),0);
    await page.evaluate(()=>window.control(43,{sessionId:4,runId:'run4',pendingClarification:{
      requestId:'restored',question:'Which example?',choices:[],expiresAtMs:Date.now()+90_000,
    }}));
    await timer.filter({hasText:'Breadboard continues in 1:30'}).waitFor();
    await page.evaluate(()=>window.chat(42));
    await timer.waitFor({state:'detached'});
    await page.clock.fastForward(15_000);
    await page.evaluate(()=>window.chat(43));
    await timer.filter({hasText:'Breadboard continues in 1:15'}).waitFor();
    await page.evaluate(()=>window.control(43,null));
    await page.waitForFunction(()=>document.querySelector('output').textContent==='43::idle');
    assert.deepEqual(errors,[]);
  } finally {
    holdAnswer?.resolve?.();
    await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  }
});
