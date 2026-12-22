import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {build} from 'esbuild';
import {chromium} from 'playwright';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';

const root=fileURLToPath(new URL('../',import.meta.url));

// The Quartz page hands its card a fresh anchor on every scroll, and other
// hosts may re-render mid-drag. Reading or moving the reply card must not pull
// the card it came from back in front of it.
test('scrolling or dragging a reply card keeps it in front of the card it came from', {timeout:60000}, async t=>{
  const bundle=await build({bundle:true,write:false,outfile:'inline-answer-stacking-fixture.js',platform:'browser',format:'iife',jsx:'automatic',loader:{'.css':'empty'},
    alias:{'@':path.join(root,'src')},logLevel:'silent',stdin:{resolveDir:root,loader:'tsx',contents:`
      import React,{useEffect,useState} from 'react';import {createRoot} from 'react-dom/client';
      import {InlineSelectionAnswerPopover,SelectableAssistantMarkdown} from '@/app/components/chat-text-selection-ui';
      const selections=[0,1].map(i=>({id:'selection-'+i,mode:'inline',sourceMessageId:i?'answer-0':'main',
        start:0,end:('Selected passage '+i+'.').length,quote:'Selected passage '+i+'.'}));
      // Only the earlier card is re-anchored by the host; the reply's anchor stays put.
      const replyAnchor={left:400,right:600,top:300,bottom:320,width:200,height:20};
      const paragraph='Voltage describes the change in potential energy per unit charge. The system includes the charge and its electric field.';
      const answers=[0,1].map(i=>'Selected passage '+(i+1)+'.\\n\\n'+Array.from({length:30},(_,j)=>'Paragraph '+j+'. '+paragraph).join('\\n\\n'));
      function App(){
        const [anchor,setAnchor]=useState({left:350,right:580,top:160,bottom:185,width:230,height:25});
        useEffect(()=>{
          // Same values, new object: what a host re-measuring its anchor hands over.
          const refresh=()=>{window.anchorRefreshes=(window.anchorRefreshes??0)+1;setAnchor(current=>({...current}));};
          window.addEventListener('scroll',refresh,true);window.addEventListener('pointermove',refresh,true);
          return ()=>{window.removeEventListener('scroll',refresh,true);window.removeEventListener('pointermove',refresh,true);};
        },[]);
        return <><main className='bb-chat-scroller' style={{height:900,overflow:'auto',padding:'140px 350px 100px'}}>
            <SelectableAssistantMarkdown content='Selected passage 0.' sourceMessageId='main' annotations={[{...selections[0],kind:'answer'}]} onSelection={()=>{}} onOpenAnnotation={()=>{}}/>
          </main>
          {selections.map((selection,i)=><InlineSelectionAnswerPopover key={selection.id} anchor={i?replyAnchor:anchor} selection={selection}
            question={['Explain the circuit','Why the whole system?'][i]}
            answer={answers[i]} answerMessageId={'answer-'+i} pending={false}
            annotations={i?[]:[{...selections[1],kind:'answer'}]} onSelection={()=>{}} onOpenAnnotation={()=>{}}
            onClose={()=>{}} onDelete={()=>{}} onAskAgain={()=>{}}/>)}
        </>;
      }createRoot(document.getElementById('root')).render(<App/>);
    `}});
  const stylesheet=path.join(root,'src/app/globals.css');
  const css=(await postcss([tailwindcss({base:root})]).process(fs.readFileSync(stylesheet,'utf8'),{from:stylesheet})).css;
  const executablePath=[chromium.executablePath(),'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(fs.existsSync);
  const browser=await chromium.launch({executablePath,headless:true});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1705,height:975}});page.setDefaultTimeout(5000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route('http://localhost:53147/**',route=>route.fulfill({contentType:'text/html',body:'<html data-theme="light"><body><div id="root"></div></body></html>'}));
  await page.goto('http://localhost:53147/');await page.addStyleTag({content:css});await page.addScriptTag({content:bundle.outputFiles[0].text});
  const cards=page.getByRole('dialog',{name:'Answer about highlighted text'});
  await page.waitForFunction(()=>{const cards=[...document.querySelectorAll('.bb-inline-answer')];
    return cards.length===2&&cards.every(card=>getComputedStyle(card).visibility==='visible');});
  const layers=()=>cards.evaluateAll(cards=>cards.map(card=>Number(getComputedStyle(card).zIndex)));
  const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const replyInFront=async message=>{await settle();const [parent,reply]=await layers();assert.ok(reply>parent,message+' (z-index '+parent+' vs '+reply+')');};

  await replyInFront('a newly opened reply card opens in front');

  // Read the reply: wheel inside it, then scroll it directly.
  const reply=await cards.nth(1).boundingBox();
  await page.mouse.move(reply.x+reply.width/2,reply.y+reply.height/2);
  for(let step=0;step<6;step++){await page.mouse.wheel(0,120);await settle();}
  assert.ok(await cards.nth(1).evaluate(card=>card.scrollTop)>0,'the reply card scrolled');
  assert.ok(await page.evaluate(()=>window.anchorRefreshes)>0,'the host re-anchored the earlier card while the reply scrolled');
  await replyInFront('scrolling the reply card keeps it in front');

  // Drag the reply card by its handle; the host re-anchors on every pointer move.
  const handle=await cards.nth(1).getByRole('button',{name:'Move answer',exact:true}).boundingBox();
  const refreshesBeforeDrag=await page.evaluate(()=>window.anchorRefreshes);
  await page.mouse.move(handle.x+handle.width/2,handle.y+handle.height/2);await page.mouse.down();
  await replyInFront('grabbing the reply card keeps it in front');
  await page.mouse.move(handle.x+handle.width/2-120,handle.y+handle.height/2+60,{steps:10});await settle();
  assert.ok(await page.evaluate(()=>window.anchorRefreshes)>refreshesBeforeDrag,'the host re-anchored the earlier card during the drag');
  await replyInFront('dragging the reply card keeps it in front');
  await page.mouse.up();
  await replyInFront('dropping the reply card keeps it in front');

  // Clicking the earlier card still brings it forward, and it stays there
  // while the host keeps re-anchoring it.
  const parentPoint=await cards.nth(0).evaluate(card=>{
    const r=card.getBoundingClientRect();
    for(let y=r.top+8;y<r.bottom;y+=8)for(let x=r.left+8;x<r.right;x+=8){
      const hit=document.elementFromPoint(x,y);if(hit&&hit.closest('.bb-inline-answer')===card)return {x,y};
    }
    return null;
  });
  assert.ok(parentPoint,'part of the earlier card is visible');
  await page.mouse.click(parentPoint.x,parentPoint.y);await page.mouse.move(parentPoint.x+30,parentPoint.y+30,{steps:5});await settle();
  const [parentLayer,replyLayer]=await layers();
  assert.ok(parentLayer>replyLayer,'clicking the earlier card brings it forward');
  assert.deepEqual(errors,[]);
});
