const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { pathToFileURL } = require("node:url");
const { app, ipcMain } = require("electron");
const { WindowManager } = require("../../dist/main/window-manager.js");
const dir = process.argv[2];
app.setPath("userData", path.join(dir, "user-data"));
// Invisible test windows must still produce the frames required for a handoff.
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label) => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await sleep(20);
  }
  throw new Error("Timed out: " + label);
};

app.whenReady().then(async () => {
  let releaseCold;
  const server = http.createServer((request, response) => {
    const send = () => response.end(`<!doctype html><title>${request.url}</title>
      <style>html{min-height:100vh}header{height:32px;-webkit-app-region:drag}
      button{-webkit-app-region:no-drag}</style>
      <header ${request.url.startsWith("/hydrating") ? 'class="desktop-title-bar"' : ''}><button>First tab</button></header><input id="draft" value="kept">`);
    response.setHeader("content-type", "text/html");
    if (request.url === "/cold") releaseCold = send;
    else send();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const loading = path.join(dir, "loading.html");
  fs.writeFileSync(loading, "<!doctype html><body>Loading</body>");
  const manager = new WindowManager({
    allowed: { origins: new Set([origin]), localFiles: new Set([pathToFileURL(loading).toString()]) },
    startupHtmlPath: loading, recoveryHtmlPath: loading, loadingHtmlPath: loading,
    preloadPath: path.resolve(__dirname, "../../dist/preload/preload.js"), minimumStartupVisibleMs: 0,
  });
  const window = manager.createMainWindow();
  window.setOpacity(0);
  window.showInactive();
  const host = manager.tabs.hosts.get(window.id);
  const base = manager.page(window);
  for (const name of ["bookmarks", "recent-searches"]) ipcMain.handle("breadboard:get-browser-" + name, () => []);
  ipcMain.handle("breadboard:get-browser-downloads", () => ({items:[],error:null}));
  ipcMain.handle("breadboard:get-browser-history", () => ({items:[],error:null}));
  await base.loadURL(origin + "/base");
  const command = value => manager.tabs.handleCommand(second?.webContents ?? base, value);
  let second;
  const state = () => manager.tabs.stateFor(second?.webContents ?? base);
  const selected = async id => until(() => host.presentedId === id && !host.pending, "selected content presented");
  const activeView = () => host.tabs.find(tab => tab.id === host.activeId).view;
  await until(() => host.shellEnabled, "independent controls enabled");
  manager.tabs.setMemoryPressure("normal");
  if (host.unified) assert.ok(await host.unified.whenReady(["app"], 5000), "resident app guest ready");
  command({ type: "open", url: origin + "/second" });
  const secondId = state().activeId;
  await selected(secondId);
  second = activeView();
  if (host.unified) assert.ok(await host.unified.whenReady(["app"], 5000), "second app guest ready");
  command({ type: "open", url: origin + "/third" });
  const thirdId = state().activeId;
  await selected(thirdId);
  const third = activeView();

  // Retiring the original page used to leave its header's native drag region
  // over the newer tab controls, even though about:blank contains no header.
  command({ type: "close", id: state().tabs[0].id });
  await until(() => base.getURL() === "about:blank", "base retired");
  await until(async () => base.executeJavaScript(`
    getComputedStyle(document.documentElement).webkitAppRegion === 'no-drag' &&
    document.documentElement.getBoundingClientRect().height >= innerHeight
  `), "retired base publishes a full-window non-draggable region");

  await base.loadURL("about:blank");
  await until(async () => base.executeJavaScript(`
    getComputedStyle(document.documentElement).webkitAppRegion === 'no-drag' &&
    document.documentElement.getBoundingClientRect().height >= innerHeight
  `), "reloading the retired base keeps the tab strip clickable");

  // The parked native window can receive focus after a web view loses it.
  // Its removal from the tab/IPC map must not disable window shortcuts.
  const press = (contents, keyCode, modifiers) => {
    contents.focus();
    contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  };
  press(base, "Tab", ["control"]);
  await until(() => state().activeId === secondId, "Ctrl+Tab from the retired base wraps to the first tab");
  press(second.webContents, "Tab", ["control", "shift"]);
  await until(() => state().activeId === thirdId, "Ctrl+Shift+Tab wraps to the last tab");
  press(third.webContents, "1", ["control"]);
  await until(() => state().activeId === secondId, "Ctrl+1 selects the first tab");
  press(second.webContents, "9", ["control"]);
  await until(() => state().activeId === thirdId, "Ctrl+9 selects the last tab");

  // Resident switches preserve their document and viewport without JS probes.
  const frameReady = manager.tabs.frameReady;
  let probes = 0;
  manager.tabs.frameReady = (...args) => { probes++; return frameReady.apply(manager.tabs, args); };
  for (let iteration = 0; iteration < 20; iteration++) {
    const [id, view] = iteration % 2 ? [thirdId, third] : [secondId, second];
    const mutations = [];
    const raised = [];
    // The window's logical view tree: guests and native views alike.
    const parent = host.unified ?? window.contentView;
    const addChildView = parent.addChildView;
    parent.addChildView = function (child, ...args) {
      raised.push(child);
      return addChildView.call(this, child, ...args);
    };
    const setBounds = view.setBounds;
    view.setBounds = function (bounds) { mutations.push(bounds); return setBounds.call(this, bounds); };
    command({ type: "activate", id });
    parent.addChildView = addChildView;
    assert.equal(host.presentedId, id);
    assert.equal(host.pending, null);
    view.setBounds = setBounds;
    assert.equal(mutations.length, 0, "resident viewport does not change during selection");
    assert.deepEqual(raised.map(child => child.webContents?.id), [view.webContents.id],
      "only the incoming resident view needs to move");
    const children = manager.tabs.viewChildren(window);
    assert.ok(children.indexOf(view) > children.indexOf(view === second ? third : second));
    assert.ok(children.indexOf(host.shell.view) > children.indexOf(view));
    assert.equal(state().navigationPending, false);
    assert.equal(await view.webContents.executeJavaScript("document.querySelector('#draft').value"), "kept");
  }
  assert.equal(probes, 0, "resident selection never asks a renderer to become ready again");
  manager.tabs.frameReady = frameReady;

  // A slow request must not hold selection or later steal it back.
  command({ type: "open", url: origin + "/cold" });
  await until(() => releaseCold, "cold request held");
  command({ type: "activate", id: secondId });
  await selected(secondId);
  releaseCold();
  await until(() => state().tabs.find(tab => tab.url.endsWith("/cold"))?.loading === false, "cancelled tab loaded");
  await sleep(100);
  assert.equal(host.activeId, secondId);
  assert.equal(host.presentedId, secondId);

  // Content need not hydrate a duplicate strip before the user can see it.
  command({ type: "open", url: origin + "/hydrating" });
  const hydratingId = host.activeId;
  await selected(hydratingId);
  const hydrating = activeView();
  assert.equal(await hydrating.webContents.executeJavaScript("document.querySelector('[role=tablist]') === null"), true);
  assert.ok(manager.tabs.viewChildren(window).indexOf(host.shell.view) > manager.tabs.viewChildren(window).indexOf(hydrating));

  manager.tabs.setBrowserUrl(origin + "/browser");
  if (host.unified) assert.ok(await host.unified.whenReady(["app", "web"], 5000), "resident website guests ready");
  command({ type: "browser", url: origin + "/web-page" });
  const firstBrowser = host.tabs.find(tab => tab.id === host.activeId);
  await selected(firstBrowser.id);
  command({ type: "browser", url: origin + "/web-page-two" });
  const secondBrowser = host.tabs.find(tab => tab.id === host.activeId);
  await selected(secondBrowser.id);
  assert.equal(firstBrowser.contents, secondBrowser.contents, "one browser panel renderer serves both tabs");
  for (const browserTab of [firstBrowser, secondBrowser, firstBrowser]) {
    command({ type: "activate", id: browserTab.id });
    await selected(browserTab.id);
    const views = manager.tabs.viewChildren(window);
    assert.ok(views.indexOf(browserTab.browser.view) > views.indexOf(browserTab.view), "native website covers the shared panel");
    assert.ok(views.indexOf(host.shell.view) > views.indexOf(browserTab.browser.view), "controls remain above the website");
  }
  if (host.unified) {
    const shell = host.shell.contents;
    await until(() => shell.executeJavaScript(`!!document.querySelector('[data-tab-id="${firstBrowser.id}"][data-active="true"]')`), "website selected in strip");
    // Both activations arrive in one task, before either IPC reply. The
    // older guest can neither stay above the new one nor restore its toolbar.
    const presses = await shell.executeJavaScript(`(async () => {
      const desktop = window.breadboardDesktop;
      const top = () => Number([...document.querySelectorAll('webview')]
        .filter(el => el.style.visibility === "visible")
        .sort((a,b) => Number(b.style.zIndex) - Number(a.style.zIndex))[0]?.dataset.slot);
      const events = [];
      const stop = desktop.onTabsState(s => events.push([s.activeId, s.selfId, top(), document.getElementById("root").style.height]));
      const first = desktop.tabs({type:"activate", id:${thirdId}});
      const preview = top();
      events.length = 0;
      const second = desktop.tabs({type:"activate", id:${secondId}});
      const latest = top();
      await Promise.all([first, second]);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      stop();
      return { preview, latest, events };
    })()`);
    assert.equal(presses.preview, third.slot, "first press shows the chosen guest synchronously");
    assert.equal(presses.latest, second.slot, "the newer press wins even if its guest is earlier in the DOM");
    assert.ok(presses.events.length > 0);
    for (const event of presses.events) assert.deepEqual(event, [secondId, secondId, second.slot, "32px"], "strip, toolbar and page agree through confirmation");
    await until(() => third.webContents.executeJavaScript("document.hidden"), "a covered resident guest pauses");
    assert.equal(await second.webContents.executeJavaScript("document.hidden"), false, "the selected guest is awake");

    // Resize a detached guest and reveal it. A display cycle removes the
    // incoming page from the compositor for one frame even if it recovers.
    manager.tabs.setMemoryPressure("critical");
    await until(() => shell.executeJavaScript(`document.querySelector('[data-slot="${third.slot}"]').style.visibility === "hidden"`), "guest detached");
    window.setContentSize(1000, 720);
    const [width, height] = window.getContentSize();
    await until(() => third.getBounds().width === width && third.getBounds().height === height - 32, "hidden guest resized");
    const displays = await shell.executeJavaScript(`(async () => {
      const target = document.querySelector('[data-slot="${third.slot}"]');
      const values = [];
      const watcher = new MutationObserver(() => values.push([target.style.visibility, target.style.display]));
      watcher.observe(target, {attributes:true, attributeFilter:["style"]});
      await window.breadboardDesktop.tabs({type:"activate", id:${thirdId}});
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      watcher.disconnect();
      return values;
    })()`);
    assert.ok(displays.some(([visibility]) => visibility === "visible"));
    assert.ok(displays.every(([, display]) => display !== "none"), "the guest stays in layout during reveal");
    await selected(thirdId);
    await until(() => third.webContents.executeJavaScript(`Math.abs(innerWidth - ${width}) <= 2 && Math.abs(innerHeight - ${height - 32}) <= 2`), "resized guest has its final viewport");
    const previousDocument = await third.webContents.executeJavaScript("performance.timeOrigin");
    manager.tabs.reloadActive(window);
    await until(() => third.webContents.executeJavaScript(`performance.timeOrigin !== ${previousDocument}`).catch(() => false),
      "a local page without a refresh listener still reloads");
  }
  window.destroy();
  server.closeAllConnections();
  server.close();
  app.exit(0);
}).catch(error => { console.error(error.stack || error); app.exit(1); });
