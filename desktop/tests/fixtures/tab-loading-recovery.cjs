const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, ipcMain, WebContentsView } = require('electron');
const { closeTabFixture } = require('../helpers/close-tab-fixture.cjs');
const dist = path.resolve(process.env.BREADBOARD_TEST_DIST || path.join(__dirname, '../../dist'));
const { WindowManager } = require(path.join(dist, 'main/window-manager.js'));
const dir = process.argv.at(-1);
const kind = process.env.BB_TEST_SURFACE_KIND;
const unified = process.env.BREADBOARD_UNIFIED_RENDERER === '1';
app.setPath('userData', path.join(dir, 'profile'));
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.on('window-all-closed', () => {});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label) => {
  for (const deadline = Date.now() + 7000; Date.now() < deadline;) {
    if (await probe()) return;
    await sleep(20);
  }
  throw Error('Timed out: ' + label);
};

app.whenReady().then(async () => {
  const requests = new Map();
  const server = http.createServer((req, res) => {
    requests.set(req.url, (requests.get(req.url) ?? 0) + 1);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>Document canvas</title>
      <style>body{margin:0;background:#43885a;min-height:2000px}canvas{display:block}</style>
      <input id="draft" value="unsaved"><canvas width="900" height="600"></canvas>
      <script>
        window.framesDrawn = 0;
        const canvas = document.querySelector('canvas');
        function draw() {
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#a4cbb5'; ctx.fillRect(0, 0, 900, 600);
          window.framesDrawn++; requestAnimationFrame(draw);
        }
        requestAnimationFrame(draw);
      </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const scene = path.join(dir, 'scene.html');
  fs.writeFileSync(scene, '<!doctype html><body>Startup</body>');
  const manager = new WindowManager({
    allowed: { origins: new Set([origin]), localFiles: new Set() },
    startupHtmlPath: scene, recoveryHtmlPath: scene, loadingHtmlPath: scene,
    preloadPath: path.join(dist, 'preload/preload.js'), minimumStartupVisibleMs: 0,
  });
  for (const name of ['bookmarks', 'recent-searches']) ipcMain.handle('breadboard:get-browser-' + name, () => []);
  ipcMain.handle('breadboard:get-browser-downloads', () => ({items:[],error:null}));
  const window = manager.createMainWindow();
  window.setOpacity(0);
  window.setFocusable(false);
  window.setSkipTaskbar(true);
  window.setIgnoreMouseEvents(true);
  window.showInactive();
  await manager.showDashboard(origin + '/dashboard');
  const host = manager.tabs.hosts.get(window.id);
  const base = manager.page(window);
  await until(() => host.shellEnabled && !host.pending, 'persistent shell');
  assert.equal(!!host.unified, unified);
  if (unified) assert.ok(await host.unified.whenReady(['app', 'web'], 7000), 'unified guests ready');
  manager.tabs.setBrowserUrl(origin + '/browser');
  const command = value => manager.tabs.handleCommand(base, value);

  command(kind === 'browser' ? {type:'browser', url:origin + '/website'}
    : {type:'open', url:origin + '/gardens/test/pdf/document'});
  const tab = host.tabs.find(tab => tab.id === host.activeId);
  const page = kind === 'browser' ? tab.browser.contents : tab.contents;
  const view = kind === 'browser' ? tab.browser.view : tab.view;
  assert.equal(view instanceof WebContentsView, !unified, 'exercise the requested surface implementation');
  assert.equal(page.getType() === 'webview', unified, 'only a shell guest has no native widget');
  const setVisible = view.setVisible.bind(view);
  let visible = view.getVisible();
  view.setVisible = value => { visible = value; setVisible(value); };
  let documents = 0;
  const hideSurface = () => {
    // A guest is composited by the shell. Forcing its native throttling would
    // corrupt the widget state this test is intended to protect.
    if (unified) return;
    page.setBackgroundThrottling(true);
    view.setVisible(false);
    page.setBackgroundThrottling(false);
    assert.equal(view.getVisible(), false, 'actually hid a native widget');
  };
  // Run AFTER the manager's DOM-ready visibility refresh. Native widget
  // visibility can change later than DOM readiness; a retry must actually
  // wake that widget, rather than probing the same hidden renderer forever.
  const hideAfterDomReady = () => page.once('dom-ready', () => { hideSurface(); documents++; });
  hideAfterDomReady();
  const assertRecovered = async label => {
    await until(() => !host.pending && (kind !== 'browser' || tab.browser.ready) && visible && view.getVisible(), label)
      .catch(async error => {
        console.error({ kind, unified, visible: view.getVisible(), pending: host.pending?.id, ready: tab.browser?.ready,
          attached: tab.attached, browserAttached: tab.browser?.attached, wakeAttempted: tab.browser?.surfaceWakeAttempted,
          document: await page.mainFrame.executeJavaScript('({hidden:document.hidden,frames:window.framesDrawn})') });
        throw error;
      });
    const recoveredAt = await page.mainFrame.executeJavaScript('window.framesDrawn');
    await until(() => page.mainFrame.executeJavaScript(`!document.hidden && window.framesDrawn >= ${recoveredAt + 2}`),
      'canvas draws new frames after recovery');
    assert.equal(host.activeId, tab.id, 'recovery never selects a different tab');
    assert.equal(await page.mainFrame.executeJavaScript("document.querySelector('#draft').value"), 'kept draft');
    assert.equal(await page.mainFrame.executeJavaScript('scrollY'), 120);
    assert.equal(requests.get(new URL(tab.url).pathname), 1, 'recovery does not reload the document');
    assert.equal(page.getBackgroundThrottling(), unified, unified ?
      'shell guest retains Chromium throttling' : 'selected native page retains its frame lease');
    const pixels = await page.capturePage({x:40,y:100,width:1,height:1}, {stayHidden:true});
    assert.deepEqual([...pixels.toBitmap().subarray(0,3)], [181,203,164], 'the recovered document canvas has pixels');
  };
  await until(() => documents === 1, 'first document ready');
  await page.mainFrame.executeJavaScript("document.querySelector('#draft').value='kept draft';scrollTo(0,120)");
  await assertRecovered(unified ? 'unified guest presented' : 'automatic native surface recovery');

  // A navigation in the already selected tab has no selection change to
  // repair its new widget. It needs the same completion path as a cold tab.
  hideAfterDomReady();
  await page.loadURL(origin + '/replacement-document');
  await until(() => documents === 2, 'replacement document ready');
  await page.mainFrame.executeJavaScript("document.querySelector('#draft').value='kept draft';scrollTo(0,120)");
  await assertRecovered('replacement document recovers without reselecting');

  // A failed probe must renew native visibility before its next attempt,
  // without navigating or repeatedly refreshing a healthy selected view.
  command({type:'activate', id:host.base.id});
  await until(() => !host.pending, 'base selected');
  manager.tabs.setMemoryPressure('critical');
  // Warm pages can skip the selection probe even under pressure. Simulate
  // loss of the cached frame while keeping the same live document.
  tab.painted = false;
  const firstPaint = require(path.join(dist, 'main/first-paint.js'));
  const waitForRevealFrame = firstPaint.waitForRevealFrame;
  let rejected = false;
  let visibleOnFirstRetry;
  firstPaint.waitForRevealFrame = (contents, ...args) => {
    if (contents === page && host.pending === tab) {
      if (!rejected) { rejected = true; hideSurface(); return Promise.resolve(false); }
      visibleOnFirstRetry ??= visible && view.getVisible();
    }
    return waitForRevealFrame(contents, ...args);
  };
  command({type:'activate', id:tab.id});
  await until(() => rejected, 'first frame misses its deadline');
  await assertRecovered('failed frame recovers without another click');
  assert.equal(visibleOnFirstRetry, true, 'failed probe wakes view before first retry');
  firstPaint.waitForRevealFrame = waitForRevealFrame;

  let refreshes = 0;
  view.setVisible = value => { refreshes++; visible = value; setVisible(value); };
  manager.tabs.layout(host);
  manager.tabs.layout(host);
  await sleep(400);
  assert.equal(refreshes, 0, 'healthy selected tabs do not continuously reset native visibility');

  await closeTabFixture(manager.tabs, window);
  server.closeAllConnections(); server.close();
  fs.writeFileSync(path.join(dir, 'passed.json'), JSON.stringify({passed:true}));
}).catch(error => { console.error(error.stack || error); app.exit(1); });
