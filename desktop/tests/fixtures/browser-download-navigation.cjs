const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, ipcMain } = require("electron");
const { WindowManager } = require("../../dist/main/window-manager.js");
const { IPC_CHANNELS, isTabsCommand } = require("../../dist/shared/ipc-contract.js");
const dir = process.argv.at(-1);
app.setPath("userData", path.join(dir, "profile"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.on("window-all-closed", () => {});
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label) => {
  for (let end = Date.now() + 10000; Date.now() < end;) {
    if (await probe()) return;
    await sleep(15);
  }
  throw new Error(`Timed out: ${label}`);
};
app.whenReady().then(async () => {
  const dashboard = path.resolve(__dirname, "../../../dashboard");
  const esbuild = require(require.resolve("esbuild", { paths: [dashboard] }));
  const bundle = await esbuild.build({
    stdin: { resolveDir: dashboard, loader: "tsx", contents: `
      import { createRoot } from 'react-dom/client';
      import NavigationProgress from '@/app/components/navigation-progress';
      createRoot(document.getElementById('root')).render(<NavigationProgress/>);
    ` },
    bundle: true, write: false, jsx: "automatic", alias: { "@": path.join(dashboard, "src") },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "test-route", setup(build) {
      build.onResolve({ filter: /^next\/navigation$/ }, args => ({ path: args.path, namespace: "route" }));
      build.onLoad({ filter: /.*/, namespace: "route" }, () => ({
        contents: "export const usePathname = () => location.pathname; export const useSearchParams = () => new URLSearchParams();",
      }));
    } }],
  });
  await esbuild.stop();
  let attachment;
  const server = http.createServer((req, res) => {
    if (req.url === "/attachment") { attachment = res; return; }
    if (req.url === "/progress.js") { res.setHeader("Content-Type", "application/javascript"); return res.end(bundle.outputFiles[0].text); }
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<!doctype html><title>Article</title><body><input id="draft"><a href="/attachment">Download</a>' +
      (req.url === "/dashboard" ? '<div id="root"></div><script src="/progress.js"></script>' : ''));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const scene = path.join(dir, "scene.html");
  fs.writeFileSync(scene, "<!doctype html><body>Startup</body>");
  const manager = new WindowManager({
    allowed: { origins: new Set([origin]), localFiles: new Set([pathToFileURL(scene).href]) },
    startupHtmlPath: scene, recoveryHtmlPath: scene, loadingHtmlPath: scene,
    preloadPath: path.resolve(__dirname, "../../dist/preload/preload.js"), minimumStartupVisibleMs: 0,
  });
  ipcMain.handle(IPC_CHANNELS.getTabsState, event => manager.tabs.stateFor(event.sender));
  ipcMain.handle(IPC_CHANNELS.tabsCommand, (event, command) => isTabsCommand(command) && manager.tabs.handleCommand(event.sender, command));
  for (const name of ["getBrowserBookmarks", "getBrowserRecentSearches"]) ipcMain.handle(IPC_CHANNELS[name], () => []);
  ipcMain.handle(IPC_CHANNELS.getBrowserDownloads, () => ({ items: [], error: null }));
  ipcMain.handle(IPC_CHANNELS.getBrowserHistory, () => ({ items: [], error: null }));
  ipcMain.handle(IPC_CHANNELS.setBrowserRecentSearches, () => true);
  const window = manager.createMainWindow();
  window.setOpacity(0);
  window.showInactive();
  const host = manager.tabs.hosts.get(window.id);
  const base = manager.page(window);
  await base.loadURL(origin + "/dashboard");
  const command = value => manager.tabs.handleCommand(host.tabs.find(t => t.id === host.activeId).contents, value);
  manager.tabs.setBrowserUrl(origin + "/browser");
  const currentTab = () => host.tabs.find(tab => tab.id === host.activeId);
  const indicators = busy => host.shell.contents.executeJavaScript(`(() => {
    const tab = document.querySelector('.bb-tab[data-tab-id="${host.activeId}"][aria-selected="true"]');
    const bar = document.querySelector('.bb-nav-progress[aria-busy="${busy}"][aria-hidden="${!busy}"]');
    return !!tab && !!bar && tab.hasAttribute('data-loading') === ${busy};
  })()`);
  const idle = () => !host.pending && host.presentationStatus === "presented" &&
    !currentTab().loading && !currentTab().pageLoading && indicators(false);

  // Hold the headers until both indicators are visible, then hold the body
  // until they clear. The download must proceed independently of navigation.
  async function download(page, name, start) {
    attachment = undefined;
    let downloadState;
    const file = path.join(dir, name);
    page.session.once("will-download", (_event, item) => {
      item.setSavePath(file);
      downloadState = "started";
      item.once("done", (_event, state) => { downloadState = state; });
    });
    await start();
    await until(() => attachment && indicators(true), name + " starts navigation");
    if (page === base) await until(() => host.base.pageLoading, "dashboard tracks the link click");
    attachment.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="attachment.txt"' });
    attachment.write("downloaded");
    await until(() => downloadState, name + " starts downloading");
    await until(idle, name + " releases the top bar while the file is still transferring");
    attachment.end();
    await until(() => downloadState !== "started", name + " saved");
    assert.equal(downloadState, "completed");
    assert.equal(fs.readFileSync(file, "utf8"), "downloaded");
  }
  const clickLink = page => page.executeJavaScript(`
    document.querySelector('#draft').value = 'edited draft';
    document.querySelector('a').click();
  `, true);
  await until(idle, "dashboard ready");
  await download(base, "dashboard.txt", () => clickLink(base));
  assert.equal(host.base.loaded, true);
  assert.equal(await base.executeJavaScript("document.querySelector('#draft').value"), "edited draft");

  command({ type: "browser", url: origin + "/article" });
  const article = currentTab();
  const page = article.browser.contents;
  await until(() => article.browser.ready && idle(), "article presented");
  await download(page, "link.txt", () => clickLink(page));
  assert.equal(article.browser.ready, true);
  assert.equal(article.url, origin + "/article");
  assert.equal(await page.executeJavaScript("document.querySelector('#draft').value"), "edited draft");

  await download(page, "address.txt", () => command({ type: "browser-navigate", input: origin + "/attachment" }));
  assert.equal(article.url, origin + "/article");
  assert.equal(article.title, "Article");
  command({ type: "browser-navigate", input: origin + "/next" });
  await until(() => page.getURL() === origin + "/next" && article.browser.ready && idle(), "next website presented");
  await download(page, "first.txt", () => command({ type: "browser", url: origin + "/attachment" }));
  assert.notEqual(currentTab(), article);
  assert.equal(currentTab().browser.showingHome, true);
  assert.equal(currentTab().browser.attached, false);
  command({ type: "close", id: currentTab().id });
  await until(() => currentTab() === article && idle(), "article restored");
  command({ type: "close", id: article.id });
  await until(() => currentTab() === host.base && idle(), "dashboard restored");
  window.destroy();
  server.closeAllConnections();
  server.close();
  fs.writeFileSync(path.join(dir, "passed.json"), JSON.stringify({ passed: true }));
}).catch(error => { console.error(error.stack || error); app.exit(1); });
