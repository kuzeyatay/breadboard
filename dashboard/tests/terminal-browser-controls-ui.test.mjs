import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import postcss from 'postcss';
import tailwind from '@tailwindcss/postcss';
import {chromium,expect} from '@playwright/test';

const root=path.resolve(import.meta.dirname,'..');
const bundle=await build({
  stdin:{resolveDir:root,loader:'tsx',contents:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import NavBar from './src/app/components/navbar';
    import TerminalControls from './src/app/new-tab/terminal-browser-controls';
    import KnowledgePage from './src/app/knowledge/page';
    import BrowserNavigation from './src/app/browser/browser-navigation';
    import GardenReaderPath from './src/app/garden/garden-reader-path';
    import {PathnameContext,SearchParamsContext} from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
    async function render() {
      const content = location.pathname === '/knowledge'
        ? await KnowledgePage({searchParams: Promise.resolve({})})
      : location.pathname==='/browser'
      ? <BrowserNavigation showFlowers={false} restoreOwnerKey="fixture" onPanel={()=>{}}/>
      : location.pathname==='/garden/math-1'
      ? <header className="breadboard-flower-navbar flex"><GardenReaderPath slug="math-1" name="Math 1"/></header>
      : <NavBar email="fixture" showFlowers={false} showActions={false} trailingActions={<TerminalControls ownerKey="fixture"/>}/>;
      createRoot(document.getElementById('root')).render(<PathnameContext.Provider value={location.pathname}>
        <SearchParamsContext.Provider value={new URLSearchParams(location.search)}>{content}</SearchParamsContext.Provider>
      </PathnameContext.Provider>);
    }
    void render();
  `},
  bundle:true,write:false,outfile:'fixture.js',platform:'browser',format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},
  plugins:[{name:'unrelated-navbar-services',setup(b){
    b.onResolve({filter:/^(next-auth\/next|@\/lib\/auth-options|@\/lib\/profile\/navbar-shortcuts-store\.ts)$/},({path})=>({path,namespace:'knowledge-page'}));
    b.onLoad({filter:/.*/,namespace:'knowledge-page'},()=>({contents:`export const getServerSession = async () => ({user:{id:"1",email:"fixture"}});
      export const authOptions = {}; export const getNavbarFlowers = () => false;`}));
    b.onResolve({filter:/\/brain-map-panel$/},()=>({path:'empty',namespace:'fixture'}));
    b.onResolve({filter:/(?:navbar-flower-wind|work-timer-shortcut|voice-shortcut)$/},()=>({path:'empty',namespace:'fixture'}));
    b.onResolve({filter:/navigation-link$|^next\/link$/},()=>({path:'link',namespace:'fixture'}));
    b.onLoad({filter:/.*/,namespace:'fixture'},({path:name})=>({resolveDir:root,loader:'jsx',contents:name==='link'
      ? `import React from 'react';export default function Link({newTab,label,...props}){return <a {...props}/>}`
      : 'export default function Empty(){return null}'}));
  }}],
});
const globalPath=path.join(root,'src/app/globals.css');
const globals=await postcss([tailwind({base:root})]).process(fs.readFileSync(globalPath,'utf8'),{from:globalPath});
const js=bundle.outputFiles.find(f=>f.path.endsWith('.js')).text;
const css=globals.css+'\n'+bundle.outputFiles.find(f=>f.path.endsWith('.css')).text;

test('Terminal matches the browser toolbar and supports path, history, website and library navigation', {timeout:60000},async()=>{
  const server=http.createServer((req,res)=>{
    if(req.url==='/fixture.js'){res.setHeader('content-type','text/javascript');res.end(js);return;}
    if(req.url==='/fixture.css'){res.setHeader('content-type','text/css');res.end(css);return;}
    if(req.url==='/api/clusters'){res.setHeader('content-type','application/json');res.end(JSON.stringify({clusters:[{name:'Renamed garden',slug:'math-1'},{name:'Physics',slug:'physics'}]}));return;}
    if(req.url==='/api/documents?clusterSlug=math-1'){res.setHeader('content-type','application/json');res.end(JSON.stringify({documents:[{title:'Linear algebra',slug:'algebra',relPath:'topics/algebra.md'}]}));return;}
    if(req.url.startsWith('/api/')||req.url.startsWith('/favicon')){res.setHeader('content-type','application/json');res.end('{}');return;}
    res.setHeader('content-type','text/html');res.end('<!doctype html><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script src="/fixture.js"></script>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try{
    const page=await browser.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror',error=>console.error(error.message));
    await page.addInitScript(()=>{
      window.commands=[];
      window.visits=[
        {url:'https://example.com/visited?source=fixture#part',title:'Visited fixture',visitedAt:Date.now()},
        {url:'https://www.google.com/search?q=visited+query&start=10',title:'Visited search result',visitedAt:Date.now()-1000},
      ];
      window.recentSearches=['fixture search','visited query'];
      window.bookmarks=[{url:'https://example.com/',title:'Saved fixture',iconUrl:'data:image/png;base64,iVBORw0KGgo='}];
      window.breadboardDesktop={
        getTabsState:async()=>({enabled:true,selfId:1,activeId:1,presentationRevision:1,extensions:[],tabs:[{
          id:1,generation:1,url:location.href,
          browser:location.pathname==='/browser' ? {canGoBack:true,backToTerminal:location.search==='?fromTerminal'} : undefined,
        }]}),
        onTabsState:()=>()=>{},tabs:async command=>{window.commands.push(command);return true;},
        getBrowserBookmarks:async()=>window.bookmarks,setBrowserBookmarks:async(_owner,items)=>{window.bookmarks=items;return true;},
        getBrowserRecentSearches:async()=>window.recentSearches,setBrowserRecentSearches:async(_owner,items)=>{window.recentSearches=items;return true;},
        getBrowserHistory:async()=>({items:window.visits,error:null}),browserHistoryCommand:async command=>{
          window.visits=command.type==='clear'?[]:window.visits.filter(item=>item.url!==command.url);return true;
        },onBrowserHistoryChanged:()=>()=>{},
        getBrowserDownloads:async()=>({items:[],error:null}),browserDownloadCommand:async()=>({ok:true}),
      };
    });
    // A direct visit uses BackLink until the tab has a history entry.
    await page.goto(origin+'/knowledge');
    const fallback=page.getByRole('link',{name:'Back to home'});
    const historyBack=page.getByRole('button',{name:'Back',exact:true});
    await expect(fallback.locator('svg.lucide-chevron-left')).toBeVisible();
    const fallbackBox=await fallback.boundingBox();
    await page.evaluate(()=>history.pushState({},'','?scope=organization'));
    await expect(historyBack.locator('svg.lucide-chevron-left')).toBeVisible();
    assert.deepEqual(await historyBack.boundingBox(),fallbackBox);
    await historyBack.click();
    await expect(fallback.locator('svg.lucide-chevron-left')).toBeVisible();

    await page.goto(origin+'/browser?fromTerminal');
    const backToTerminal=page.getByRole('button',{name:'Back to Terminal'});
    await expect(backToTerminal.locator('svg.lucide-chevron-left')).toBeVisible();
    await backToTerminal.click();
    assert.equal(await page.evaluate(()=>commands.at(-1).type),'back');

    for(const width of [1920,1440,390]){
      await page.setViewportSize({width,height:900});
      const addresses=[];
      const appBars=[];
      for(const route of ['/browser','/knowledge','/terminal']){
        await page.goto(origin+route);
        await expect(historyBack.locator('svg.lucide-chevron-left')).toBeVisible();
        const downloads=page.getByRole('button',{name:'Downloads',exact:true});
        const menu=page.getByRole('button',{name:'Browser menu',exact:true});
        const settings=page.getByLabel('Settings',{exact:true});
        await expect(downloads).toBeVisible();await expect(menu).toBeVisible();await expect(settings).toBeVisible();
        if (route !== '/browser') {
          if (route === '/knowledge') await expect(page.getByRole('heading', {name:'Knowledge'})).toBeVisible();
          appBars.push(await Promise.all([
            page.locator('.breadboard-flower-navbar'), page.getByRole('button', {name:'Refresh',exact:true}),
            page.locator('.browser-address-form'), settings,
          ].map(item=>item.boundingBox())));
        }
        if (route === '/terminal') {
          const back = await page.getByRole('button', {name:'Back',exact:true}).boundingBox();
          const refresh = await page.getByRole('button', {name:'Refresh',exact:true}).boundingBox();
          const actions = await Promise.all([downloads,menu,settings].map(item=>item.boundingBox()));
          const address = await page.locator('.browser-address-form').boundingBox();
          assert.ok(back.x <= 16, 'history controls start at the left edge');
          let previous = refresh;
          for (const action of actions) {
            assert.ok(action.x >= previous.x + previous.width && Math.abs(action.y + action.height / 2 - (back.y + back.height / 2)) <= 1);
            previous = action;
          }
          const rightInset = width - previous.x - previous.width;
          assert.ok(Math.abs(rightInset - back.x) <= 1, 'Settings sits at the right edge');
          if (width === 390) {
            assert.ok(address.y >= previous.y + previous.height && Math.abs(address.x - back.x) <= 1, 'address gets its own full row');
            assert.ok(Math.abs(width - address.x - address.width - rightInset) <= 1);
          } else {
            const startGap = address.x - refresh.x - refresh.width;
            const endGap = actions[0].x - address.x - address.width;
            assert.ok(startGap >= 0 && endGap >= 0, 'address clears Refresh and Downloads');
            assert.ok(Math.abs(address.x + address.width / 2 - width / 2) <= 1, 'wide address bar is centered on the window');
            assert.equal(address.width, 680, 'wide address bar uses the desktop width');
          }
        }
        const fieldStyles = [];
        for (const theme of ['light', 'dark']) {
          await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
          fieldStyles.push(await page.locator('.browser-address-form').evaluate(el => {
            // Compare the settled theme, independent of where the transition is in its frame.
            el.getAnimations().forEach(animation => animation.finish());
            const css = getComputedStyle(el);
            return [css.height, css.borderRadius, css.backgroundColor, css.boxShadow, css.paddingInline];
          }));
        }
        addresses.push(fieldStyles);
      }
      assert.deepEqual(appBars[0],appBars[1],`Knowledge and Terminal navigation stays aligned at ${width}px`);
      assert.deepEqual(addresses[0],addresses[2],`Browser and app address fields share their geometry and finish at ${width}px`);
    }
    await expect(page.getByRole('link',{name:'Settings',exact:true})).toHaveAttribute('href','/settings');
    await page.getByRole('button',{name:'Downloads',exact:true}).click();
    await page.getByRole('button',{name:'Browser menu',exact:true}).click();
    assert.deepEqual(await page.evaluate(()=>commands.filter(c=>c.type!=='browser-toolbar-error').map(c=>c.type)),['browser-downloads-popover','browser-menu']);
    for(const [action,label] of [['history','Browser history'],['visited-pages','Visited pages'],['bookmarks','Starred pages'],['downloads','Downloads']]){
      await page.evaluate(action=>window.dispatchEvent(new CustomEvent('breadboard:browser-menu-action',{detail:action})),action);
      await expect(page.getByRole('dialog',{name:label,exact:true})).toBeVisible();
      if(action==='visited-pages'){
        await expect(page.getByRole('link').filter({hasText:'Visited fixture'})).toBeVisible();
        await expect(page.getByRole('link').filter({hasText:'fixture search'})).toHaveCount(0);
        await page.getByPlaceholder('Search history by title or URL').fill('missing-page');
        await expect(page.getByText('No matching history')).toBeVisible();
        await page.getByPlaceholder('Search history by title or URL').fill('source=fixture');
        await expect(page.getByRole('dialog',{name:'Visited pages',exact:true}).getByRole('link')).toHaveCount(1);
      }
      if(action==='bookmarks'){
        await expect(page.getByRole('button',{name:'Saved fixture example.com'})).toBeVisible();
        await page.getByRole('button',{name:'Remove Saved fixture bookmark'}).click();
        await expect(page.getByText('No starred pages yet')).toBeVisible();
        assert.deepEqual(await page.evaluate(()=>bookmarks),[]);
      }
      await page.getByRole('button',{name:'Close browser library'}).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent('breadboard:browser-menu-action',{detail:'history'})));
    await page.getByRole('link').filter({hasText:'fixture search'}).click();
    assert.equal(await page.evaluate(()=>commands.at(-1).url),'https://www.google.com/search?q=fixture%20search');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const visited=()=>page.evaluate(()=>window.dispatchEvent(new CustomEvent('breadboard:browser-menu-action',{detail:'visited-pages'})));
    await visited();
    await page.getByRole('link').filter({hasText:'Visited fixture'}).click();
    assert.equal(await page.evaluate(()=>commands.at(-1).url),'https://example.com/visited?source=fixture#part');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await visited();
    await page.getByRole('button',{name:'Remove Visited search result from history',exact:true}).click();
    await expect(page.getByRole('link').filter({hasText:'Visited search result'})).toHaveCount(0);
    assert.deepEqual(await page.evaluate(()=>recentSearches),['fixture search','visited query'],'removing a visited search page preserves saved search terms');
    await page.getByRole('button',{name:'Clear',exact:true}).click();
    await expect(page.getByText('No browsing history yet')).toBeVisible();
    assert.deepEqual(await page.evaluate(()=>recentSearches),['fixture search','visited query'],'clearing visited pages preserves saved search terms');
    await page.goto(origin+'/browser');
    await page.getByRole('button',{name:'Settings',exact:true}).click();
    assert.equal(await page.evaluate(()=>commands.at(-1).type),'browser-open-settings');

    await page.goto(origin+'/terminal');
    const brand = page.getByRole('button',{name:'Breadboard locations'});
    const terminalMenu = page.getByRole('button',{name:'Locations in Terminal'});
    await expect(brand).toHaveText('Breadboard');
    await expect(brand.locator('svg').first()).toBeVisible();
    await page.getByRole('button',{name:'Refresh',exact:true}).focus();
    await page.keyboard.press('Tab');
    await expect(brand).toBeFocused();
    await expect(terminalMenu).toHaveAttribute('aria-expanded','false');
    await brand.click();
    await expect(page.getByRole('menuitem',{name:'Terminal',exact:true})).toBeVisible();
    await expect(brand.locator('svg.lucide-chevron-right')).toHaveCSS('transform','matrix(0, 1, -1, 0, 0, 0)');
    await terminalMenu.click();
    await expect(brand).toHaveAttribute('aria-expanded','false');
    await expect(terminalMenu).toHaveAttribute('aria-expanded','true');
    await page.keyboard.press('Escape');
    await expect(terminalMenu).toBeFocused();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await brand.click();
    await page.keyboard.press('Alt+d');
    await expect(page.getByRole('textbox',{name:'Breadboard path or website'})).toBeFocused();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await terminalMenu.press('ArrowDown');
    await expect(page.getByRole('menuitem',{name:'Gardens',exact:true})).toBeFocused();
    await page.keyboard.press('Enter');
    await page.waitForURL(origin+'/garden');

    await page.goto(origin+'/spaces?tab=docs');
    await page.getByRole('button',{name:'Locations in Spaces'}).click();
    await page.getByRole('menuitem',{name:'Sheets',exact:true}).click();
    await page.waitForURL(origin+'/spaces?tab=sheets');
    await expect(page.getByRole('link',{name:'Sheets',exact:true})).toHaveAttribute('aria-current','location');

    await page.goto(origin+'/garden/math-1?note=Algebra');
    const trail = page.getByRole('navigation', {name:'Location'});
    assert.deepEqual(await trail.getByRole('link').allTextContents(), ['Terminal','Gardens','Math 1','Algebra']);
    const gardens = trail.getByRole('button',{name:'Locations in Gardens'});
    await page.route('**/api/clusters',route=>route.fulfill({status:503,body:'Unavailable'}),{times:1});
    await gardens.click();
    await page.getByRole('menuitem',{name:/Retry/}).click();
    await expect(page.getByRole('menuitem',{name:'Physics'})).toHaveAttribute('href','/garden/physics');
    await page.getByRole('menuitem',{name:'Physics'}).click();
    await page.waitForURL(origin+'/garden/physics');
    await page.goBack();
    await trail.getByRole('button',{name:'Locations in Math 1'}).click();
    await page.getByRole('menuitem',{name:'Linear algebra'}).click();
    await page.waitForURL(origin+'/garden/math-1?note=topics%2Falgebra');
    await page.goBack();
    await expect(trail.getByRole('button',{name:'Locations in Algebra'})).toHaveCount(0);
    await trail.getByRole('link', {name:'Math 1',exact:true}).click();
    await page.waitForURL(origin+'/garden/math-1');
    await page.getByRole('button', {name:'Back',exact:true}).click();
    await page.waitForURL(origin+'/garden/math-1?note=Algebra');
    await page.getByRole('button', {name:'Forward'}).click();
    await page.waitForURL(origin+'/garden/math-1');
    await Promise.all([page.waitForNavigation(), page.getByRole('button',{name:'Refresh'}).click()]);
    await trail.getByRole('link', {name:'Gardens'}).click();
    await page.waitForURL(origin+'/garden');
    const field = page.getByRole('textbox',{name:'Breadboard path or website'});
    await page.keyboard.press('Alt+d');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('/garden');
    const localPath = '"C:\\Users\\Reader\\Study notes\\Biology #1.md"';
    await field.fill(localPath);
    await field.press('Enter');
    await expect.poll(()=>page.evaluate(()=>commands.at(-1))).toEqual({
      type:'open-local-document', input:localPath, targetTabId:1, generation:1, presentationRevision:1,
    });
    await expect(field).not.toBeFocused();
    await page.keyboard.press('Alt+d');
    await field.fill('Terminal/Gardens/Renamed garden');
    await field.press('Enter');
    await page.waitForURL(origin+'/garden/math-1');
    const box = await field.boundingBox();
    await field.click({position:{x:box.width-8,y:box.height/2}});
    await field.fill('example.org/docs?q=one#two');
    await field.press('Enter');
    await expect.poll(()=>page.evaluate(()=>commands.at(-1)?.url)).toBe('https://example.org/docs?q=one#two');
    assert.equal(await page.evaluate(()=>commands.at(-1).type),'browser');
    await page.keyboard.press('Alt+d');
    await field.fill('javascript:alert(1)');
    await field.press('Enter');
    await expect(page.getByRole('alert')).toBeVisible();
    await field.press('Escape');
    await expect(trail).toBeVisible();

    // The reader records in-frame notes with replaceState(history.state), which
    // Next keeps out of usePathname/useSearchParams. The fixture's hooks are
    // equally static, so the trail must follow the session entry itself.
    await page.goto(origin+'/garden/math-1');
    await expect(trail.getByRole('link')).toHaveText(['Terminal','Gardens','Math 1']);
    await page.evaluate(()=>history.replaceState({__NA:true},'','/garden/math-1?note=topics%2Falgebra'));
    await expect(trail.getByRole('link')).toHaveText(['Terminal','Gardens','Math 1','algebra']);
    await page.evaluate(()=>history.replaceState({__NA:true},'','/garden/math-1'));
    await expect(trail.getByRole('link')).toHaveText(['Terminal','Gardens','Math 1']);

    // The reader frame's own entries are part of the tab's history. Back and
    // Forward follow what the frame reports, even with no top-level history.
    const fresh=await browser.newPage();
    fresh.setDefaultTimeout(6000);
    await fresh.goto(origin+'/garden/math-1');
    const freshTrail=fresh.getByRole('navigation',{name:'Location'});
    await expect(fresh.getByRole('link',{name:'Back to Gardens'})).toBeVisible();
    await expect(fresh.getByRole('button',{name:'Forward'})).toBeDisabled();
    const report=(canGoBack,canGoForward)=>fresh.evaluate(([canGoBack,canGoForward])=>{
      let frame=document.querySelector('iframe');
      if(!frame){frame=document.createElement('iframe');document.body.append(frame);}
      frame.contentWindow.eval(`parent.postMessage({type:'second-brain:navigate',slug:'math-1/a',canGoBack:${canGoBack},canGoForward:${canGoForward}},'*')`);
    },[canGoBack,canGoForward]);
    await report(true,false);
    await expect(fresh.getByRole('button',{name:'Back',exact:true})).toBeEnabled();
    await expect(fresh.getByRole('button',{name:'Forward'})).toBeDisabled();
    await report(false,true);
    await expect(fresh.getByRole('link',{name:'Back to Gardens'})).toBeVisible();
    await expect(fresh.getByRole('button',{name:'Forward'})).toBeEnabled();
    // A report from something that is not one of this page's frames is ignored.
    await fresh.evaluate(()=>window.postMessage({type:'second-brain:navigate',slug:'x',canGoBack:true,canGoForward:true},'*'));
    await fresh.evaluate(()=>document.querySelector('iframe').remove());
    await fresh.evaluate(()=>window.dispatchEvent(new PopStateEvent('popstate')));
    await expect(fresh.getByRole('button',{name:'Forward'})).toBeDisabled();
    await expect(freshTrail).toBeVisible();
  }finally{await browser.close();await new Promise(r=>server.close(r));}
});

test('the server render shows the Back button, not the no-history fallback', async()=>{
  const server=await build({
    stdin:{resolveDir:root,loader:'tsx',contents:`
      import React from 'react';import {renderToString} from 'react-dom/server';
      import NavbarPath from './src/app/components/navbar-path';
      import {PathnameContext,SearchParamsContext} from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
      export const html=renderToString(<PathnameContext.Provider value="/spaces"><SearchParamsContext.Provider value={new URLSearchParams()}>
        <NavbarPath backFallback={<a href="/terminal" aria-label="Back to home"/>}/>
      </SearchParamsContext.Provider></PathnameContext.Provider>);
    `},
    bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',packages:'external',
    loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'css-modules',setup(b){
      b.onResolve({filter:/\.module\.css$/},({path:name})=>({path:name,namespace:'css-module'}));
      b.onLoad({filter:/.*/,namespace:'css-module'},()=>({loader:'js',contents:'export default new Proxy({}, {get:(_, key)=>String(key)})'}));
    }}],
  });
  const file=path.join(root,'.next',`navbar-ssr-${process.pid}.cjs`);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,server.outputFiles[0].text);
  try{
    const {html}=await import('file:///'+file.replace(/\\/g,'/'));
    // A page reached from another page has history. Rendering the fallback
    // first swapped controls after hydration and sent early clicks elsewhere.
    assert.match(html,/<button[^>]*aria-label="Back"/);
    assert.doesNotMatch(html,/Back to home/);
  }finally{fs.rmSync(file,{force:true});}
});
