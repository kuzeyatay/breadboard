import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';
import {closeInlineAnswer, openInlineAnswer} from '../src/lib/open-inline-answers.ts';

const root=fileURLToPath(new URL('../',import.meta.url));

test('open Ask here cards form a tree: opening keeps the others, closing takes the cards asked inside', ()=>{
  // a ← b ← d, and a ← c: b and c were asked on a's answer, d on b's.
  const parent={a:'main',b:'answer-a',c:'answer-a',d:'answer-b'};
  const tree={sourceOf:id=>parent[id],answerOf:id=>'answer-'+id};
  let open=[];
  for(const id of ['a','b','c','d']) open=openInlineAnswer(open,{id});
  assert.deepEqual(open.map(card=>card.id),['a','b','c','d'],'opening a sibling keeps the cards already open');
  assert.deepEqual(openInlineAnswer(open,{id:'b',again:true}).map(card=>card.id+(card.again?'!':'')),['a','b!','c','d'],'reopening updates the card in place');
  assert.deepEqual(closeInlineAnswer(open,'b',tree).map(card=>card.id),['a','c'],'closing a card closes the cards asked inside it');
  assert.deepEqual(closeInlineAnswer(open,'c',tree).map(card=>card.id),['a','b','d'],'closing one sibling leaves the other and its children');
  assert.deepEqual(closeInlineAnswer(open,'a',tree),[],'closing the outer card closes all of it');
  assert.equal(closeInlineAnswer(open,'missing',tree),open,'closing a card that is not open changes nothing');
  // A child opened before its parent still closes with it.
  assert.deepEqual(closeInlineAnswer([{id:'d'},{id:'b'}],'b',tree),[],'children close with their parent in any order');
});

test('two Ask here questions on one answer stay open side by side', {timeout:60000}, async t=>{
  const bundle=await build({bundle:true,write:false,outfile:'inline-answer-siblings-fixture.js',platform:'browser',format:'iife',jsx:'automatic',loader:{'.css':'empty'},
    alias:{'@':path.join(root,'src')},logLevel:'silent',stdin:{resolveDir:root,loader:'tsx',contents:`
      import React,{useRef} from 'react';import {createRoot} from 'react-dom/client';
      import {useTextSelectionController} from '@/app/components/use-text-selection-controller';
      import {SelectableAssistantMarkdown} from '@/app/components/chat-text-selection-ui';
      const main='Main answer with first passage here.';
      const outer='Alpha passage starts the story. Beta passage follows it.';
      const selection=(id,sourceMessageId,text,quote)=>{const start=text.indexOf(quote);
        return {id,mode:'inline',sourceMessageId,start,end:start+quote.length,quote};};
      const messages=[
        {id:'q-a',role:'user',content:'What is the first passage?',textSelection:selection('sel-a','main',main,'first passage')},
        {id:'answer-a',role:'assistant',content:outer},
        {id:'q-b',role:'user',content:'Explain alpha',textSelection:selection('sel-b','answer-a',outer,'Alpha passage')},
        {id:'answer-b',role:'assistant',content:'Alpha is the opening of the story.'},
        {id:'q-c',role:'user',content:'Explain beta',textSelection:selection('sel-c','answer-a',outer,'Beta passage')},
        {id:'answer-c',role:'assistant',content:'Beta comes after alpha.'},
      ];
      function App(){
        const composerRef=useRef(null);
        const controls=useTextSelectionController({scope:'siblings-fixture',messages,busy:false,composerRef,
          onAsk:()=>{},onStop:()=>{},onBeginQuestion:()=>{},onOpenChatQuestion:()=>{}});
        return <><main style={{padding:'80px 60px',maxWidth:520}}>
          <SelectableAssistantMarkdown content={main} sourceMessageId='main' annotations={controls.annotations.get('main')||[]}
            onSelection={controls.receiveSelection} onOpenAnnotation={controls.openAnnotation}/>
        </main>{controls.overlays}<textarea ref={composerRef} aria-label='Question'/></>;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    `}});
  const stylesheet=path.join(root,'src/app/globals.css');
  const css=(await postcss([tailwindcss({base:root})]).process(fs.readFileSync(stylesheet,'utf8'),{from:stylesheet})).css;
  const executablePath=[chromium.executablePath(),'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
  const browser=await chromium.launch({executablePath,headless:true});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1400,height:900}});page.setDefaultTimeout(5000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route('http://localhost:53149/**',route=>route.fulfill({contentType:'text/html',body:'<html data-theme="light"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost:53149/');await page.addStyleTag({content:css});await page.addScriptTag({content:bundle.outputFiles[0].text});

  const cards=page.getByRole('dialog',{name:'Answer about highlighted text'});
  const card=text=>cards.filter({hasText:text});
  const openQuestions=async()=>(await cards.evaluateAll(all=>all.filter(card=>getComputedStyle(card).visibility==='visible')
    .map(card=>card.textContent.match(/What is the first passage\?|Explain alpha|Explain beta/)?.[0]))).sort();
  const mark=id=>page.locator(`[data-chat-selection-id="${id}"][data-chat-selection-root="true"]`).first();

  await mark('sel-a').click();
  await card('What is the first passage?').waitFor();
  await card('What is the first passage?').locator('[data-chat-selection-id="sel-b"]').first().click();
  await card('Explain alpha').waitFor();
  await card('What is the first passage?').locator('[data-chat-selection-id="sel-c"]').first().click();
  await card('Explain beta').waitFor();
  await page.waitForFunction(()=>[...document.querySelectorAll('.bb-inline-answer')].filter(card=>getComputedStyle(card).visibility==='visible').length===3);
  assert.deepEqual(await openQuestions(),['Explain alpha','Explain beta','What is the first passage?'],'both questions on the answer stay open');

  // Closing one sibling leaves the other.
  await card('Explain alpha').getByRole('button',{name:'Close answer'}).click();
  await page.waitForFunction(()=>document.querySelectorAll('.bb-inline-answer').length===2);
  assert.deepEqual(await openQuestions(),['Explain beta','What is the first passage?']);

  // Its mark toggles it back open beside the other.
  await card('What is the first passage?').locator('[data-chat-selection-id="sel-b"]').first().click();
  await card('Explain alpha').waitFor();
  assert.equal(await cards.count(),3);

  // Closing the outer card closes the questions asked inside it.
  await card('What is the first passage?').getByRole('button',{name:'Close answer'}).click();
  await page.waitForFunction(()=>document.querySelectorAll('.bb-inline-answer').length===0);
  assert.deepEqual(errors,[]);
});
