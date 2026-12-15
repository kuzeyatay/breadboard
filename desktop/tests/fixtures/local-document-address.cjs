const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");
const { TabManager } = require("../../dist/main/tab-manager.js");
const { mainWindowOptions } = require("../../dist/main/window-options.js");
const { IPC_CHANNELS, isTabsCommand } = require("../../dist/shared/ipc-contract.js");

const dir = process.argv.at(-1);
app.setPath("userData", path.join(dir, "profile"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.on("window-all-closed", () => {});

async function until(probe, description) {
  for (let end = Date.now() + 10_000; Date.now() < end;) {
    if (await probe()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out: ${description}`);
}

app.whenReady().then(async () => {
  const file = path.join(dir, "Neuro notes #1.md");
  const markdown = "# Biology\nA → B";
  fs.writeFileSync(file, markdown);
  const searchRequests = [];
  const server = http.createServer((req, res) => {
    if (req.url.startsWith("/api/browser/suggestions")) {
      searchRequests.push(req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"suggestions":[]}');
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/open?source=desktop") {
      // Exercise the real isolated file input handoff without starting Next.
      res.end(`<!doctype html><title>Open document</title>
        <input type="file" data-local-document-picker><output></output>
        <script>
          document.querySelector("input").onchange = async event => {
            const file = event.target.files[0];
            document.querySelector("output").textContent = await file.text();
          };
          window.breadboardDesktop.tabs({ type: "local-document-ready" });
        </script>`);
      return;
    }
    res.end("<!doctype html><title>Document address fixture</title><p>Website</p>");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const preloadPath = path.resolve(__dirname, "../../dist/preload/preload.js");
  const blank = path.join(dir, "blank.html");
  fs.writeFileSync(blank, "<!doctype html>");
  const manager = new TabManager({
    allowed: { origins: new Set([origin]), localFiles: new Set() }, preloadPath,
    recoveryHtmlPath: () => blank, loadingHtmlPath: () => blank,
    theme: () => "light", openWindow: () => {},
  });
  ipcMain.handle(IPC_CHANNELS.getTabsState, event => manager.stateFor(event.sender));
  ipcMain.handle(IPC_CHANNELS.tabsCommand, (event, cmd) =>
    isTabsCommand(cmd) && manager.handleCommand(event.sender, cmd));
  ipcMain.handle(IPC_CHANNELS.getBrowserBookmarks, () => []);
  ipcMain.handle(IPC_CHANNELS.getBrowserRecentSearches, () => []);
  ipcMain.handle(IPC_CHANNELS.setBrowserRecentSearches, (_event, _owner, items) => {
    searchRequests.push(items);
    return false;
  });
  ipcMain.handle(IPC_CHANNELS.getBrowserDownloads, () => ({ items: [], error: null }));
  ipcMain.handle(IPC_CHANNELS.getBrowserHistory, () => ({ items: [], error: null }));
  // Keep the fixture offline even if a future regression tries a web search.
  const shellCommand = manager.shellCommand.bind(manager);
  manager.shellCommand = (owner, request) => {
    if (request.command.type === "browser-navigate") {
      searchRequests.push(request.command.input);
      return false;
    }
    return shellCommand(owner, request);
  };
  const window = new BrowserWindow({ ...mainWindowOptions(preloadPath), width: 1100, height: 750 });
  manager.attach(window, true);
  window.setOpacity(0);
  window.showInactive();
  const host = manager.hosts.get(window.id);
  const shell = host.shell.contents;
  const base = manager.baseContents(window);
  await base.loadURL(origin + "/dashboard");
  manager.setBrowserUrl(origin + "/browser");
  manager.handleCommand(base, { type: "browser", url: origin + "/page" });
  const active = () => host.tabs.find(tab => tab.id === host.activeId);
  const website = active();
  await until(() => host.shellEnabled && !host.pending && website.browser.ready, "website ready");
  await until(() => shell.executeJavaScript("!!document.querySelector('.browser-address-input')"), "toolbar ready");
  const tabCount = host.tabs.length;
  assert.equal(await manager.handleCommand(website.browser.contents,
    { type: "open-local-document", input: file }), false, "an untrusted website cannot request local files");

  async function submit(value) {
    shell.focus();
    await shell.executeJavaScript(`(() => {
      const input = document.querySelector('.browser-address-input');
      input.focus();
      input.select();
    })()`);
    await shell.insertText(value);
    // Let the toolbar's debounced suggestion request run if it was scheduled.
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(await shell.executeJavaScript("document.activeElement.value"), value);
    assert.deepEqual(searchRequests, []);
    shell.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
    shell.sendInputEvent({ type: "char", keyCode: "\r" });
    shell.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
  }

  await submit(path.join(dir, "missing file.md"));
  await until(() => shell.executeJavaScript("!!document.querySelector('[role=alert]')"), "missing file feedback");
  assert.equal(active(), website);
  assert.equal(host.tabs.length, tabCount);
  await submit(`"${file}"`);
  await until(() => !host.pending && active() !== website && active().loaded, "local viewer ready");
  assert.equal(host.tabs.length, tabCount + 1);
  const viewer = active().contents;
  assert.equal(viewer.getURL(), origin + "/open?source=desktop", "the address never contains the disk path");
  await until(() => viewer.executeJavaScript("!!document.querySelector('output')?.textContent"), "document selected");
  assert.equal(await viewer.executeJavaScript("document.querySelector('output').textContent"), markdown);
  assert.equal(await viewer.executeJavaScript("document.querySelector('input').files[0].name"), path.basename(file));
  assert.equal(website.browser.contents.getURL(), origin + "/page");
  assert.deepEqual(searchRequests, []);
  assert.equal(await viewer.executeJavaScript("window.breadboardDesktop.tabs({ type: 'local-document-ready' })"), false,
    "the viewer cannot claim the file twice");

  // The app navbar uses the ordinary dashboard preload, unlike the shell.
  const command = JSON.stringify({ type: "open-local-document", input: file });
  viewer.focus();
  await viewer.executeJavaScript(`
    const field = document.createElement('input');
    field.setAttribute('data-local-path-input', '');
    document.body.append(field);
    field.value = ${JSON.stringify(file)};
    field.select();
  `);
  assert.equal(await viewer.executeJavaScript(`window.breadboardDesktop.tabs(${command})`), false,
    "assigning a field value in script does not authorize file access");
  await viewer.insertText(file);
  assert.equal(await viewer.executeJavaScript(`window.breadboardDesktop.tabs(${command})`), true,
    "the dashboard may submit a path entered in its address field");
  await until(() => !host.pending && active().contents !== viewer && active().loaded, "second viewer ready");
  await until(() => active().contents.executeJavaScript("!!document.querySelector('output')?.textContent"), "dashboard selection");
  assert.equal(await active().contents.executeJavaScript("document.querySelector('output').textContent"), markdown);
  window.destroy();
  server.closeAllConnections();
  server.close();
  fs.writeFileSync(path.join(dir, "passed.json"), JSON.stringify({ passed: true }));
  app.exit(0);
}).catch(error => { console.error(error.stack || error); app.exit(1); });
