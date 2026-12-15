import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { fixtureFonts } from './helpers/bundle-browser-script.mjs';
import { chromium } from 'playwright';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';

const root = path.resolve(import.meta.dirname, '..');

test('artifact browser filters, sorts, keeps chat widgets, attaches and fits narrow screens', { timeout: 60_000 }, async () => {
  const bundle = await build({ stdin: { resolveDir: root, loader: 'tsx', contents: `
    import React,{useState} from 'react';import{createRoot}from'react-dom/client';
    import Archive from './src/app/components/hermes/artifact-panel';
    function App(){const [attached,setAttached]=useState(new Set());return <Archive compact hideHeader gardenSlug="demo" sourceSurface="garden_chat" attachedArtifactIds={attached} onToggleArtifactAttachment={async item=>{window.attachCalls=(window.attachCalls||0)+1;setAttached(current=>{const next=new Set(current);if(!next.delete(item.id))next.add(item.id);return next;});}}/>;}
    createRoot(document.getElementById('root')).render(<App/>);
  ` }, outfile: 'fixture.js', loader: fixtureFonts, bundle: true, write: false, platform: 'browser', format: 'iife', jsx: 'automatic', alias: { '@': path.join(root, 'src') }, plugins: [{ name: 'viewer-boundaries', setup(builder) {
    builder.onResolve({ filter: /^\.\/artifact-(viewer|image-studio|video-studio)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ loader: 'tsx', resolveDir: root, contents: args.path.endsWith('viewer') ? `
      import React from 'react';
      import {createPortal} from 'react-dom';
      import {useArtifactDockHost} from './src/app/components/hermes/artifact-dock-host';
      export default function Viewer({artifact,onClose}){
        const host=useArtifactDockHost();
        return artifact && host ? createPortal(<button onClick={onClose}>Close viewer for {artifact.title}</button>,host) : null;
      }
      export const ARTIFACT_BROWSER_EVENT='artifact-browser',ARTIFACT_AI_EDIT_EVENT='artifact-edit',GARDEN_DOCUMENTS_CHANGED_EVENT='garden-changed';
      export const artifactDescription=item=>item.kind,artifactPdfHref=item=>item.kind==='pdf'?'/artifacts/'+item.id+'/pdf?conversationId='+item.conversationId+'&version='+item.version:null,artifactVideoHref=()=>null,artifactUrl=item=>'/thumb/'+item.id;
      export const deleteArtifactRequest=async()=>{},highlightArtifactRequest=async()=>{};
      export function ArtifactFileIcon(){return <svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z M14 3v5h4 M9 12h6 M9 16h6"/></svg>}
      export const ArtifactArchiveIcon=ArtifactFileIcon, useFileExplorerAvailable=()=>false;
    ` : 'export default function Studio(){return null;}' }));
  } }] });
  const utilityCss = await postcss([tailwind()]).process('@import "tailwindcss" source(none); @source "../src/app/components/hermes/artifact-panel.tsx"; @source "../src/app/components/hermes/artifact-card-content.tsx"; @source "../src/app/components/attachment-preview-dialog.tsx"; @source "../src/app/components/link-context-menu.tsx";', { from: path.join(root, 'tests/archive-fixture.css') });
  const css = utilityCss.css + bundle.outputFiles.find(file => file.path.endsWith('.css')).text;
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js')).text;
  const common = { conversationId:'chat-1',gardenId:'demo',status:'ready',version:1,downloadAvailable:true,previewAvailable:true,metadata:{},updatedAt:'2026-09-12T12:00:00Z',highlight:null };
  const items = [
    {...common,id:'web',title:'Energy dashboard',filename:'energy-dashboard.html',kind:'html',renderer:'html-file'},
    {...common,id:'paper',title:'Research notes — thermal systems and energy transfer',filename:'thermal-research.pdf',kind:'pdf',renderer:'pdf'},
    {...common,id:'image',title:'Autumn in the garden',filename:'garden-study.png',kind:'image',renderer:'image-file'},
    {...common,id:'model',title:'Heat transfer explorer',filename:'heat-transfer.html',kind:'html',renderer:'interactive-visualizer'},
    {...common,id:'sheet',title:'Experiment results',filename:'results.csv',kind:'data',renderer:'csv'},
  ];
  const executablePath = [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,chromium.executablePath(),'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&fs.existsSync(p));
  const browser = await chromium.launch({ executablePath,headless:true });
  try {
    const page = await browser.newPage({viewport:{width:420,height:850}});
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    let learnRequests=0;
    await page.context().route('http://localhost:53148/**',route=>{
      const url=new URL(route.request().url());
      if(url.pathname==='/fixture.js')return route.fulfill({ contentType:'text/javascript; charset=utf-8',body:js });
      if(url.pathname==='/artifacts/paper/pdf')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<main>Full PDF viewer</main>'});
      if(url.pathname==='/api/hermes/artifacts'){
        assert.equal(url.searchParams.get('presentation'),'archive');
        return route.fulfill({json:{artifacts:items}});
      }
      if(url.pathname==='/api/gardens/demo/learn/artifacts'){
        learnRequests++;
        return route.fulfill({status:409,json:{error:'Learn is currently running.'}});
      }
      if(url.pathname.startsWith('/thumb/'))return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="120"><rect width="100" height="120" fill="#dce9d6"/><path d="M0 95 42 30 70 75 100 40V120H0" fill="#56785a"/><circle cx="75" cy="25" r="14" fill="#eab26f"/></svg>'});
      return route.fulfill({contentType:'text/html; charset=utf-8',body:`<style>:root{--paper-surface:#fafbf9;--paper-strong:#edf1e9;--paper-raised:#fff;--line:#dde3d8;--line-strong:#bec8b7;--ink:#343c31;--ink-heading:#293824;--ink-muted:#737f6c;--botanical:#48663a}*{box-sizing:border-box}body{margin:0;font-family:Arial,sans-serif}#root{height:100dvh}${css}</style><div id="root"></div><script src="/fixture.js"></script>`});
    });
    await page.goto('http://localhost:53148/');
    const cards=page.locator('.bb-neu-artifact-card');
    const card=title=>cards.filter({has:page.getByTitle(title,{exact:true})});
    await card('Energy dashboard').waitFor();
    assert.equal(await cards.count(),5);
    assert.equal(await cards.locator('.bb-neu-artifact-preview-tilted').count(),5);
    const pdfTitle='Research notes — thermal systems and energy transfer';
    const pdfTrigger=page.getByTitle('Open '+pdfTitle,{exact:true});
    const pdfHref='/artifacts/paper/pdf?conversationId=chat-1&version=1';
    const originalUrl=page.url();
    await pdfTrigger.click();
    assert.equal(page.url(),originalUrl,'opening a PDF must preserve the artifact archive');
    assert.equal(await page.getByRole('dialog').count(),0,'a PDF opens in the side viewer, not a popup');
    const openPdf=page.getByTitle('Close '+pdfTitle,{exact:true});
    assert.equal(await openPdf.getAttribute('aria-pressed'),'true');
    const closeViewer=page.getByRole('button',{name:'Close viewer for '+pdfTitle,exact:true});
    await closeViewer.click();
    await closeViewer.waitFor({state:'detached'});
    assert.equal(await pdfTrigger.getAttribute('aria-pressed'),'false');
    await pdfTrigger.click({button:'right'});
    assert.equal(await page.getByRole('dialog').count(),0,'right click must not open the preview');
    const newTab=page.getByRole('menuitem',{name:'Open PDF in new tab',exact:true});
    assert.equal(await newTab.getAttribute('href'),pdfHref);
    const popupPromise=page.waitForEvent('popup');
    await newTab.click();
    const popup=await popupPromise;
    await popup.waitForURL('**/artifacts/paper/pdf?conversationId=chat-1&version=1');
    await popup.close();
    await pdfTrigger.click({button:'right'});
    await page.evaluate(()=>{window.openCalls=[];window.open=(...args)=>{window.openCalls.push(args);return null;};});
    await page.getByRole('menuitem',{name:'Open PDF in new window',exact:true}).click();
    assert.deepEqual(await page.evaluate(()=>window.openCalls),[[new URL(pdfHref,originalUrl).href,'_blank','popup,noopener,noreferrer']]);
    assert.equal(page.url(),originalUrl);
    await page.getByRole('button',{name:'Web & interactive',exact:true}).click();
    assert.equal(await cards.count(),2);
    await page.getByRole('searchbox').fill('heat html');
    assert.equal(await cards.count(),1);
    const color=()=>card('Heat transfer explorer').getByRole('button',{name:'Artifact color; click twice to select for chat',exact:true});
    await color().dblclick();
    await card('Heat transfer explorer').getByRole('button',{name:'Artifact color; selected for chat',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>window.attachCalls),1);
    await card('Heat transfer explorer').getByRole('button',{name:'Artifact color; selected for chat',exact:true}).dblclick();
    await color().waitFor();
    assert.equal(await page.evaluate(()=>window.attachCalls),2);
    assert.equal(await page.getByRole('button',{name:/ (to|from) Learn$/}).count(),0);
    assert.equal(learnRequests,0,'the archive must not depend on Learn availability');
    await page.getByRole('searchbox').fill('missing');
    await page.getByRole('button',{name:'Clear filters',exact:true}).click();
    assert.equal(await cards.count(),5);
    await page.getByRole('combobox',{name:'Sort artifacts'}).selectOption('name');
    assert.match(await cards.first().innerText(),/Autumn in the garden/);
    await page.screenshot({path:path.join(root,'.tmp-artifact-browser-light.png')});
    await page.evaluate(()=>document.documentElement.style.cssText='--paper-surface:#20261e;--paper-strong:#2b3527;--paper-raised:#262e23;--line:#3b4536;--line-strong:#535e4c;--ink:#d5ddcf;--ink-heading:#e6ecdf;--ink-muted:#a0ad98;--botanical:#b5ce9f');
    await page.screenshot({path:path.join(root,'.tmp-artifact-browser-dark.png')});
    await page.setViewportSize({width:280,height:700});
    assert.ok(await page.getByRole('region',{name:'Artifacts',exact:true}).evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await card('Energy dashboard').getByRole('button',{name:'Artifact color; click twice to select for chat',exact:true}).dblclick();
    await card('Energy dashboard').getByRole('button',{name:'Artifact color; selected for chat',exact:true}).waitFor();
    await page.screenshot({path:path.join(root,'.tmp-artifact-browser-narrow.png')});
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
});
