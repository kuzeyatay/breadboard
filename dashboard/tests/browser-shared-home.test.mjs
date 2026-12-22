import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium } from 'playwright';

// Isolate pane behavior and counters. The production route supplies its own
// DashboardPageShell. Only the packaged test can capture the complete window.
async function browserHome(t, { combined = false } = {}) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bundle = await esbuild.build({
    stdin: {resolveDir:root,loader:'tsx',contents:`
      import React from 'react';
      import {flushSync} from 'react-dom';
      window.flushSync = flushSync;
      window.draws = 0;
      import {createRoot} from 'react-dom/client';
      import BrowserClient from './src/app/browser/browser-client';
      createRoot(document.getElementById('root')).render(<BrowserClient showFlowers={false} restoreOwnerKey="fixture"
        initialGreetingSignals={{gardenCount:0,recentGardens:[],recentChats:[],promptsToday:0,daysSinceJoined:0}}
        home={${combined} ? <div data-home="combined">Combined home</div> : undefined} />);
    `},
    outfile:'ui.js',bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"','process.env':'{}'},
    plugins:[{name:'fixture-heavy-panels',setup(build){
      build.onResolve({filter:/(?:dashboard-agent-terminal|settings-dialog|use-chat-greeting)$/},args=>
        combined && args.path.endsWith('use-chat-greeting') ? undefined : {path:args.path,namespace:'fixture'});
      build.onLoad({filter:/.*/,namespace:'fixture'},args=>({contents:args.path.endsWith('use-chat-greeting') ? 'export const useChatGreeting=()=>{window.draws++; return {greeting:{lead:"Hello",name:"Robin",question:"What is next?"},suggestions:[],suggestionScopeKey:"test"}}' : 'export default function Panel(){return null}',loader:'js'}));
    }}],
  });
  const calls = [];
  const server = http.createServer((req,res) => {
    if(req.url === '/style.css'){res.setHeader('content-type','text/css');res.end(fs.readFileSync(new URL('../src/app/globals.css',import.meta.url),'utf8').replace(/^@import[^;]+;/gm,'') + bundle.outputFiles.find(f=>f.path.endsWith('.css')).text);return;}
    if(req.url === '/ui.js'){res.setHeader('content-type','text/javascript');res.end(bundle.outputFiles.find(f=>f.path.endsWith('.js')).text);return;}
    if(req.url === '/api/browser/spotify/events'){res.writeHead(200,{'content-type':'text/event-stream'});res.write(': ready\n\n');return;}
    if(req.url.startsWith('/api/')){
      calls.push({url:req.url,method:req.method});res.setHeader('content-type','application/json');
      if (req.url.startsWith('/api/profile/shortcut-order?')) return res.end('{"order":[]}');
      if (req.url.startsWith('/api/profile/shortcut-edits?')) return res.end('{"edits":[]}');
      res.end(JSON.stringify(req.url === '/api/browser/spotify' ? {connected:true,engine:{ready:true,status:'ready'},playback:null,history:[]} : req.url.includes('/engine') ? {ready:true,status:'ready'} : {calendars:[],items:[]}));return;
    }
    res.setHeader('content-type','text/html');res.end('<!doctype html><html data-breadboard-desktop="true"><head><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/ui.js"></script></body></html>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const executablePath=['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(fs.existsSync);
  const browser = await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  t.after(()=>browser.close());
  const page = await browser.newPage();
  const errors=[];page.setDefaultTimeout(5000);page.on('pageerror',error=>{errors.push(error.message);console.error(error.stack)});
  await page.addInitScript(() => {
    const listeners=new Set();
    window.publish=()=>{for(const l of listeners)l(window.state)};
    window.commands=[];
    const makeTab=id=>({id,generation:1,title:'Browser '+id,url:'',loading:false,browser:{uiKey:'stable-'+id,uiVisited:true,address:'',pageReady:false,terminalOpen:false}});
    window.state={enabled:true,persistentShell:true,selfId:1,activeId:1,presentedId:1,presentationRevision:1,presentationStatus:'presented',tabs:[makeTab(1),makeTab(2)],extensions:[]};
    window.breadboardDesktop={
      getTabsState:async()=>window.state,onTabsState:l=>{listeners.add(l);return()=>listeners.delete(l)},
      tabs:async command=>{window.commands.push(command);return true},getBrowserBookmarks:async()=>[],getBrowserShortcuts:async()=>[],getBrowserRecentSearches:async()=>[],
      setBrowserBookmarks:async()=>true,setBrowserShortcuts:async()=>true,setBrowserRecentSearches:async()=>true,
      getBrowserDownloads:async()=>({items:[],error:null}),getBrowserHistory:async()=>({items:[],error:null}),
      onBrowserHistoryChanged:()=>()=>{},onBrowserDownloads:()=>()=>{},
    };
    window.select=(id,pending=false)=>{window.state={...window.state,activeId:id,selfId:id,presentedId:pending?window.state.presentedId:id,presentationStatus:pending?'pending':'presented',presentationRevision:window.state.presentationRevision+1};for(const l of listeners)l(window.state)};
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/browser`, {waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-browser-content-id="1"]');
  return { page, calls, errors };
}

test('shared browser home preserves drafts and playback leases while following native selection', {timeout:45000}, async t => {
  const { page, calls, errors } = await browserHome(t);
  const first=page.locator('[data-browser-content-id="1"]');
  const second=page.locator('[data-browser-content-id="2"]');
  await first.getByRole('button',{name:'Add shortcut',exact:true}).click();
  await first.getByPlaceholder('Figma',{exact:true}).fill('Unfinished shortcut');
  await first.getByPlaceholder('figma.com',{exact:true}).fill('example.org/draft');
  await page.waitForFunction(()=>document.querySelector('[data-browser-content-id="1"] .browser-spotify-dock'));
  await page.evaluate(()=>window.select(2));
  await second.waitFor({state:'visible'});
  assert.equal(await first.locator('dialog').evaluate(e=>e.open),false,'a hidden tab cannot leave a modal over another tab');
  await page.evaluate(()=>window.select(1));
  await first.getByRole('button',{name:'Add shortcut',exact:true}).click();
  assert.equal(await first.getByPlaceholder('Figma',{exact:true}).inputValue(),'Unfinished shortcut');
  assert.equal(await first.getByPlaceholder('figma.com',{exact:true}).inputValue(),'example.org/draft');
  await first.getByRole('button',{name:'Close shortcut editor'}).click();
  await first.getByRole('button',{name:'Add shortcut',exact:true}).click();
  assert.equal(await first.getByPlaceholder('Figma',{exact:true}).inputValue(),'','explicitly closing discards the draft');
  assert.equal(await first.getByPlaceholder('figma.com',{exact:true}).inputValue(),'');
  await first.getByRole('button',{name:'Close shortcut editor'}).click();
  await page.evaluate(()=>window.select(2,true));
  assert.equal(await first.isVisible(),false,'cold handoffs hide the outgoing home with its native page');
  assert.equal(await second.isVisible(),true,'shared content follows the immediate native selection');
  await page.evaluate(()=>window.select(2));
  assert.equal(await second.isVisible(),true);
  assert.ok(calls.some(c=>c.method==='POST' && c.url.includes('/engine')), 'the test established a playback lease');
  await page.evaluate(()=>window.select(3));
  // Let in-flight UI requests finish, then span the eight-second polling cycle.
  await page.waitForTimeout(250);
  const statusCalls=calls.filter(c=>c.url==='/api/browser/spotify' && c.method==='GET').length;
  const leases=calls.filter(c=>c.url.includes('/engine') && c.method==='POST').length;
  await page.waitForTimeout(8250);
  // Lease renewal runs independently on a twenty-second interval. Wait for
  // that request rather than assuming it uses the eight-second status poll.
  if(calls.filter(c=>c.url.includes('/engine') && c.method==='POST').length===leases) {
    await page.waitForResponse(response=>response.url().includes('/engine') && response.request().method()==='POST', {timeout:25000});
  }
  assert.equal(calls.filter(c=>c.url==='/api/browser/spotify' && c.method==='GET').length,statusCalls,'hidden widgets pause optional status polling');
  assert.ok(calls.filter(c=>c.url.includes('/engine') && c.method==='POST').length>leases,'playback leases keep renewing while hidden');
  assert.equal(calls.filter(c=>c.method==='DELETE' && c.url.includes('/engine')).length,0,'switching does not release playback leases');
  assert.deepEqual(errors,[]);
});

test('combined homes and the sites they open do not refresh fallback starter cards', async t => {
  const { page, errors } = await browserHome(t, { combined: true });
  await page.waitForSelector('[data-home="combined"]');
  const requests = await page.evaluate(async () => {
    const fetch = window.fetch;
    const reads = [];
    window.fetch = (...args) => {
      if (String(args[0]).startsWith('/api/recommendations')) reads.push(args[0]);
      return fetch(...args);
    };
    window.dispatchEvent(new Event('breadboard:plan-changed'));
    const state = structuredClone(window.state);
    state.tabs[0].browser.address = 'https://site.test';
    window.state = state;
    window.flushSync(() => window.publish());
    window.dispatchEvent(new Event('breadboard:calendar:changed'));
    await new Promise(requestAnimationFrame);
    return reads;
  });
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
});

test('updates in a shared browser window render only affected panes', {timeout: 60000}, async t => {
  const { page, errors } = await browserHome(t);
  const benchmark = Boolean(process.env.BREADBOARD_TEST_BROWSER_PANES);
  const size = Number(process.env.BREADBOARD_TEST_BROWSER_PANES ?? 10);
  assert([1, 10, 50].includes(size));
  const repeats = benchmark ? 7 : 1;
  const stats = await page.evaluate(({ size, repeats }) => {
    const site = id => ({
      id, title: 'Browser ' + id, generation: 1, loading: false, url: '/browser',
      browser: { uiKey: 'site-' + id, address: 'https://site.test/' + id, uiVisited: true,
        terminalOpen: false, pageReady: true, terminalWidth: 640, canGoBack: true, canGoForward: false },
    });
    function update(fields) {
      window.state = structuredClone({ ...window.state, ...fields });
      window.flushSync(() => window.publish());
    }
    const tabs = Array.from({length: size}, (_, i) => site(i+1));
    update({ activeId: 1, selfId: 1, presentedId: 1, tabs });
    const data = [];
    for (let run = 0; run < repeats + 1; run++) {
      const row = {};
      for (const kind of ['unrelated', 'switch']) {
        window.draws = 0;
        const start = performance.now();
        for (let i=0; i<50; i++) {
          const id = (i+1) % size + 1;
          update(kind === 'unrelated' ? { windowAttended: i % 2 === 0 }
            : { activeId: id, selfId: id, presentedId: id, presentationRevision: window.state.presentationRevision + 1 });
        }
        row[kind] = { calls: window.draws, ms: performance.now() - start };
      }
      if (run) data.push(row);
    }
    return data;
  }, {size, repeats});
  if (benchmark) console.log('Pane work', JSON.stringify({size, stats}));
  // Count renders through the greeting stub, including follow-up state
  // updates. Unrelated broadcasts should not render every visited pane.
  for (const row of stats) {
    assert(row.unrelated.calls < 10, JSON.stringify(row));
    assert(row.switch.calls >= 50 && row.switch.calls <= 200, JSON.stringify(row));
  }
  const devtools = benchmark ? await page.context().newCDPSession(page) : null;
  async function heap() {
    if (!devtools) return 0;
    await devtools.send("HeapProfiler.collectGarbage");
    return (await devtools.send("Runtime.getHeapUsage")).usedSize;
  }
  await page.waitForTimeout(100);
  const initial = await heap();
  const wallpaper = await page.evaluate(() => {
    const key = "breadboard:page-appearance:fixture:browser";
    const original = Storage.prototype.getItem;
    let reads = 0;
    Storage.prototype.getItem = function(name) {
      if (key === name) reads++;
      return original.call(this, name);
    };
    try {
      const src = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><!--' + 'x'.repeat(192 * 1024) + '--><rect width="1" height="1" fill="#227799"/></svg>');
      localStorage.setItem(key, JSON.stringify({ backgrounds: { light: src, dark: src } }));
      window.flushSync(() => window.dispatchEvent(new Event('breadboard:page-appearance-change')));
      const painted = [...document.querySelectorAll('[data-browser-content-id] main')].filter(el =>
        el.style.getPropertyValue('--browser-wallpaper-image').includes(src)).length;
      const changed = reads;
      reads = 0;
      const start = performance.now();
      window.dispatchEvent(new Event("focus"));
      return { changed, focus: reads, painted, focusMs: performance.now() - start };
    } finally { Storage.prototype.getItem = original; }
  });
  await page.waitForTimeout(100);
  const retained = await heap() - initial;
  if (benchmark) console.log("Wallpaper work", JSON.stringify({size, wallpaper, retained}));
  assert.equal(wallpaper.painted, size);
  assert(wallpaper.changed <= 3 && wallpaper.focus <= 2, JSON.stringify(wallpaper));
  if (size > 1) {
    const pane = page.locator('[data-browser-content-id="2"]');
    // Change a background page, then make it the unfocused split partner.
    await page.evaluate(() => {
      const state = structuredClone(window.state);
      state.tabs[1].generation++;
      state.tabs[1].browser.private = true;
      window.state = state;
      window.flushSync(() => window.publish());
    });
    assert.equal(await pane.locator('[aria-label="Open Crumbs"]').count(), 0);
    const revision = await page.evaluate(() => {
      const state = structuredClone(window.state);
      state.tabs[1].browser.private = false;
      state.tabs[0].groupId = state.tabs[1].groupId = "pair";
      state.groups = [{id: "pair", split: true}];
      state.presentationRevision++;
      window.state = state;
      window.flushSync(() => window.publish());
      return state.presentationRevision;
    });
    assert(await pane.isVisible());
    await pane.getByRole('button', {name:'Open Crumbs'}).click();
    const command = await page.evaluate(() => window.commands.findLast(c => c.type === "browser-organization"));
    assert.equal(command.targetTabId, 2);
    assert.equal(command.generation, 2);
    assert.equal(command.presentationRevision, revision);
    await page.evaluate(() => {
      window.state = { ...window.state, browserPreferences: { organizationSidebarEnabled: false } };
      window.flushSync(() => window.publish());
    });
    assert.equal(await page.locator('[aria-label="Open Crumbs"]').count(), 0);
  }
  assert.deepEqual(errors, []);
});
