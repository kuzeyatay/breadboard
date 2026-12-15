const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const { WindowManager } = require('../../dist/main/window-manager.js');
const { IPC_CHANNELS, isTabsCommand } = require('../../dist/shared/ipc-contract.js');
const dir = process.argv.at(-1);
app.setPath('userData', path.join(dir, 'profile'));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.on('window-all-closed', () => {});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label) => {
  for (const deadline = Date.now() + 8000; Date.now() < deadline;) {
    if (await probe()) return;
    await sleep(20);
  }
  throw Error('Timed out: ' + label);
};

app.whenReady().then(async () => {
  const dashboard = path.resolve(__dirname, '../../../dashboard');
  const esbuild = require(require.resolve('esbuild', { paths: [dashboard] }));
  const bundle = await esbuild.build({
    absWorkingDir: dashboard, bundle: true, write: false, outfile: 'ui.js', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    stdin: { resolveDir: dashboard, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import BrowserClient from './src/app/browser/browser-client';
      createRoot(document.querySelector('main')).render(<BrowserClient showFlowers={false} restoreOwnerKey="rail-test" home={<div/>} />);
    ` },
    plugins: [{ name: 'unrelated-panels', setup(builder) {
      builder.onResolve({ filter: /(?:dashboard-agent-terminal|settings-dialog|use-chat-greeting)$/ }, args => ({ path: args.path, namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: args.path.endsWith('use-chat-greeting')
        ? 'export const useChatGreeting=()=>({greeting:null,suggestions:[]});' : 'export default function Panel(){return null;}' }));
    } }],
  });
  await esbuild.stop();
  const css = fs.readFileSync(path.resolve(__dirname, '../../dist/window-shell/shell.css'), 'utf8');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/ui.js') {
      res.setHeader('content-type', 'text/javascript');
      return res.end(bundle.outputFiles.find(file => file.path.endsWith('.js')).contents);
    }
    if (url.pathname === '/ui.css') { res.setHeader('content-type', 'text/css'); return res.end(css); }
    if (url.pathname.startsWith('/api/')) { res.setHeader('content-type', 'application/json'); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>Page</title><script>window.framesDrawn=0;
      function draw(){window.framesDrawn++;requestAnimationFrame(draw)}requestAnimationFrame(draw);</script>
      ${url.pathname === '/browser' ? '<link rel="stylesheet" href="/ui.css"><main class="browser-shell"></main><script src="/ui.js"></script>' : ''}`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const scene = path.join(dir, 'scene.html');
  fs.writeFileSync(scene, '<!doctype html><body>Startup</body>');
  const manager = new WindowManager({
    allowed: { origins: new Set([origin]), localFiles: new Set() },
    startupHtmlPath: scene, recoveryHtmlPath: scene, loadingHtmlPath: scene,
    preloadPath: path.resolve(__dirname, '../../dist/preload/preload.js'), minimumStartupVisibleMs: 0,
  });
  for (const name of ['bookmarks', 'recent-searches', 'shortcuts']) ipcMain.handle('breadboard:get-browser-' + name, () => []);
  ipcMain.handle('breadboard:get-browser-history', () => ({ items: [], error: null }));
  ipcMain.handle('breadboard:read-terminal-data', () => null);
  ipcMain.handle(IPC_CHANNELS.getTabsState, event => manager.tabs.stateFor(event.sender));
  ipcMain.handle(IPC_CHANNELS.tabsCommand, (event, cmd) => isTabsCommand(cmd) && manager.tabs.handleCommand(event.sender, cmd));
  ipcMain.handle('breadboard:get-browser-downloads', () => ({ items: [], error: null }));
  const window = manager.createMainWindow();
  window.setOpacity(0); window.showInactive();
  const host = manager.tabs.hosts.get(window.id);
  const base = manager.page(window);
  await base.loadURL(origin + '/dashboard');
  await until(() => host.shellEnabled && !host.pending, 'persistent shell');
  manager.tabs.setBrowserUrl(origin + '/browser');
  const command = value => manager.tabs.handleCommand(base, value);
  const inWindow = tab => manager.tabs.viewChildren(window).includes(tab.view);
  // A detached view keeps reporting "visible" under its frame lease, but gets
  // no animation frames. That is the blank rail beside a live website.
  const animates = async tab => {
    const before = await tab.contents.mainFrame.executeJavaScript('window.framesDrawn');
    await until(() => tab.contents.mainFrame.executeJavaScript(`window.framesDrawn > ${before} + 2`).catch(() => false), 'rail frames');
  };

  // A browser home tab first in the strip, then back to the dashboard: every
  // browser tab from here on shares that tab's rail/panels view.
  command({ type: 'browser' });
  const home = host.tabs.find(tab => tab.id === host.activeId);
  await until(() => !host.pending && home.loaded, 'browser home');
  command({ type: 'activate', id: host.base.id });
  await until(() => !host.pending && host.presentedId === host.base.id, 'dashboard selected');

  // A capture of the shared view starts for the background home tab; the
  // person opens a website before it finishes.
  const release = await manager.tabs.prepareBreadboardUseInput(home.contents);
  command({ type: 'browser', url: origin + '/site' });
  const site = host.tabs.find(tab => tab.id === host.activeId);
  assert.equal(site.view, home.view, 'browser tabs share one rail view');
  await until(() => site.browser.ready && !host.pending, 'website presented');
  release();
  assert.equal(inWindow(site), true, 'finishing a background capture keeps the selected tab\'s rail');
  await animates(site);

  // Whatever else takes the shared view out, the tab in front gets it back on
  // the next layout instead of staying blank until another tab is selected.
  (host.unified ?? window.contentView).removeChildView(site.view);
  site.attached = false;
  manager.tabs.layout(host);
  assert.equal(inWindow(site) && site.attached, true, 'the selected browser tab reclaims its rail');
  await animates(site);

  const shell = host.shell.contents;
  const button = "document.querySelector('.browser-rail-toggle')";
  const rail = `document.querySelector('[data-browser-content-id="${site.id}"] .browser-side-rail')`;
  await until(() => shell.executeJavaScript(`!!${button} && !${button}.disabled`), 'sidebar button ready');
  await until(() => site.contents.executeJavaScript(`!!${rail}`), 'website sidebar rendered');
  const clickToggle = async () => {
    const point = await shell.executeJavaScript(`(() => {
      const rect = ${button}.getBoundingClientRect();
      const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
      if (!${button}.contains(document.elementFromPoint(x, y))) throw Error('Sidebar button is covered');
      return { x, y };
    })()`);
    shell.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point });
    shell.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point });
  };
  const expectSidebar = async shown => {
    await until(() => shell.executeJavaScript(`${button}.getAttribute('aria-pressed') === '${shown}'`), 'sidebar button state ' + shown);
    await until(() => site.contents.executeJavaScript(`${rail}.inert === ${!shown} && ${rail}.getBoundingClientRect().right === ${shown ? 40 : 0}`),
      'sidebar reaches its edge and matches keyboard accessibility');
    await until(() => {
      const { x, width } = site.browser.view.getBounds();
      return x === (shown ? 40 : 0) && x + width === window.getContentSize()[0];
    }, 'website fills the space beside the sidebar, shown=' + shown);
  };
  const recordMotion = (contents, element, property, measure) => contents.executeJavaScript(`(() => {
    window.samples = [];
    const node = ${element};
    node.addEventListener('transitionrun', function record(event) {
      if (event.target !== node || event.propertyName !== '${property}') return;
      node.removeEventListener('transitionrun', record);
      function sample() {
        window.samples.push(${measure});
        if (node.getAnimations().length) requestAnimationFrame(sample);
      }
      requestAnimationFrame(sample);
    });
  })()`);
  for (const shown of [false, true]) {
    await recordMotion(shell, "document.querySelector('.browser-rail-toggle-panel')", 'opacity', 'Number(getComputedStyle(node).opacity)');
    await recordMotion(site.contents, rail, 'transform', 'node.getBoundingClientRect().right');
    await clickToggle();
    await expectSidebar(shown);
    if (!await shell.executeJavaScript("matchMedia('(prefers-reduced-motion: reduce)').matches")) {
      assert.ok(await shell.executeJavaScript('window.samples.some(opacity => opacity > 0 && opacity < 0.85)'), 'sidebar icon animates');
      assert.ok(await site.contents.executeJavaScript('window.samples.some(x => x > 0 && x < 40)'), 'sidebar slides through intermediate frames');
    }
    await until(() => shell.executeJavaScript(`Number(getComputedStyle(document.querySelector('.browser-rail-toggle-panel')).opacity) === ${shown ? 0.85 : 0}`), 'icon finishes');
  }

  // Both activations can reach the toolbar before its first IPC reply.
  await shell.executeJavaScript(`${button}.click(); ${button}.click()`);
  // The shell processes this read after both commands.
  const afterDoubleClick = await shell.executeJavaScript('window.breadboardDesktop.getTabsState()');
  assert.equal(afterDoubleClick.browserPreferences.railHidden, false, 'two quick toggles restore the sidebar');
  await expectSidebar(true);

  assert.ok(await manager.tabs.handleCommand(site.contents, { type: 'browser-terminal', open: true, width: 520 }));
  await until(() => site.browser.view.getBounds().x > 40, 'open panel takes space');
  await clickToggle();
  await expectSidebar(false);
  assert.equal(site.browser.terminalOpen, false, 'hiding the sidebar closes its open panel');
  await clickToggle();
  await expectSidebar(true);

  const [width, height] = window.getContentSize();
  await clickToggle();
  await until(() => manager.tabs.browserRailHidden(), 'close requested before resize');
  window.setContentSize(width - 100, height);
  await sleep(350);
  await expectSidebar(false);

  site.contents.debugger.attach();
  await site.contents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await clickToggle();
  await expectSidebar(true);
  assert.equal(await site.contents.executeJavaScript(`getComputedStyle(${rail}).transitionDuration`), '0s');
  site.contents.debugger.detach();

  window.destroy(); server.closeAllConnections(); server.close();
  fs.writeFileSync(path.join(dir, 'passed.json'), JSON.stringify({ passed: true }));
}).catch(error => { console.error(error.stack || error); app.exit(1); });
