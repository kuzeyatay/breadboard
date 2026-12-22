const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, dialog, ipcMain, Menu, Notification, session, webContents } = require("electron");
const { TabManager, BROWSER_SESSION_PARTITION } = require("../../dist/main/tab-manager");
const { BrowserDownloads } = require("../../dist/main/browser-downloads");
const { DownloadSettings } = require("../../dist/main/download-settings");
const { readBrowserExtensionPaths } = require("../../dist/main/browser-extensions");
const { writeBrowserBookmarks, readBrowserBookmarks } = require("../../dist/main/browser-bookmarks");
const { IPC_CHANNELS } = require("../../dist/shared/ipc-contract");
const { closeTabFixture } = require("../helpers/close-tab-fixture.cjs");
const [phase, dir] = process.argv.slice(2);
app.setPath("userData", path.join(dir, "profile"));
const dumpPath = path.join(dir, "dumps");
fs.mkdirSync(dumpPath, { recursive: true });
app.setPath("crashDumps", dumpPath);
require("electron").crashReporter.start({ productName: "Breadboard extension test", uploadToServer: false });
// A transparent test window must still receive compositor frames on Windows.
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.on("window-all-closed", () => {});
// Fail through the test harness instead of Electron's native error dialog.
process.on("uncaughtException", error => { console.error(error.stack || error); app.exit(1); });
const until = async (probe, label) => {
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    const result = await probe();
    if (result) { console.log("Verified", label); return result; }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error("Timed out: " + label);
};
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1",
  () => resolve("http://127.0.0.1:" + server.address().port)));

function writeFixtures(folder, popup) {
  fs.mkdirSync(path.join(folder, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify({
    manifest_version: 3, name: "Panel fixture", version: "1.0", action: {},
    background: { service_worker: "scripts/worker.js", type: "module" },
    permissions: ["offscreen", "downloads", "webNavigation", "contextMenus", "sidePanel", "tabs", "scripting", "storage",
      "bookmarks", "history", "topSites", "sessions", "tabGroups", "notifications", "debugger", "cookies", "identity", "activeTab"],
    optional_permissions: ["downloads.open"],
    host_permissions: ["http://127.0.0.1/*"], side_panel: { default_path: "panel.html" },
    content_scripts: [{ matches: ["http://127.0.0.1/*"], run_at: "document_end", js: ["content.js"] }],
    commands: { _execute_action: { suggested_key: { default: "Ctrl+Shift+Period" } } },
  }));
  fs.writeFileSync(path.join(folder, "panel.html"), '<!doctype html><title>Panel</title><textarea aria-label="Message"></textarea>');
  fs.writeFileSync(path.join(folder, "document.html"), '<!doctype html><title>Extension document</title>Owned document');
  fs.writeFileSync(path.join(folder, "content.js"), `
    if (location.pathname === "/next") {
      chrome.storage.sync.get("fixture").then(result => {
        document.documentElement.dataset.savedSetting = result.fixture;
        return chrome.storage.sync.set({ fromScript: true });
      }).catch(e => { document.documentElement.dataset.error = String(e); });
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "sync" && changes.live) document.documentElement.dataset.live = changes.live.newValue;
      });
    }
  `);
  fs.writeFileSync(path.join(folder, "scripts/worker.js"), `
    chrome.runtime.onInstalled.addListener(({ reason }) => {
      chrome.contextMenus.create({ id: "page", title: "Test %s", contexts: ["selection"] });
      chrome.contextMenus.create({ id: "option", title: "Option", type: "checkbox", contexts: ["action"] });
      chrome.storage.local.set({ reason });
      chrome.windows.create({url: "about:blank"}).then(
        () => chrome.storage.local.set({ startupWindow: "opened" }),
        error => chrome.storage.local.set({ startupWindow: String(error.message) })
      );
    });
    chrome.runtime.onStartup.addListener(() => chrome.storage.local.set({ startup: true }));
    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (sender.url === chrome.runtime.getURL("manifest.json")) chrome.storage.local.set({ leakedClick: true });
      if (message === "listening") reply("worker");
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "sync") chrome.storage.local.set({ syncValue: changes.fixture?.newValue });
      if (area === "local" && changes.ordinary) chrome.storage.local.set({ nativeValue: changes.ordinary.newValue });
    });
    chrome.action.onClicked.addListener(async tab => {
      await chrome.storage.local.set({ actionTab: tab.id });
      await chrome.sidePanel.setOptions({ tabId:tab.id, enabled:true, path:"panel.html" });
      await chrome.sidePanel.open({ tabId:tab.id });
    });
    chrome.contextMenus.onClicked.addListener(async (info, tab) => {
      await chrome.storage.local.set({ info, menuTab: tab.id });
    });
    chrome.webNavigation.onBeforeNavigate.addListener(details => {
      if (details.frameId === 0) chrome.storage.local.set({ before: details });
    });
    chrome.webNavigation.onDOMContentLoaded.addListener(details => {
      if (details.frameId === 0) chrome.storage.local.set({ dom: details });
    });
    chrome.webNavigation.onCommitted.addListener(details => chrome.storage.local.set({ committed: details }),
      { url:[{ hostEquals: "127.0.0.1", pathEquals: "/next" }] });
    chrome.webNavigation.onCompleted.addListener(details => {
      if (details.frameId === 0) chrome.storage.local.set({ completed: details });
    });
    chrome.webNavigation.onHistoryStateUpdated.addListener(details => chrome.storage.local.set({ history: details }));
    chrome.webNavigation.onReferenceFragmentUpdated.addListener(details => chrome.storage.local.set({ anchor: details }));
    chrome.webNavigation.onCreatedNavigationTarget.addListener(details => chrome.storage.local.set({ target: details }));
    chrome.tabs.onActivated.addListener(details => chrome.storage.local.set({ activated: details.tabId }));
    chrome.tabs.onHighlighted.addListener(details => chrome.storage.local.set({ highlighted: details.tabIds }));
    chrome.tabs.onZoomChange.addListener(details => chrome.storage.local.set({ zoom: details }));
    chrome.cookies.onChanged.addListener(details => chrome.storage.local.set({ cookieChange: details }));
    chrome.debugger.onDetach.addListener((target, reason) => chrome.storage.local.set({ detached: { target, reason } }));
    chrome.tabGroups.onMoved.addListener(group => chrome.storage.local.set({ movedGroup: group.id }));
    chrome.notifications.onClicked.addListener(id => chrome.storage.local.set({ notificationClick: id }));
    chrome.notifications.onClosed.addListener((id, byUser) => chrome.storage.local.set({ notificationClosed: [id, byUser] }));
    chrome.sessions.onChanged.addListener(async () => chrome.storage.local.set({ closed: (await chrome.sessions.getRecentlyClosed({ maxResults: 1 }))[0]?.tab.url }));
    chrome.history.onVisited.addListener(details => chrome.storage.local.set({ visited: details }));
    chrome.bookmarks.onCreated.addListener((id, node) => chrome.storage.local.set({ newBookmark: node }));
    chrome.bookmarks.onChanged.addListener((id, changes) => chrome.storage.local.set({ changedBookmark: changes.title }));
    chrome.bookmarks.onMoved.addListener((id, details) => chrome.storage.local.set({ ["moved_" + id]: details.index }));
    chrome.bookmarks.onRemoved.addListener(id => chrome.storage.local.set({ removedBookmark: id }));
    chrome.history.onVisitRemoved.addListener(details => chrome.storage.local.set({ removed: details }));
    chrome.downloads.onCreated.addListener(details => chrome.storage.local.set({ created: details }));
    chrome.downloads.onErased.addListener(id => chrome.storage.local.set({ erased: id }));
    chrome.downloads.onChanged.addListener(details => {
      if (details.state) chrome.storage.local.set({ changed: details });
    });
    chrome.action.setBadgeText({ text: "OK" });
  `);
  fs.mkdirSync(popup);
  fs.writeFileSync(path.join(popup, "manifest.json"), JSON.stringify({
    manifest_version: 3, name: "Popup fixture", version: "1.0", action: { default_popup: "popup.html" },
    permissions: ["scripting"],
    options_ui: { page: "settings.html", open_in_tab: false },
    optional_permissions: ["downloads", "contextMenus", "webNavigation", "bookmarks", "history", "cookies"],
    optional_host_permissions: ["http://127.0.0.1/*"],
  }));
  fs.writeFileSync(path.join(popup, "popup.html"), "<!doctype html><style>body{width:240px;height:120px}</style>Popup");
  fs.writeFileSync(path.join(popup, "temporary.js"), `
    globalThis.extensionOnly = "isolated";
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message === "where") sendResponse({ id: sender.id, title: document.title });
    });
    void 0;
  `);
  fs.writeFileSync(path.join(popup, "settings.html"), '<!doctype html><title>Settings</title><a href="popup.html">Back</a>');
}

app.whenReady().then(async () => {
  // Exercise native events without posting any real system notifications.
  let notice;
  Notification.isSupported = () => true;
  Notification.prototype.show = function() { notice = this; };
  Notification.prototype.close = function() { this.emit("close"); };
  const folder = path.join(dir, "panel"), popupFolder = path.join(dir, "popup");
  if (phase === "install") writeFixtures(folder, popupFolder);
  let releaseImage;
  const external = http.createServer((request, response) => {
    if (request.url === "/pending-image") {
      releaseImage = () => { response.writeHead(204); response.end(); };
      return;
    }
    if (request.url === "/slow") {
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": "1048576" });
      response.write(Buffer.alloc(1024));
      const interval = setInterval(() => response.write(Buffer.alloc(1024)), 100);
      response.on("close", () => clearInterval(interval));
      return;
    }
    if (request.url === "/file") {
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="server.txt"' });
      return response.end("extension download");
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end('<!doctype html><html lang="en"><title>Website</title>Text' +
      (request.url === "/next" ? '<iframe src="/frame"></iframe><img src="/pending-image">' : ""));
  });
  const shell = http.createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<!doctype html><title>Breadboard</title>");
  });
  const origin = await listen(shell), web = await listen(external);
  const browser = session.fromPartition(BROWSER_SESSION_PARTITION);
  const errors = [];
  const externalOpens = [];
  const system = require("electron").shell;
  system.openExternal = async target => { externalOpens.push(target); };
  system.openPath = async target => { externalOpens.push(target); return "Unexpected external application"; };
  let createdWindows = 0;
  app.on("browser-window-created", () => { ++createdWindows; });
  browser.serviceWorkers.on("console-message", (_event, d) => { if (d.level >= 3) { console.error(d.message); errors.push(d.message); } });
  const downloadSettings = new DownloadSettings(dir, path.join(dir, "downloads"));
  downloadSettings.attach(browser);
  const downloads = new BrowserDownloads(dir, { openPath: assert.fail, showItemInFolder: assert.fail });
  downloads.attach(browser);
  const loading = path.join(dir, "loading.html");
  fs.writeFileSync(loading, "<!doctype html>");
  const preload = path.resolve(__dirname, "../../dist/preload/preload.js");
  const createWindow = (main = false) => {
    const window = new BrowserWindow({ show: false, width: 1200, height: 780, webPreferences: { preload, contextIsolation: true, sandbox: true } });
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    window.setSkipTaskbar(true);
    manager.attach(window, true);
    manager.trackSessionWindow(window, main);
    window.showInactive();
    return window;
  };
  const manager = new TabManager({
    unifiedRenderer: true, allowed: { origins: new Set([origin]), localFiles: new Set([pathToFileURL(loading).href]) },
    preloadPath: preload, loadingHtmlPath: () => loading, recoveryHtmlPath: () => loading, theme: () => "light",
    openWindow: (url, privateBrowsing) => {
      assert.equal(url, origin + "/browser", "new product windows can load only the trusted shell");
      assert.equal(privateBrowsing, false);
      const child = createWindow();
      void manager.baseContents(child).loadURL(url);
      return child;
    }, openExternal: url => externalOpens.push(url), log: console.log,
    browserExtensionsConfigDir: dir, browserDownloads: downloads, downloadSettings,
  });
  manager.setBrowserUrl(origin + "/browser");
  for (const key of ["getBrowserBookmarks", "getBrowserRecentSearches"]) ipcMain.handle(IPC_CHANNELS[key], () => []);
  ipcMain.handle(IPC_CHANNELS.getBrowserDownloads, () => downloads.snapshot());
  const window = createWindow(true);
  const host = manager.hosts.get(window.id);
  const detach = manager.detachViewsForQuit.bind(manager);
  manager.detachViewsForQuit = () => {
    detach();
    assert.equal(window.contentView.children.length, 0);
    manager.layout(host);
    assert.equal(window.contentView.children.length, 0, "a late layout must not remount retiring native views");
  };
  assert.ok(await host.unified.whenReady(["app", "web"], 10000));
  const base = manager.baseContents(window);
  await base.loadURL(origin + "/dashboard");
  await until(() => host.shellEnabled, "persistent shell");
  assert.ok(await manager.handleCommand(base, { type: "browser", url: web }));
  const contents = url => webContents.getAllWebContents().find(c => c.getURL() === url && !c.isLoading());
  const page = await until(() => contents(web + "/"), "external page");
  const tab = await until(() => host.tabs.find(t => t.browser?.contents === page && t.browser.ready && !host.pending), "website presented");
  assert.equal(page.getType(), "webview");
  const toolbar = tab.contents;
  const initialPage = await page.capturePage();
  assert.ok(!initialPage.isEmpty());
  const initialBounds = tab.browser.view.getBounds();
  const visibilityEvents = [];
  window.on("show", () => visibilityEvents.push("show"));
  window.on("hide", () => visibilityEvents.push("hide"));
  await page.executeJavaScript("window.visibilityEvents = []; document.addEventListener('visibilitychange',()=>visibilityEvents.push(document.visibilityState))");
  const command = (type, options = {}) => manager.handleCommand(toolbar, { type: "browser-extension-" + type, ...options });
  const load = async folder => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    assert.equal(await command("load"), true);
  };
  // The fixture page is static. Sample every presented frame, including a
  // transient blank frame that would escape a before/after comparison.
  const watchPage = async label => {
    let first, frames = 0, changed = 0;
    const activeId = host.activeId;
    const bounds = tab.browser.view.getBounds();
    const previous = await page.executeJavaScript("window.visibilityEvents.length");
    page.beginFrameSubscription(false, image => {
      const pixels = image.toBitmap();
      first ??= pixels;
      if (!pixels.length || !first.equals(pixels)) ++changed;
      ++frames;
    });
    await until(() => frames > 0, label + " reference frame");
    return async () => {
      await page.capturePage();
      page.endFrameSubscription();
      assert.equal(changed, 0, label + " changed the displayed website");
      assert.equal(host.activeId, activeId);
      assert.deepEqual(tab.browser.view.getBounds(), bounds);
      assert.equal(await page.executeJavaScript("window.visibilityEvents.length"), previous);
      assert.deepEqual(visibilityEvents, []);
      console.log("Verified", frames, "unchanged compositor frames during", label);
    };
  };
  const checkInstall = await watchPage("extension loading");
  if (phase === "install") await load(folder);
  const installed = () => manager.stateFor(toolbar).extensions;
  const fixture = await until(() => installed().find(ext => ext.name === "Panel fixture" && ext.action?.badge === "OK" && ext.action.menus.length),
    "real module worker registered its action and menu");
  const id = fixture.id;
  await checkInstall();
  assert.equal(host.activeId, tab.id);
  assert.deepEqual(visibilityEvents, [], "install must not hide or redisplay the window");
  assert.deepEqual(await page.executeJavaScript("window.visibilityEvents"), []);
  assert.deepEqual(tab.browser.view.getBounds(), initialBounds, "install leaves the page at the same size");
  assert.ok((await page.capturePage()).toBitmap().equals(initialPage.toBitmap()), "install leaves the displayed website unchanged");
  assert.equal(fixture.action.shortcut, "Ctrl+Shift+Period");
  assert.equal(await manager.handleCommand(page, { type: "browser-extension-action", id }), false);
  assert.deepEqual(await page.executeJavaScript("[typeof chrome.downloads, typeof chrome.sidePanel, typeof chrome.webNavigation, typeof chrome.contextMenus]"),
    ["undefined", "undefined", "undefined", "undefined"]);
  const before = tab.browser.view.getBounds();
  const panelUrl = "chrome-extension://" + id + "/panel.html";
  const open = async () => {
    assert.ok(await command("action", { id }));
    return until(() => contents(panelUrl) && manager.viewChildren(window).find(view => view.webContents === contents(panelUrl)), "action opened docked panel");
  };
  let panel = await open();
  const evaluate = script => panel.webContents.executeJavaScript(script);
  const saved = key => evaluate("chrome.storage.local.get(" + JSON.stringify(key) + ").then(s=>s[" + JSON.stringify(key) + "])");
  assert.deepEqual(await evaluate("[typeof window.breadboardDesktop,typeof require,typeof process]"), ["undefined", "undefined", "undefined"]);
  panel.webContents.focus();
  await evaluate("document.querySelector('textarea').focus()");
  await panel.webContents.insertText("type in the panel");
  assert.equal(await evaluate("document.querySelector('textarea').value"), "type in the panel");
  assert.equal(await saved("reason"), "install");
  assert.match(await saved("startupWindow"), /user gesture/);
  assert.equal(await saved("actionTab"), page.id);
  assert.equal(await evaluate("chrome.runtime.sendMessage('listening')"), "worker");
  assert.equal(await saved("leakedClick"), undefined);
  await until(() => !contents("chrome-extension://" + id + "/manifest.json"), "no retained gesture document");
  const fileApi = `(async () => {
    const request = (object, method, ...args) => new Promise((ok, fail) => object[method](...args, ok, fail));
    const area = await request(window, "webkitRequestFileSystem", 1, 5000);
    const dir = await request(area.root, "getDirectory", "exports", {create:true});
    const file = await request(dir, "getFile", "item.txt", {create:true});
    const writer = await request(file, "createWriter");
    const write = data => new Promise((resolve,reject) => {
      writer.onerror = () => reject(writer.error);
      writer.onwriteend = () => resolve();
      writer.write(new Blob([data], {type:"text/plain"}));
    });
    await write("abc");
    writer.seek(1);
    await write("Z");
    const moved = await request(file, "moveTo", dir, "renamed.txt");
    const result = await (await request(moved, "file")).text();
    const url = moved.toURL();
    const readBack = await (await fetch(url)).text();
    const reader = dir.createReader();
    const list = (await request(reader, "readEntries")).map(item=>item.name);
    const empty = await request(reader, "readEntries");
    await request(moved, "remove");
    await request(dir, "remove");
    return [result,list,empty,readBack,url.startsWith("filesystem:" + location.origin + "/persistent/")];
  })()`;
  assert.deepEqual(await evaluate(fileApi), ["aZc",["renamed.txt"],[],"aZc",true]);
  assert.equal(await page.executeJavaScript("typeof window.__extensionRequest"), "undefined");
  assert.equal(await evaluate("typeof (globalThis.browser ?? chrome).permissions.onRemoved.addListener"), "function");
  if (phase === "install") {
    await evaluate("chrome.storage.sync.set({fixture:123})");
    await until(async () => await saved("syncValue") === 123, "extension storage change event across frames");
    await evaluate("chrome.storage.local.set({ordinary:456})");
    await until(async () => await saved("nativeValue") === 456, "native storage events preserved");
    assert.equal(await saved("fixture"), undefined);
    assert.equal(await evaluate("chrome.notifications.create('notice', {type:'basic', title:'Ready', message:'One tab'})"), "notice");
    assert.ok(notice.title.includes("Panel fixture"));
    assert.equal(await evaluate("chrome.notifications.update('notice', {message:'Two tabs'})"), true);
    assert.equal(notice.body, "Two tabs");
    assert.deepEqual(await evaluate("chrome.notifications.getAll()"), { notice: true });
    notice.emit("click");
    await until(async () => (await saved("notificationClick")) === "notice", "notification click");
    assert.equal(await evaluate("chrome.notifications.clear('notice')"), true);
    await until(() => saved("notificationClosed"), "notification close");
    assert.deepEqual(await saved("notificationClosed"), ["notice", false]);
    assert.deepEqual(await evaluate("chrome.notifications.getAll()"), {});
    await evaluate("chrome.scripting.registerContentScripts([{id:'test-script',matches:['http://127.0.0.1/*'],js:['content.js']}])");
    await assert.rejects(evaluate("chrome.scripting.unregisterContentScripts({ids:['test-script','missing']})"), /Nonexistent/);
    assert.equal((await evaluate("chrome.scripting.getRegisteredContentScripts({ids:['test-script']})")).length, 1);
    await evaluate("chrome.scripting.unregisterContentScripts({ids:['test-script']})");
    await evaluate("chrome.scripting.unregisterContentScripts({ids:['test-script']})");
    assert.deepEqual(await evaluate("chrome.scripting.getRegisteredContentScripts({ids:['test-script']})"), []);
  }
  assert.deepEqual(await evaluate("new Promise(r=>chrome.storage.sync.get({fixture:0},r))"), { fixture: 123 });
  assert.ok(tab.browser.view.getBounds().width < before.width);
  assert.equal(tab.browser.view.getBounds().x + tab.browser.view.getBounds().width, panel.getBounds().x);
  assert.equal((await evaluate("chrome.windows.getCurrent()")).id, window.id);
  const tabs = await evaluate("chrome.tabs.query({currentWindow:true,active:true})");
  assert.deepEqual(tabs.map(t => [t.id, t.url, t.windowId]), [[page.id, web + "/", window.id]]);
  assert.equal(await evaluate("new Promise(resolve=>chrome.tabs.get(" + page.id + ",tab=>resolve(tab.url)))"), web + "/");
  assert.match(await evaluate("new Promise(resolve=>chrome.tabs.get(-999,()=>resolve(chrome.runtime.lastError?.message)))"), /Unknown browser tab/);
  assert.equal(await evaluate("typeof chrome.runtime.lastError"), "undefined");
  assert.equal((await evaluate("chrome.scripting.executeScript({target:{tabId:" + page.id + "},func:()=>document.title})"))[0].result, "Website");
  assert.equal((await evaluate("chrome.runtime.getContexts({contextTypes:['SIDE_PANEL']})"))[0].windowId, window.id);
  assert.equal(createdWindows, 1, "extension startup and activation never created another OS window");
  if (phase === "install") {
    assert.deepEqual(await evaluate("chrome.storage.managed.get({policy:'default'})"), { policy: "default" });
    assert.equal(await evaluate("chrome.tabs.detectLanguage()"), "en");
    const capture = await evaluate("chrome.tabs.captureVisibleTab({format:'png'}).then(data=>data.slice(0,30))");
    assert.ok(capture.startsWith("data:image/png;base64,iVBOR"));
    await evaluate("chrome.tabs.setZoom(1.25)");
    await until(async () => (await saved("zoom"))?.newZoomFactor === 1.25, "zoom event");
    await evaluate("chrome.tabs.setZoom(0)");
    assert.equal(await evaluate("chrome.tabs.getZoom()"), 1);
    const cookie = { name: "fixture", url: web + "/", value: "temporary", path: "/" };
    const readCookie = "chrome.cookies.get(" + JSON.stringify({ url: cookie.url, name: cookie.name }) + ")";
    assert.equal((await evaluate("chrome.cookies.set(" + JSON.stringify(cookie) + ")")).value, "temporary");
    assert.equal((await evaluate(readCookie)).storeId, "0");
    await until(async () => (await saved("cookieChange"))?.cookie.name === "fixture", "cookie creation event");
    assert.deepEqual((await evaluate("chrome.cookies.getAllCookieStores()"))[0].tabIds, [page.id]);
    await assert.rejects(evaluate("chrome.cookies.get({name:'fixture',url:'https://other.invalid'})"), /host permission/);
    await assert.rejects(evaluate("chrome.cookies.getAll({storeId:'1'})"), /cookie store/);
    await evaluate("chrome.cookies.remove(" + JSON.stringify({ url: cookie.url, name: cookie.name }) + ")");
    await until(async () => (await saved("cookieChange"))?.removed, "cookie removal event");
    assert.equal(await evaluate(readCookie), null);

    const callback = await evaluate("chrome.identity.getRedirectURL('done')");
    assert.equal(callback, "https://" + id + ".chromiumapp.org/done");
    const requests = [];
    browser.protocol.handle("https", request => {
      requests.push(request.url);
      if (request.url === "https://provider.test/redirect") return Response.redirect(callback + "?code=fixture");
      if (request.url === "https://provider.test/wrong") return Response.redirect("https://other.chromiumapp.org/done");
      return new Response("<!doctype html>Sign in", { headers: { "content-type": "text/html" } });
    });
    try {
      const checkSilent = await watchPage("silent sign-in");
      const flow = path => evaluate("chrome.identity.launchWebAuthFlow({url:'https://provider.test/" + path + "',interactive:false})");
      assert.equal(await flow("redirect"), callback + "?code=fixture");
      await assert.rejects(flow("wrong"), /Invalid authentication redirect/);
      await assert.rejects(flow("need-user"), /interaction required/);
      await checkSilent();
      assert.ok(!requests.some(url => url.includes(".chromiumapp.org/")), "callback never went over the network");
      const refusal = "https://accounts.google.com/signin/rejected?continue=https%3A%2F%2Fprovider.test";
      const inApp = await evaluate("chrome.tabs.create(" + JSON.stringify({ active: false, url: refusal }) + ")");
      const guest = await until(() => contents(refusal), "extension sign-in stays in Breadboard");
      assert.equal(guest.id, inApp.id);
      assert.equal(guest.session, browser);
      assert.deepEqual(externalOpens, []);
      await evaluate("chrome.tabs.remove(" + inApp.id + ")");
      assert.equal(createdWindows, 1);
      assert.equal(host.activeId, tab.id);
      assert.equal((await evaluate("chrome.tabs.query({})")).length, 1);
      console.log("Verified silent web authentication without a window or foreground tab");
      const interact = async () => {
        panel.webContents.sendInputEvent({ type: "keyDown", keyCode: "Home" });
        await evaluate("window.flow = chrome.identity.launchWebAuthFlow({url:'https://provider.test/authorize?state=private',interactive:true}).catch(e=>e.message); void 0");
        return until(() => !host.pending && contents("https://provider.test/authorize?state=private"), "interactive sign-in tab");
      };
      const provider = await interact();
      assert.equal(createdWindows, 1);
      assert.deepEqual((await evaluate("chrome.tabs.query({})")).map(t => t.id), [page.id]);
      assert.ok(!(await evaluate("chrome.debugger.getTargets()")).some(t => t.tabId === provider.id));
      assert.ok(!manager.browserHistory.snapshot().items.some(item => item.url.includes("state=private")));
      await provider.executeJavaScript("location.href=" + JSON.stringify(callback + "?code=interactive"));
      assert.equal(await evaluate("window.flow"), callback + "?code=interactive");
      await until(() => provider.isDestroyed() && !host.pending && host.activeId === tab.id && panel.getVisible(), "return after interactive sign-in");
      assert.ok(!requests.some(url => url.includes(".chromiumapp.org/")));
      assert.ok(!host.closedTabs.some(item => item.url.includes("state=private")));
      const repurposed = await interact();
      const authTab = host.tabs.find(t => t.browser?.contents === repurposed);
      assert.ok(manager.navigateBrowser(host, authTab, web + "/chosen"));
      assert.match(await evaluate("window.flow"), /canceled/);
      await until(() => contents(web + "/chosen") === repurposed, "manual navigation keeps its tab");
      assert.ok(manager.closeTab(host, authTab.id));
      await until(() => !host.pending && host.activeId === tab.id && panel.getVisible(), "panel visible after a canceled sign-in");
      assert.equal(createdWindows, 1);
      console.log("Verified temporary sign-in state is excluded from history and recently closed tabs");
    } finally { browser.protocol.unhandle("https"); }

    const permissionPrompts = [];
    let response = 1;
    dialog.showMessageBox = async (target, options) => {
      assert.equal(target, window);
      assert.equal(options.defaultId, options.cancelId);
      assert.ok(options.detail.includes(id));
      permissionPrompts.push(options);
      return { response };
    };
    const debuggerTarget = "{tabId:" + page.id + "}";
    assert.ok((await evaluate("chrome.debugger.getTargets()")).some(t => t.tabId === page.id));
    const attach = () => evaluate("chrome.debugger.attach(" + debuggerTarget + ",'1.3')");
    const gesture = () => panel.webContents.sendInputEvent({ type: "keyDown", keyCode: "Home" });
    gesture();
    await assert.rejects(attach(), /denied/);
    assert.ok(!page.debugger.isAttached());
    assert.equal(permissionPrompts.length, 1);
    response = 0;
    await attach();
    const inspect = method => evaluate("chrome.debugger.sendCommand(" + debuggerTarget + "," + JSON.stringify(method) + ")");
    assert.ok((await inspect("Page.getLayoutMetrics")).cssLayoutViewport.clientWidth > 0);
    await assert.rejects(inspect("Browser.getVersion"), /Unsupported debugger command/);
    const stop = installed().find(ext => ext.id === id).action.menus.find(item => item.title === "Stop page control");
    assert.ok(await command("action", { id, menuId: stop.id }));
    await until(async () => (await saved("detached"))?.reason === "canceled_by_user", "user stops page control");
    assert.equal(page.debugger.isAttached(), false);
    await assert.rejects(inspect("Page.getLayoutMetrics"), /not attached/);
    gesture();
    assert.ok(await evaluate("chrome.permissions.request({permissions:['downloads.open']})"));
    assert.ok(await evaluate("chrome.permissions.contains({permissions:['downloads.open']})"));
    assert.ok(!externalOpens.length);
    const secondSite = http.createServer((_request, result) => result.end("<!doctype html><title>Another site</title>"));
    const secondOrigin = await listen(secondSite);
    gesture();
    await attach();
    await page.loadURL(secondOrigin + "/separate-site");
    await until(async () => (await saved("detached"))?.reason === "target_closed", "debugger disconnected after a site change");
    assert.equal(page.debugger.isAttached(), false);
    await assert.rejects(evaluate("chrome.tabs.captureVisibleTab()"), /activeTab/);
    await page.loadURL(web + "/");
    await assert.rejects(evaluate("chrome.tabs.captureVisibleTab()"), /activeTab/);
    secondSite.close();

    writeBrowserBookmarks(dir, "current", [{ title: "Current", url: web + "/saved", iconUrl: web + "/icon" }]);
    writeBrowserBookmarks(dir, "other", [{ title: "Other", url: web + "/other-saved", iconUrl: web + "/icon" }]);
    assert.ok(await manager.handleCommand(toolbar, { type: "browser-shell-context", ownerKey: "current" }));
    const [root] = await evaluate("chrome.bookmarks.getTree()");
    const [link] = root.children[0].children;
    assert.equal(root.children[0].children.length, 1);
    assert.equal(link.url, web + "/saved");
    assert.deepEqual(await evaluate("chrome.bookmarks.get(" + JSON.stringify(link.id) + ")"), [link]);
    assert.deepEqual(await evaluate("chrome.bookmarks.search('Other')"), []);
    assert.deepEqual(await evaluate("chrome.bookmarks.getRecent(1)"), [link]);
    const add = "chrome.bookmarks.create(" + JSON.stringify({ title: "Test", url: web + "/bookmark" }) + ")";
    gesture();
    response = 1;
    await assert.rejects(evaluate(add), /denied/);
    assert.equal(readBrowserBookmarks(dir, "current").length, 1);
    response = 0;
    const bookmark = await evaluate(add);
    await until(async () => (await saved("newBookmark"))?.id === bookmark.id, "bookmark added");
    const bookmarkId = JSON.stringify(bookmark.id);
    assert.equal(bookmark.parentId, "1");
    assert.equal(readBrowserBookmarks(dir, "current")[1].title, "Test");
    await evaluate("chrome.bookmarks.update(" + bookmarkId + ",{title:'Updated'})");
    await until(async () => (await saved("changedBookmark")) === "Updated", "bookmark renamed");
    await evaluate("chrome.bookmarks.move(" + bookmarkId + ",{index:0})");
    await until(async () => (await saved("moved_" + bookmark.id)) === 0, "bookmark moved");
    await evaluate("chrome.bookmarks.remove(" + bookmarkId + ")");
    await until(async () => (await saved("removedBookmark")) === bookmark.id, "bookmark removed");
    await assert.rejects(evaluate("chrome.bookmarks.removeTree('1')"), /Unknown bookmark/);
    await assert.rejects(evaluate("chrome.bookmarks.create({url:'file:///bad'})"), /Invalid bookmark URL/);
    assert.equal(readBrowserBookmarks(dir, "current").length, 1);
    assert.equal(readBrowserBookmarks(dir, "other")[0].url, web + "/other-saved");
    assert.ok(await command("action", { id, menuId: "option" }));
    await until(async () => (await saved("info"))?.checked, "action checkbox toggled");
    await evaluate(`(async () => {
      await new Promise(resolve => chrome.contextMenus.create({id: "updated", title: "Updated", contexts: ["action"]}, resolve));
      await chrome.contextMenus.update("updated", {onclick: info => window.updatedMenu = info.menuItemId});
      const noop = () => {};
      chrome.contextMenus.onClicked.addListener(noop);
      chrome.contextMenus.onClicked.removeListener(noop);
    })()`);
    assert.ok(await command("action", { id, menuId: "updated" }));
    await until(async () => (await evaluate("window.updatedMenu")) === "updated", "updated per-item menu callback");
    await evaluate("chrome.contextMenus.remove('updated')");
    assert.equal(await evaluate("chrome.contextMenus.onClicked.hasListeners()"), false);
    let captured;
    const original = Menu.prototype.popup;
    Menu.prototype.popup = function () { captured = this; };
    try {
      page.emit("context-menu", { preventDefault() {} }, {
        pageURL: page.getURL(), frameURL: page.getURL(), formControlType: "none", selectionText: "sample",
        linkURL: "", linkText: "", srcURL: "", mediaType: "none", mediaFlags: {}, isEditable: false, editFlags: { canCopy: true },
      });
      const item = captured.items.find(candidate => candidate.label === "Test sample");
      assert.ok(item, "registered item appears in the native page menu");
      item.click();
    } finally { Menu.prototype.popup = original; }
    await until(async () => (await saved("info"))?.selectionText === "sample", "page menu click");
    assert.equal(await saved("menuTab"), page.id);
    const loadingNext = page.loadURL(web + "/next");
    await until(async () => releaseImage && (await saved("dom"))?.url === web + "/next", "DOM event during an unfinished load");
    assert.equal((await saved("before")).url, web + "/next");
    assert.ok((await saved("before")).timeStamp <= (await saved("committed")).timeStamp);
    assert.ok((await saved("committed")).timeStamp <= (await saved("dom")).timeStamp);
    assert.notEqual((await saved("completed"))?.url, web + "/next");
    releaseImage();
    await loadingNext;
    await until(async () => (await saved("completed"))?.url === web + "/next", "navigation completed");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"))).content_scripts[0].js, ["content.js"]);
    assert.equal(fs.existsSync(path.join(folder, "breadboard-content-storage.js")), false);
    await until(async () => (await evaluate("chrome.storage.sync.get('fromScript')")).fromScript, "content script wrote sync setting");
    assert.equal(await page.executeJavaScript("document.documentElement.dataset.savedSetting"), "123");
    await evaluate("chrome.storage.sync.set({live:'updated'})");
    await until(async () => await page.executeJavaScript("document.documentElement.dataset.live") === "updated", "content script received sync changes");
    assert.equal((await saved("committed")).tabId, page.id);
    const frames = await evaluate("chrome.webNavigation.getAllFrames({tabId:" + page.id + "})");
    assert.equal(frames.find(f => f.frameId === 0).url, web + "/next");
    const subframe = frames.find(f => f.frameId !== 0);
    assert.equal(subframe.parentDocumentId, frames.find(f => f.frameId === 0).documentId);
    assert.deepEqual(await evaluate("chrome.webNavigation.getFrame({documentId:" + JSON.stringify(subframe.documentId) + "})"), subframe);
    assert.equal(frames.find(f => f.url.endsWith("/frame")).parentFrameId, 0);
    await page.executeJavaScript('history.pushState({}, "", "/route"); location.hash = "part";');
    await until(async () => (await saved("anchor"))?.url === web + "/route#part", "fragment change");
    assert.equal((await saved("history")).url, web + "/route");
    await until(async () => (await saved("visited"))?.url === web + "/route#part", "history visit event");
    const [visited] = await evaluate("chrome.history.search({text:'route#part'})");
    assert.equal(visited.id, (await saved("visited")).id);
    assert.equal(visited.url, web + "/route#part");
    assert.equal((await evaluate("chrome.history.getVisits(" + JSON.stringify({ url: visited.url }) + ")"))[0].id, visited.id);
    assert.ok(await evaluate("chrome.topSites.get().then(items=>items.some(item=>item.url.endsWith('/route#part')))"));
    assert.ok(manager.browserHistory.command({ type: "remove", url: visited.url }));
    await until(async () => (await saved("removed"))?.urls.includes(visited.url), "history removal event");
    assert.equal((await saved("committed")).url, web + "/next", "URL filters exclude subframes");

    const download = () => evaluate("chrome.downloads.download(" + JSON.stringify({ url: web + "/file", filename: "reports/result.txt" }) + ")");
    const downloadId = await download();
    await until(async () => (await saved("changed"))?.state?.current === "complete", "download completion event");
    assert.equal((await saved("created")).id, downloadId);
    const [downloaded] = await evaluate("chrome.downloads.search({id:" + downloadId + "})");
    assert.equal(downloaded.state, "complete");
    assert.equal(downloaded.filename, path.join(dir, "downloads", "reports", "result.txt"));
    assert.equal(fs.readFileSync(downloaded.filename, "utf8"), "extension download");
    assert.equal(downloads.snapshot().items[0].savePath, downloaded.filename);
    assert.match(await evaluate("chrome.downloads.getFileIcon(" + downloadId + ",{size:16})"), /^data:image\/png/);
    await assert.rejects(evaluate("chrome.downloads.open(" + downloadId + ")"), /PDF/);
    await download();
    await until(() => downloads.snapshot().items.some(item => item.filename === "result (1).txt" && item.state === "completed"),
      "duplicate names do not overwrite");
    const lookup = id => evaluate("chrome.downloads.search({id:" + id + "}).then(rows=>rows[0])");
    const dataId = await evaluate("chrome.downloads.download({url:'data:text/plain,test%20export', filename:'export.txt'})");
    await until(async () => (await lookup(dataId))?.state === "complete", "data URL download");
    assert.equal(fs.readFileSync((await lookup(dataId)).filename, "utf8"), "test export");
    const dataEntry = downloads.snapshot().items.find(item => item.filename === "export.txt");
    assert.ok((await downloads.command({type:"remove", id:dataEntry.id})).ok);
    await until(async () => (await saved("erased")) === dataId, "removing an entry also clears extension history");
    assert.equal(await lookup(dataId), undefined);
    assert.equal(fs.readFileSync(dataEntry.savePath, "utf8"), "test export");
    const blobId = await evaluate(`(async () => {
      const url = URL.createObjectURL(new Blob(["blob export"], { type: "text/plain" }));
      try { return await chrome.downloads.download({url, filename:"blob-export.txt"}); }
      finally { URL.revokeObjectURL(url); }
    })()`);
    await until(async () => (await lookup(blobId))?.state === "complete", "extension blob download");
    assert.equal(fs.readFileSync((await lookup(blobId)).filename, "utf8"), "blob export");
    await assert.rejects(evaluate("chrome.downloads.download({url:'blob:https://example.test/other'})"), /download URL/);
    const slowId = await evaluate("chrome.downloads.download(" + JSON.stringify({ url: web + "/slow", filename: "slow.bin" }) + ")");
    await evaluate("chrome.downloads.pause(" + slowId + ")");
    await until(async () => (await lookup(slowId))?.paused, "paused transfer");
    await evaluate("chrome.downloads.resume(" + slowId + ")");
    await until(async () => !(await lookup(slowId)).paused, "resumed transfer");
    await evaluate("chrome.downloads.cancel(" + slowId + ")");
    await until(async () => (await lookup(slowId))?.error === "USER_CANCELED", "canceled transfer");
    await until(async () => (await saved("changed"))?.state?.current === "interrupted", "download cancellation event");
    assert.equal(fs.existsSync(path.join(dir, "downloads", "slow.bin")), false);
    await assert.rejects(evaluate("chrome.downloads.download({url:'file:///bad'})"), /download URL/);
    await assert.rejects(evaluate("chrome.tabs.update(" + page.id + ",{url:'javascript:alert(1)'})"), /HTTP/);
    await assert.rejects(evaluate("chrome.sidePanel.setOptions({path:'https://example.test/evil'})"), /own pages/);
    await assert.rejects(evaluate("chrome.windows.remove(" + window.id + ")"), /own browser windows/);
    await assert.rejects(evaluate("chrome.tabs.create({url:'chrome-extension://" + "c".repeat(32) + "/foreign.html'})"), /own pages/);
    const documentTab = await evaluate("chrome.tabs.create({url:'document.html',active:false})");
    const documentPage = await until(() => contents("chrome-extension://" + id + "/document.html"), "owned extension page in browser");
    assert.equal(documentPage.id, documentTab.id);
    assert.equal((await documentPage.executeJavaScript("chrome.tabs.getCurrent()")).id, documentTab.id);
    const [context] = await evaluate("chrome.runtime.getContexts({contextTypes:['TAB'],tabIds:[" + documentTab.id + "]})");
    assert.equal(context.documentUrl, documentTab.url);
    assert.equal(context.windowId, window.id);
    assert.equal((await evaluate("chrome.runtime.getContexts({contextIds:[" + JSON.stringify(context.contextId) + "]})")).length, 1);
    const allContexts = await evaluate("chrome.runtime.getContexts({})");
    const background = allContexts.find(item => item.contextType === "BACKGROUND");
    assert.ok(background);
    assert.equal(background.frameId, -1);
    assert.equal(background.tabId, -1);
    assert.ok(allContexts.some(item => item.contextId === context.contextId));
    assert.deepEqual(await evaluate("new Promise(resolve => chrome.runtime.getContexts({contextTypes:['BACKGROUND']},resolve))"), [background]);
    assert.deepEqual(await evaluate("chrome.runtime.getContexts({documentIds:[" + JSON.stringify(context.documentId) + "]})"), [context]);
    assert.deepEqual(await evaluate("chrome.runtime.getContexts({incognito:true})"), []);
    await evaluate("chrome.offscreen.createDocument({url:'panel.html', reasons:['DOM_PARSER'], justification:'Check extension view ownership'})");
    const [offscreen] = await evaluate("chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})");
    assert.equal(offscreen.documentUrl, "chrome-extension://" + id + "/panel.html");
    assert.equal(offscreen.windowId, -1);
    assert.equal(offscreen.frameId, 0);
    assert.notEqual(offscreen.documentId, offscreen.contextId);
    assert.deepEqual(await evaluate("chrome.runtime.getContexts({contextIds:[" + JSON.stringify(offscreen.contextId) + "]})"), [offscreen]);
    await evaluate("chrome.offscreen.closeDocument()");
    await until(async () => !(await evaluate("chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})")).length, "offscreen document closed");
    assert.deepEqual(await evaluate("chrome.runtime.getContexts({contextTypes:['POPUP']})"), []);
    assert.deepEqual(await documentPage.executeJavaScript("[typeof window.breadboardDesktop,typeof require,typeof process]"), ["undefined","undefined","undefined"]);
    await evaluate("chrome.tabs.remove(" + documentTab.id + ")");

    const other = await evaluate("chrome.tabs.create({active:false,url:" + JSON.stringify(web + "/other") + "})");
    await until(() => contents(web + "/other"), "background tab");
    const group = await evaluate("chrome.tabs.group({tabIds:[" + other.id + "]})");
    const groupInfo = await evaluate("chrome.tabGroups.update(" + group + ",{title:'Reference',color:'blue'})");
    assert.equal(groupInfo.title, "Reference");
    assert.equal(groupInfo.color, "blue");
    await evaluate("chrome.tabGroups.move(" + group + ",{index:0})");
    await until(async () => await saved("movedGroup") === group, "tab group moved");
    assert.equal((await evaluate("chrome.tabs.get(" + other.id + ")")).index, 0);
    assert.deepEqual((await evaluate("chrome.tabs.query({groupId:" + group + "})")).map(t => t.id), [other.id]);
    await evaluate("chrome.tabs.ungroup(" + other.id + ")");
    assert.deepEqual(await evaluate("chrome.tabGroups.query({})"), []);
    await evaluate("chrome.tabs.highlight({tabs:0})");
    await until(() => !host.pending && !panel.getVisible(), "tab-specific panel hidden after switching");
    await until(async () => (await saved("highlighted"))?.[0] === other.id, "highlighted tab");
    await evaluate("chrome.tabs.update(" + page.id + ",{active:true})");
    await until(() => !host.pending && panel.getVisible(), "panel restored on owner tab");
    await evaluate("chrome.tabs.remove(" + other.id + ")");
    await until(async () => (await saved("closed")) === web + "/other", "sessions event and recently closed tab");
    const sessionId = (await evaluate("chrome.sessions.getRecentlyClosed({maxResults:1})"))[0].tab.sessionId;
    const restored = await evaluate("chrome.sessions.restore(" + JSON.stringify(sessionId) + ")");
    await until(() => contents(web + "/other")?.id === restored.tab.id, "restore a closed tab by stable ID");
    await assert.rejects(evaluate("chrome.sessions.restore(" + JSON.stringify(sessionId) + ")"), /No matching/);
    await evaluate("chrome.tabs.remove(" + restored.tab.id + ")");
    await until(() => !host.pending && panel.getVisible(), "panel restored after closing restored tab");
    assert.deepEqual((await evaluate("chrome.tabs.query({})")).map(t => t.id), [page.id]);
    const blank = await evaluate("chrome.tabs.create({active:false,openerTabId:" + page.id + "})");
    assert.equal(blank.openerTabId, page.id);
    assert.equal(blank.url, "about:blank");
    const blankContents = webContents.fromId(blank.id);
    assert.equal(blankContents.session, browser);
    assert.equal(await blankContents.executeJavaScript("typeof window.breadboardDesktop"), "undefined");
    await evaluate("chrome.tabs.update(" + blank.id + ",{url:" + JSON.stringify(web + "/from-blank") + "})");
    await until(() => contents(web + "/from-blank") === blankContents, "blank tab navigated safely");
    await evaluate("chrome.tabs.remove(" + blank.id + ")");
    await page.executeJavaScript("void window.open('/child', '_blank')", true);
    const childTab = await until(() => contents(web + "/child"), "new tab from a link");
    await until(async () => (await saved("target"))?.tabId === childTab.id, "navigation target event");
    assert.equal((await saved("target")).sourceTabId, page.id);
    await evaluate("chrome.tabs.remove(" + childTab.id + ")");
    await until(() => !host.pending && panel.getVisible(), "source page restored");
    assert.equal(createdWindows, 1, "page links, panels, tabs and background work share the Breadboard window");
    gesture();
    const opened = await evaluate("chrome.windows.create({url:" + JSON.stringify(web + "/window") + "})");
    const child = await until(() => contents(web + "/window"), "website in new window");
    assert.equal(child.session, browser);
    assert.equal(opened.tabs[0].id, child.id);
    assert.equal(await child.executeJavaScript("typeof window.breadboardDesktop"), "undefined");
    await evaluate("chrome.windows.remove(" + opened.id + ")");
    await until(() => !BrowserWindow.fromId(opened.id), "closing only a window the extension created");
    const privateTab = manager.openBrowserTab(host, web + "/private", true, undefined, undefined, undefined, manager.privateBrowserPartition());
    const privatePage = await until(() => contents(web + "/private"), "private page");
    assert.notEqual(privatePage.session, browser);
    assert.deepEqual(privatePage.session.extensions.getAllExtensions(), []);
    assert.deepEqual((await evaluate("chrome.tabs.query({})")).map(t => t.id), [page.id]);
    await assert.rejects(evaluate("chrome.webNavigation.getAllFrames({tabId:" + privatePage.id + "})"), /Unknown browser tab/);
    await assert.rejects(evaluate("chrome.tabs.update(" + privatePage.id + ",{active:true})"), /Unknown browser tab/);
    await assert.rejects(evaluate("chrome.debugger.attach({tabId:" + privatePage.id + "},'1.3')"), /Unknown browser tab/);
    assert.ok(!(await evaluate("chrome.cookies.getAllCookieStores()"))[0].tabIds.includes(privatePage.id));
    assert.notEqual((await saved("completed")).url, web + "/private");
    assert.ok(manager.closeTab(host, privateTab.id));
    const firstPanel = panel.webContents;
    firstPanel.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    await until(() => firstPanel.isDestroyed() && tab.browser.view.getBounds().width === before.width, "dismissal restores website width");

    await load(popupFolder);
    const popupFixture = installed().find(ext => ext.name === "Popup fixture");
    const popupId = popupFixture.id;
    assert.ok(popupFixture.hasOptions);
    assert.ok(await command("options", { id: popupId }));
    const settings = await until(() => contents("chrome-extension://" + popupId + "/settings.html"), "extension settings page");
    assert.equal(await settings.executeJavaScript("typeof window.breadboardDesktop"), "undefined");
    await settings.executeJavaScript("document.querySelector('a').click()", true);
    await until(() => settings.getURL().endsWith("/popup.html") && !settings.isLoading(), "settings can navigate to their own pages");
    settings.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    await until(() => settings.isDestroyed(), "close settings");
    assert.ok(await command("action", { id: popupId }));
    const popup = await until(() => contents("chrome-extension://" + popupId + "/popup.html"), "default popup");
    assert.equal((await popup.executeJavaScript("chrome.runtime.getContexts({contextTypes:['POPUP']})"))[0].windowId, window.id);
    assert.deepEqual(await popup.executeJavaScript("chrome.runtime.getContexts({contextTypes:['SIDE_PANEL']})"), []);
    assert.deepEqual(await popup.executeJavaScript("[typeof chrome.downloads,typeof chrome.contextMenus,typeof chrome.webNavigation]"),
      ["undefined", "undefined", "undefined"]);
    assert.equal(await popup.executeJavaScript("chrome.permissions.contains({permissions:['downloads']})"), false);
    assert.deepEqual(await popup.executeJavaScript("[typeof chrome.history, typeof chrome.bookmarks]"), ["undefined", "undefined"]);
    assert.deepEqual(await popup.executeJavaScript("chrome.tabs.query({active:true}).then(t=>[t[0].id, typeof t[0].url,typeof t[0].title])"),
      [page.id, "undefined", "undefined"]);
    await assert.rejects(popup.executeJavaScript("chrome.tabs.captureVisibleTab()"), /activeTab/);
    dialog.showMessageBox = async (_window, options) => {
      assert.ok(options.detail.includes(popupId));
      return { response: 0 };
    };
    const optional = "{permissions:['cookies','history'],origins:['http://127.0.0.1/*']}";
    const script = "chrome.scripting.executeScript({target:{tabId:" + page.id + "},func:()=>document.title})";
    await assert.rejects(popup.executeJavaScript(script), /access/);
    assert.ok(await popup.executeJavaScript("chrome.permissions.request(" + optional + ")"));
    await popup.executeJavaScript("window.cachedCookies = chrome.cookies; void 0");
    assert.equal(await popup.executeJavaScript("typeof chrome.history.search"), "function");
    assert.equal(await popup.executeJavaScript(readCookie), null);
    const target = "{tabId:" + page.id + "}";
    assert.equal((await popup.executeJavaScript(script))[0].result, "Website");
    await popup.executeJavaScript("chrome.scripting.executeScript({target:" + target + ", files:['temporary.js']})");
    assert.deepEqual(await page.executeJavaScript("[typeof window.extensionOnly,typeof window.__extensionRequest]"), ["undefined","undefined"]);
    assert.deepEqual(await popup.executeJavaScript("chrome.tabs.sendMessage(" + page.id + ",'where')"), { id: popupId, title: "Website" });
    await popup.executeJavaScript("chrome.runtime.onMessage.addListener((m, sender, reply) => { if(m === 'ping') reply(sender.tab.id); })");
    const send = "chrome.scripting.executeScript({target:" + target + ",func:()=>chrome.runtime.sendMessage('ping')})";
    assert.equal((await popup.executeJavaScript(send))[0].result, page.id);
    const css = "{target:" + target + ",css:'body { --example-value: on; }'}";
    await popup.executeJavaScript("chrome.scripting.insertCSS(" + css + ")");
    const customStyle = () => page.executeJavaScript("getComputedStyle(document.body).getPropertyValue('--example-value').trim()");
    assert.equal(await customStyle(), "on");
    await popup.executeJavaScript("chrome.scripting.removeCSS(" + css + ")");
    assert.equal(await customStyle(), "");
    await assert.rejects(popup.executeJavaScript("chrome.scripting.executeScript({target:" + target + ",files:['file:///bad.js']})"));
    assert.ok(await popup.executeJavaScript("chrome.permissions.remove(" + optional + ")"));
    await assert.rejects(popup.executeJavaScript(script), /access/);
    assert.equal(await popup.executeJavaScript("typeof chrome.cookies"), "undefined");
    await assert.rejects(popup.executeJavaScript("window.cachedCookies.getAll({})"), /Missing extension permission/);
    console.log("Verified optional grants, revocation and stale API references");
    assert.ok(await command("remove", { id: popupId }));
    await until(() => popup.isDestroyed(), "removal closes popup");
    // This worker has no permanent host permissions. A toolbar click can
    // activate one script, but an ordinary event on the next page cannot.
    const temporary = path.join(dir, "current-tab");
    fs.mkdirSync(temporary);
    fs.writeFileSync(path.join(temporary, "manifest.json"), JSON.stringify({
      manifest_version: 3, name: "Current tab", version: "1", action: {},
      background: { service_worker: "worker.js" }, permissions: ["scripting", "activeTab"],
    }));
    fs.writeFileSync(path.join(temporary, "worker.js"), `
      const readActivation = id => chrome.scripting.executeScript({
        target: { tabId: id }, func: () => { document.body.dataset.activation = String(navigator.userActivation.isActive); }
      });
      chrome.action.onClicked.addListener(tab => readActivation(tab.id));
      chrome.tabs.onUpdated.addListener((id, change, tab) => {
        if (tab.url?.endsWith("/next-document") && tab.status === "complete") readActivation(id);
      });
    `);
    await load(temporary);
    const currentTab = await until(() => installed().find(ext => ext.name === "Current tab" && ext.action), "temporary-access worker");
    await page.loadURL(web + "/clicked-document");
    assert.equal(await page.executeJavaScript("navigator.userActivation.isActive"), false);
    assert.ok(await command("action", { id: currentTab.id }));
    const activation = () => page.executeJavaScript("document.body.dataset.activation");
    assert.equal(await until(activation, "current-tab script runs with a click"), "true");
    await page.loadURL(web + "/next-document");
    assert.equal(await until(activation, "next document gets no stale click"), "false");
    assert.ok(await command("remove", { id: currentTab.id }));
    panel = await open();
    const inspector = panel.webContents.debugger;
    inspector.attach("1.3");
    await inspector.sendCommand("ServiceWorker.enable");
    const versionId = Object.entries(browser.serviceWorkers.getAllRunning()).find(([, info]) => info.scope.includes(id))[0];
    await inspector.sendCommand("ServiceWorker.stopWorker", { versionId });
    await until(() => Object.keys(browser.serviceWorkers.getAllRunning()).length === 0, "worker suspension");
    assert.deepEqual(await evaluate("chrome.runtime.getContexts({contextTypes:['BACKGROUND']})"), []);
    inspector.detach();
    await page.loadURL(web + "/wake");
    await until(async () => (await saved("completed"))?.url === web + "/wake", "navigation wakes suspended worker");
    const [restarted] = await evaluate("chrome.runtime.getContexts({contextTypes:['BACKGROUND']})");
    assert.ok(restarted && restarted.contextId !== background.contextId);
    await evaluate("window.removedTabs=[]; chrome.tabs.onRemoved.addListener(id=>removedTabs.push(id)); chrome.tabs.query({})");
    manager.freezeSession();
    manager.prepareForQuit();
    manager.extensionHost.changed();
    await new Promise(setImmediate);
    manager.resumeSessionAfterFailedQuit();
    assert.deepEqual((await evaluate("chrome.tabs.query({})")).map(t => t.id), [page.id]);
    assert.deepEqual(await evaluate("window.removedTabs"), [], "quit does not report restorable tabs as closed");
    const transient = await evaluate("chrome.tabs.create({active:false})");
    await evaluate("chrome.tabs.remove(" + transient.id + ")");
    await until(async () => await evaluate("removedTabs.includes(" + transient.id + ")"), "tab events resume after a canceled quit");
    assert.deepEqual(readBrowserExtensionPaths(dir), [folder]);
    browser.flushStorageData();
  } else {
    assert.equal(await evaluate("chrome.permissions.contains({permissions:['downloads.open']})"), true);
    await until(() => saved("startup"), "worker startup after app restart");
    assert.equal(fixture.action.menus[0].checked, true);
    const restored = panel.webContents;
    assert.ok(await command("reload", { id }));
    await until(() => restored.isDestroyed(), "reload closes the old panel");
    await until(() => installed().find(ext => ext.id === id && ext.action?.badge === "OK"), "worker reloaded");
    panel = await open();
    const reloaded = panel.webContents;
    assert.ok(await command("remove", { id }));
    await until(() => reloaded.isDestroyed(), "remove closes docked panel");
    assert.deepEqual(readBrowserExtensionPaths(dir), []);
    assert.equal(fs.existsSync(path.join(dir, "extension-runtime", id + ".json")), false);
    await load(popupFolder);
    const popupId = installed().find(ext => ext.name === "Popup fixture").id;
    assert.ok(await command("action", { id: popupId }));
    const popup = await until(() => contents("chrome-extension://" + popupId + "/popup.html"), "popup before closing window");
    await closeTabFixture(manager, window);
    await until(() => popup.isDestroyed(), "closing a window dismisses the focused popup");
  }
  assert.deepEqual(errors, []);
  if (!window.isDestroyed()) await closeTabFixture(manager, window);
  assert.deepEqual(externalOpens, []);
  console.log("Verified " + phase + " complete");
  app.exit(0);
}).catch(error => { console.error(error.stack || error); app.exit(1); });
