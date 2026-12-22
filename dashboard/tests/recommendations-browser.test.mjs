import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
import { evidenceRecommendations, parseRecommendations, selectRecommendations } from '../src/lib/recommendations/types.ts';
import { connectedActionEvidence } from '../src/lib/recommendations/connected-actions.ts';

  const root=path.resolve(process.env.BREADBOARD_TEST_SOURCE_ROOT ?? path.resolve(import.meta.dirname,'..'));
test('starter cards refresh, erase and type safely, preserve drafts, and immediately clear private context', {timeout:120_000},async t=>{
  const bundle=await build({bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic',alias:{'@':path.join(root,'src')},
    stdin:{resolveDir:root,loader:'tsx',contents:`
      import React,{useState,useRef}from'react';import{createRoot}from'react-dom/client';
      import{useChatGreeting}from'@/app/components/hermes/use-chat-greeting';
      import{usePersonalize}from'@/app/components/use-personalize';
      import ChatGreetingEmptyState from'@/app/components/hermes/chat-greeting-empty-state';
      import {useTerminalSuggestion} from '@/app/components/hermes/use-terminal-suggestion';
      import {useChatDraft} from '@/app/components/hermes/use-chat-draft';
      import {chatDraftKey,writeChatDraft,readChatDraft} from '@/lib/conversations/drafts';
      function App(){
        const [config,setConfig]=useState({temporary:false,scope:'mine',gardenSlug:window.initialGardenSlug??null});
        const [draft,setDraft]=useState('');const [,personalize]=usePersonalize();
        const [sessionId,setSessionId]=useState(null),[loading,setLoading]=useState(false);
        const [external,setExternal]=useState(null),textarea=useRef(null);
        useChatDraft({surface:'dashboard_terminal',sessionId,value:draft,onRestore:setDraft});
        const select=useTerminalSuggestion({sessionId,loading,setInput:setDraft,textarea,suggestion:external,onSuggestionHandled:()=>setExternal(null),
          openSession:id=>{window.opened.push(id);setSessionId(id);setLoading(true);}});
        window.finishOpen=()=>setLoading(false);
        window.openAnother=id=>setSessionId(id);
        window.pickExternal=setExternal;
        window.seed=(id,text)=>writeChatDraft(localStorage,chatDraftKey('dashboard_terminal',id),text);
        window.saved=id=>readChatDraft(localStorage,chatDraftKey('dashboard_terminal',id));
        const greeting=useChatGreeting({scope:config.scope,temporary:config.temporary,garden:config.gardenSlug?{slug:config.gardenSlug,name:config.gardenSlug}:null});
        window.configure=next=>setConfig(old=>({...old,...next}));window.personalize=personalize;
        return <main className="neu-surface min-h-screen px-6 py-10" style={{background:'var(--paper-surface)',color:'var(--ink)'}}>
          <ChatGreetingEmptyState greeting={greeting.greeting}
            suggestions={greeting.suggestions} suggestionScopeKey={greeting.suggestionScopeKey} suggestionDetails={greeting.suggestionDetails}
            onSelectSuggestion={select}/>
          <div className="mx-auto max-w-xl"><textarea ref={textarea} aria-label="Draft" className="neu-composer w-full rounded-2xl p-4" value={draft} onChange={event=>setDraft(event.target.value)}/>
          <button id="send" onClick={()=>window.sent.push(draft)}>Send</button></div>
        </main>;
      }window.sent=[];window.opened=[];createRoot(document.getElementById('root')).render(<App/>);
    `}});
  const stylesheet=path.join(root,'src/app/globals.css');
  const css=(await postcss([tailwindcss({base:root})]).process(fs.readFileSync(stylesheet,'utf8'),{from:stylesheet})).css;
  const browser=await chromium.launch({headless:true,...(process.platform==='win32'?{channel:'msedge'}:{})});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1100,height:650}});
  const errors=[];page.on('pageerror',error=>errors.push(error.message));t.after(()=>assert.deepEqual(errors,[]));
  // The installed clock runs until pauseAt. Leave time for the browser to process both calls.
  await page.clock.install({time:new Date('2026-11-07T10:29:00')});
  await page.clock.pauseAt(new Date('2026-11-07T10:30:00'));
  const requests=[];let recall=true;let hold=false;let release;let account=1;let rotation=0;let offline=false;
  let greetingRelease,greetingHeld=true,connectedBoard;
  await page.route('http://recommend.test/api/chat-greeting',async route=>{
    if(greetingHeld){greetingHeld=false;await new Promise(resolve=>{greetingRelease=resolve;});}
    await route.fulfill({json:{gardenCount:0,recentGardens:[],recentChats:[],promptsToday:0,daysSinceJoined:0}});
  });
  const prompts=[
    'Draft a response to the feedback on my lab report.',
    'Use my recent RLC reading to prepare questions for tomorrow’s lab.',
    'Help me resolve the overlap between my lab and project tutorial.',
    'Plan 25 minutes of circuit simulation in my afternoon calendar opening.',
  ];
  const items=()=>[
    {id:'first',prompt:account===1?prompts[rotation]:'Review the design meeting agenda.',
      ...(rotation ? {sourceLabel:'Recent chat',sourceIds:[`chat:${rotation}`],conversationId:`conv_${rotation}`} : {sourceLabel:'Gmail',sourceIds:['gmail:1']})},
    {id:'event',prompt:rotation>=2?'Review the measurement checklist for tomorrow’s circuits lab.':'Help me prepare for tomorrow’s circuits lab meeting.',sourceLabel:'Calendar · Gmail',sourceIds:['calendar:1','gmail:1']},
    ...(recall?[{id:'recall',prompt:'Pick up the transient-response derivation I was reading.',sourceLabel:'Recall',sourceIds:['recall:1']}]:[]),
    {id:'task',prompt:'Break my unfinished circuit simulation into next steps.',sourceLabel:'Plan · Your garden',sourceIds:['task:1','garden:1']},
  ];
  await page.route('http://recommend.test/api/recommendations',async route=>{
    const body=route.request().postDataJSON();requests.push(body);
    if(offline){await route.fulfill({status:503,json:{error:'offline'}});return;}
    const evidence=[{id:'chat:calibration',source:'chat',title:'Encoder calibration',
      summary:'Last asked: How do I compare the encoder readings with the reference angle?',gardenSlug:body.gardenSlug}];
    const proposal={prompt:`Check the encoder readings against the reference angle in ${body.gardenSlug}.`,sourceIds:['chat:calibration']};
    const result=body.gardenSlug?selectRecommendations(parseRecommendations([proposal],evidence),evidence,[],body):connectedBoard??items();
    if(hold)await new Promise(resolve=>{release=resolve;});
    await route.fulfill({json:{recommendations:result}}).catch(()=>{});
  });
  await page.route('http://recommend.test/',route=>route.fulfill({contentType:'text/html',body:'<html data-theme="light"><div id="root"></div></html>'}));
  await page.goto('http://recommend.test/');await page.addStyleTag({content:css});await page.addScriptTag({content:bundle.outputFiles[0].text});
  const cards=page.locator('.bb-terminal-suggestion');
  // No generic openers while the grounded cards are on their way.
  await expect(cards).toHaveCount(0);
  await expect.poll(()=>requests.length).toBe(1);await expect.poll(()=>Boolean(greetingRelease)).toBe(true);
  greetingRelease();
  await expect(cards).toHaveCount(4).catch(error=>{console.error({errors,requests});throw error;});
  await page.clock.runFor(2500);
  await expect(cards.filter({hasText:'transient-response'})).toHaveCount(1);
  // Each card says where it came from.
  await expect(cards.filter({hasText:/Gmail|Calendar · Gmail|Recall|Plan · Your garden/})).toHaveCount(4);
  const screenshotDir=process.env.BREADBOARD_RECOMMENDATION_SCREENSHOTS ?? path.join(root,'artifacts','recommendations-qa');fs.mkdirSync(screenshotDir,{recursive:true});
  await page.locator('main > div').first().screenshot({path:path.join(screenshotDir,'light.png')});
  await cards.first().click();await expect(page.getByRole('textbox',{name:'Draft'})).toHaveValue('Draft a response to the feedback on my lab report.');
  assert.deepEqual(await page.evaluate(()=>window.sent),[],'selecting a recommendation never sends a message');

  // A three-minute refresh replaces whole prompts through an interruptible
  // erase/type transition, without shrinking a wrapping card mid-animation.
  const draft=page.getByRole('textbox',{name:'Draft'});
  await draft.focus();await page.mouse.move(0,0);
  rotation=1;
  await page.clock.fastForward(180_001);
  await expect.poll(()=>requests.length).toBe(2);
  assert.match(requests.at(-1).localTime,/^\d{2}:\d{2}$/);assert.ok(requests.at(-1).timeZone);
  const visibleText=cards.first().locator('.bb-card-suggestion-text');
  const phase=cards.first().locator('[data-card-suggestion-phase]');
  await expect(phase).toHaveAttribute('data-card-suggestion-phase','erase');
  await page.clock.runFor(240);
  const erasing=await visibleText.textContent();
  assert.ok(prompts[0].startsWith(erasing)&&erasing.length>0&&erasing.length<prompts[0].length);
  const height=await cards.first().evaluate(node=>node.getBoundingClientRect().height);
  await page.locator('main > div').first().screenshot({path:path.join(screenshotDir,'erasing-cards.png'),animations:'allow'});
  await cards.first().hover();
  await page.clock.fastForward(1000);
  await expect(visibleText).toHaveText(erasing);
  await cards.first().click();await expect(draft).toHaveValue(prompts[0]);
  assert.deepEqual(await page.evaluate(()=>window.opened), [], 'the outgoing Gmail card must not open the incoming chat');
  await draft.focus();await page.mouse.move(0,0);
  await page.clock.runFor(800);
  await expect(phase).toHaveAttribute('data-card-suggestion-phase','type');
  const typing=await visibleText.textContent();
  assert.ok(prompts[1].startsWith(typing)&&typing.length>0&&typing.length<prompts[1].length);
  assert.equal(await cards.first().evaluate(node=>node.getBoundingClientRect().height),height);
  await page.locator('main > div').first().screenshot({path:path.join(screenshotDir,'typing-cards.png'),animations:'allow'});
  await page.clock.runFor(1600);await expect(visibleText).toHaveText(prompts[1]);
  await expect(draft).toHaveValue(prompts[0]);
  await page.locator('main > div').first().screenshot({path:path.join(screenshotDir,'refreshed-light.png')});

  // Keyboard focus protects the action even after fresh calendar data arrives.
  await cards.first().focus();rotation=2;
  await page.evaluate(()=>window.dispatchEvent(new Event('breadboard:calendar:changed')));
  await expect.poll(()=>requests.length).toBe(3);assert.equal(requests.at(-1).refresh,true);
  await page.clock.runFor(2500);await expect(visibleText).toHaveText(prompts[1]);
  await expect(cards.nth(1).locator('.bb-card-suggestion-text')).toHaveText('Review the measurement checklist for tomorrow’s circuits lab.');
  await page.evaluate(()=>window.seed('conv_1','My unfinished note.'));
  await page.keyboard.press('Enter');
  await expect.poll(()=>page.evaluate(()=>window.opened)).toEqual(['conv_1']);
  await expect(draft).toHaveValue('My unfinished note.');
  await page.evaluate(()=>window.finishOpen());
  const combined = 'My unfinished note.\n\n' + prompts[1];
  await expect(draft).toHaveValue(combined);
  await page.clock.runFor(30);
  await expect(draft).toBeFocused();
  assert.equal(await draft.evaluate(el=>el.selectionStart), combined.length);
  assert.equal(await page.evaluate(()=>window.saved(null)), prompts[0]);
  assert.deepEqual(await page.evaluate(()=>window.sent), []);
  await draft.focus();await page.clock.runFor(2500);await expect(visibleText).toHaveText(prompts[2]);
  await cards.first().click();
  await expect.poll(()=>page.evaluate(()=>window.opened.at(-1))).toBe('conv_2');
  await page.evaluate(()=>window.finishOpen());
  await expect(draft).toHaveValue(prompts[2]);
  await draft.focus();await page.mouse.move(0,0);

  // A provider outage preserves the useful cards and retries; reduced motion
  // replaces the text without replaying character animation.
  offline=true;
  await page.evaluate(()=>window.dispatchEvent(new Event('breadboard:plan-changed')));
  await expect.poll(()=>requests.length).toBe(4);await expect(visibleText).toHaveText(prompts[2]);
  offline=false;rotation=3;await page.emulateMedia({reducedMotion:'reduce'});
  await page.clock.fastForward(60_001);
  await expect.poll(()=>requests.length).toBe(5);await expect(visibleText).toHaveText(prompts[3]);
  await expect(phase).toHaveAttribute('data-card-suggestion-phase','ready');
  // Hidden tabs pause reads and refresh once visible again.
  await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));});
  await page.clock.fastForward(180_001);assert.equal(requests.length,5);
  await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'));});
  await expect.poll(()=>requests.length).toBe(6);
  await page.evaluate(()=>window.dispatchEvent(new StorageEvent('storage',{key:'breadboard:calendar:changed',newValue:'updated'})));
  await expect.poll(()=>requests.length).toBe(7);

  const initial=requests.length;
  await page.evaluate(()=>window.configure({temporary:true}));await expect(cards).toHaveCount(0);
  await page.clock.runFor(150);assert.equal(requests.length,initial);
  await page.evaluate(()=>window.configure({temporary:false,scope:'public'}));await expect(cards).toHaveCount(0);
  await page.clock.runFor(150);assert.equal(requests.length,initial);
  await page.evaluate(()=>window.configure({scope:'mine'}));await expect(cards).toHaveCount(4);
  await page.evaluate(()=>window.personalize(false));await expect(cards).toHaveCount(0);
  await page.evaluate(()=>window.personalize(true));await expect(cards).toHaveCount(4);

  // A slow old garden read cannot win after the context changes.
  hold=true;release=undefined;
  await page.evaluate(()=>window.configure({gardenSlug:'old-garden'}));await expect.poll(()=>Boolean(release)).toBe(true);
  await expect(cards).toHaveCount(0);
  await expect(cards.filter({hasText:/calendar opening|lab report|transient-response/})).toHaveCount(0);
  hold=false;account=2;
  await page.evaluate(()=>window.configure({gardenSlug:'new-garden'}));release();
  await expect(cards.first()).toContainText('new-garden');
  await expect(cards.filter({hasText:/old-garden|design meeting|lab report|transient-response/})).toHaveCount(0);
  assert.equal(requests.at(-1).gardenSlug,'new-garden');

  // Revoking Recall discards displayed private suggestions before re-reading.
  recall=false;
  await page.evaluate(()=>window.dispatchEvent(new Event('breadboard:recall-settings-changed')));
  await expect(cards.filter({hasText:'transient-response'})).toHaveCount(0);
  assert.equal(requests.at(-1).refresh,true);
  await page.evaluate(()=>window.dispatchEvent(new Event('breadboard:auth-changed')));
  await expect(cards.filter({hasText:'reference angle'})).toHaveCount(0);
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await expect(cards.first()).toBeVisible();
  await page.evaluate(()=>document.documentElement.dataset.theme='dark');
  await page.setViewportSize({width:420,height:800});await expect(cards.first()).toBeVisible();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.locator('main > div').first().screenshot({path:path.join(screenshotDir,'dark-narrow.png')});

  // A browser-home card can arrive while the drawer is already on a chat.
  await page.evaluate(()=>window.pickExternal({text:'Continue the measurement.',conversationId:'conv_browser'}));
  await expect.poll(()=>page.evaluate(()=>window.opened.at(-1))).toBe('conv_browser');
  await page.evaluate(()=>window.finishOpen());
  await expect(draft).toHaveValue('Continue the measurement.');
  // Switching chats before a slower transcript lands cancels the pending paste.
  await page.evaluate(()=>window.pickExternal({text:'For the slow chat.',conversationId:'conv_slow'}));
  await expect.poll(()=>page.evaluate(()=>window.opened.at(-1))).toBe('conv_slow');
  await page.evaluate(()=>{window.openAnother('conv_elsewhere');window.finishOpen();});
  await expect(draft).toHaveValue('');

  // An actual private projection is explanatory, but only its question is
  // pasted. No provider identifier or document text reaches the UI.
  const date=new Date(2026,10,7,10,30);
  const start='2026-11-07T11:30';
  const work=connectedActionEvidence([{source:"gmail",id:"privateProviderId",title:"EE325 lab handout",
    timestamp:new Date(date-300000).toISOString(),excerpt:"Please bring your graph.",
    files:[{name:"Google Drive · lab sheet",text:"Plot the voltage in volts on the vertical axis and include the raw readings."}]}],[
    {id:"calendar:lab",source:"calendar",title:"EE325 circuits lab",summary:"Bring a plot.",timestamp:start,
      calendar:{kind:"event",start,end:"2026-11-07T12:30",status:"upcoming"}},
    {id:"chat:demo",source:"chat",conversationId:"conv_demo",title:"A short cycling video",summary:"Last asked: Help me plan a storyboard.",timestamp:date.toISOString()},
  ],[],new Set(["google-flow"]),date);
  connectedBoard=evidenceRecommendations(work);
  assert.equal(connectedBoard.length,2);
  await page.evaluate(()=>window.configure({gardenSlug:null}));
  await page.clock.runFor(2500);
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toHaveAccessibleDescription(/EE325 circuits lab.*11:30 today/);
  await expect(cards.first()).toContainText("Gmail · Google Drive · Calendar");
  await expect(cards.last()).toContainText("You recently asked about");
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.locator("main > div").first().screenshot({path:path.join(screenshotDir,"connected-narrow.png")});
  await page.evaluate(()=>document.documentElement.dataset.theme="light");
  await page.setViewportSize({width:980,height:720});
  await page.clock.runFor(300);
  await page.locator("main > div").first().screenshot({path:path.join(screenshotDir,"connected.png")});
  await cards.first().click();
  await expect(draft).toHaveValue(connectedBoard[0].prompt);
  assert.deepEqual(await page.evaluate(()=>window.sent),[]);
  assert.doesNotMatch(await page.locator("main").textContent(),/privateProviderId|include the raw readings/);
  hold=true;release=undefined;connectedBoard=[];
  await page.evaluate(()=>window.dispatchEvent(new StorageEvent("storage",{key:"breadboard:recommendations:refresh",newValue:"1"})));
  await expect.poll(()=>Boolean(release)).toBe(true);
  await expect(cards).toHaveCount(0);
  hold=false;release();connectedBoard=undefined;
  // Cold garden load with every provider down: nothing grounded exists, so
  // no cards at all. Temporary mode and disabled personalization never
  // substitute general prompts either.
  greetingHeld=true;greetingRelease=undefined;offline=true;
  await page.goto('http://recommend.test/');
  await page.evaluate(()=>{window.initialGardenSlug='Circuits';});
  await page.addStyleTag({content:css});await page.addScriptTag({content:bundle.outputFiles[0].text});
  await expect.poll(()=>Boolean(greetingRelease)).toBe(true);
  greetingRelease();await page.clock.runFor(3000);await expect(cards).toHaveCount(0);
  for(const temporary of [true,false]){
    await page.evaluate(temporary=>window.configure({temporary}),temporary);
    await page.clock.runFor(3000);await expect(cards).toHaveCount(0);
  }
  await page.evaluate(()=>window.personalize(false));await page.clock.runFor(3000);await expect(cards).toHaveCount(0);
});
