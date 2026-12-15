// Selecting a page that has not drawn yet must leave the page being left on
// screen, never the bare window background. Args: profile dir, then "hold"
// (default) or "baseline" to watch the old behaviour by eye. Record the window
// to see the difference: baseline shows the bare background for 900 ms.
const assert = require("node:assert/strict");
const path = require("node:path");
const http = require("node:http");
const { app, BrowserWindow, ipcMain } = require("electron");
const { TabManager } = require("../../dist/main/tab-manager.js");
const { mainWindowOptions } = require("../../dist/main/window-options.js");
const { IPC_CHANNELS, isTabsCommand } = require("../../dist/shared/ipc-contract.js");
const [dir, mode] = process.argv.slice(2);
app.setPath("userData", path.join(dir, "profile"));
app.on("window-all-closed", () => {});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (probe, name) => {
  for (let end = Date.now() + 20000; Date.now() < end;) { if (await probe()) return; await sleep(10); }
  throw Error("Timed out: " + name);
};
app.whenReady().then(async () => {
  const fs = require("node:fs");
  const shellDir = path.resolve(__dirname, "../../dist/window-shell");
  const server = http.createServer((req, res) => {
    const asset = { "/controls.js": "index.js", "/controls.css": "index.css", "/shell.css": "shell.css" }[req.url];
    if (asset) { res.setHeader("content-type", asset.endsWith(".js") ? "text/javascript" : "text/css"); res.end(fs.readFileSync(path.join(shellDir, asset))); return; }
    const url = new URL(req.url, "http://fixture");
    const body = `<!doctype html><html data-breadboard-desktop="true"><title>${url.searchParams.get("c")}</title><body style="margin:0;background:#${url.searchParams.get("c")}">`;
    res.setHeader("content-type", "text/html");
    setTimeout(() => res.end(body), Number(url.searchParams.get("delay")) || 0);
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const preload = path.resolve(__dirname, "../../dist/preload/preload.js");
  const manager = new TabManager({ allowed: { origins: new Set([origin]), localFiles: new Set() }, loadingHtmlPath: () => path.join(shellDir, "index.html"), recoveryHtmlPath: () => path.join(shellDir, "index.html"), preloadPath: preload, theme: () => "light", openWindow: () => { throw Error("Unexpected window"); } });
  manager.setBrowserUrl(origin + "/browser");
  ipcMain.handle(IPC_CHANNELS.getTabsState, e => manager.stateFor(e.sender));
  ipcMain.handle(IPC_CHANNELS.tabsCommand, (e, c) => isTabsCommand(c) && manager.handleCommand(e.sender, c));
  for (const name of ["getBrowserBookmarks", "getBrowserRecentSearches"]) ipcMain.handle(IPC_CHANNELS[name], () => []);
  ipcMain.handle(IPC_CHANNELS.getBrowserDownloads, () => ({ items: [], error: null }));
  ipcMain.handle(IPC_CHANNELS.getBrowserHistory, () => ({ items: [], error: null }));
  if (mode === "baseline") manager.holdOutgoingPage = () => {};
  const window = new BrowserWindow({ ...mainWindowOptions(preload), width: 900, height: 600, x: 60, y: 60, show: false, title: "bb-return-hold" });
  manager.attach(window, true);
  const host = manager.hosts.get(window.id);
  await manager.baseContents(window).loadURL(origin + "/dashboard?c=ff0000");
  window.showInactive();
  await until(() => host.shellEnabled, "shell available");
  const command = c => manager.handleCommand(manager.baseContents(window), c);
  command({ type: "open", url: origin + "/pdf?c=ff0000" });
  await until(() => !host.pending && host.presentationStatus === "presented", "red page presented");
  await sleep(700);
  const outgoing = host.tabs.find(tab => tab.id === host.activeId);
  // The green page's response takes 900 ms: its view has nothing to draw until then.
  command({ type: "open", url: origin + "/pdf?c=00ff00&delay=900" });
  const incoming = host.tabs.find(tab => tab.id === host.activeId);
  const colors = [];
  const paint = incoming.view.setBackgroundColor.bind(incoming.view);
  incoming.view.setBackgroundColor = color => { colors.push(color); paint(color); };
  if (mode !== "baseline") {
    assert.notEqual(incoming, outgoing);
    assert.equal(host.revealUnderlay?.outgoingId, outgoing.id, "the page being left is held");
    await sleep(400);
    const children = manager.viewChildren(window);
    assert.ok(children.includes(outgoing.view), "the page being left is still in the window while its successor loads");
    assert.ok(children.indexOf(incoming.view) > children.indexOf(outgoing.view), "the selected page is above it");
    // A further selection hands the hold over instead of stacking a second one.
    command({ type: "activate", id: outgoing.id });
    assert.equal(host.revealUnderlay, undefined, "returning to the held page needs no hold");
    assert.equal(colors.length, 1, "the abandoned page is opaque again");
    assert.notEqual(colors[0], "#00000000");
    command({ type: "activate", id: incoming.id });
    assert.equal(host.revealUnderlay?.outgoingId, outgoing.id);
    assert.equal(colors.at(-1), "#00000000", "an undrawn selected page is see-through");
  }
  await until(() => !host.pending && host.presentationStatus === "presented" && host.presentedId === incoming.id, "green page presented");
  await until(() => !host.revealUnderlay, "hold released after the page drew");
  if (mode !== "baseline") {
    assert.notEqual(colors.at(-1), "#00000000", "the presented page is opaque again");
    // Past the hold the page being left is an ordinary cached surface again.
    manager.setMemoryPressure("critical");
    assert.equal(manager.viewChildren(window).includes(outgoing.view), false, "the released page can leave the window");
    manager.setMemoryPressure("normal");

    // Leaving a split holds the whole split, not just the selected pane.
    command({ type: "open", url: origin + "/pdf?c=0000ff" });
    await until(() => !host.pending && host.presentationStatus === "presented", "blue page presented");
    const left = host.tabs.find(tab => tab.id === host.activeId);
    command({ type: "split-tabs", id: left.id, targetId: incoming.id, side: "right" });
    await until(() => !host.pending && host.presentationStatus === "presented", "split presented");
    await sleep(700);
    command({ type: "open", url: origin + "/pdf?c=ffff00&delay=900" });
    assert.deepEqual(new Set(host.revealUnderlay?.outgoingIds), new Set([left.id, incoming.id]), "both panes are held");
    await sleep(400);
    const held = manager.viewChildren(window);
    assert.ok(held.includes(left.view) && held.includes(incoming.view), "both panes stay in the window while the next page loads");
    await until(() => !host.revealUnderlay, "split hold released after the page drew");

    // A private website keeps a native page, so its side rail must be native too:
    // a guest rail in the shell would either be hidden or cover the page.
    assert.ok(host.unified, "this window uses the unified renderer");
    const { WebContentsView } = require("electron");
    const site = manager.openBrowserTab(host, origin + "/pdf?c=00ffff", false, undefined, undefined, undefined, manager.privateBrowserPartition());
    await until(() => site.browser?.view, "private website created");
    assert.ok(site.browser.view instanceof WebContentsView, "the private page is native");
    assert.ok(site.view instanceof WebContentsView, "its side rail is native as well");
    assert.equal(site.sharedChrome, undefined, "it does not borrow the window's guest rail");
  }
  await sleep(mode === "baseline" ? 1500 : 0);
  window.destroy(); server.closeAllConnections(); server.close(); app.exit(0);
}).catch(error => { console.error(error.stack || error); app.exit(1); });
