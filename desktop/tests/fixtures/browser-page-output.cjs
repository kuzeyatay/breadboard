const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { app, BrowserWindow } = require("electron");
const [managerFile, scratch] = process.argv.slice(2);
app.setPath("userData", path.join(scratch, "profile"));

app.whenReady().then(async () => {
  const { TabManager } = require(managerFile);
  const marker = "A page saved from a background tab";
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Local page</title><article>" + marker + "</article>");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const window = new BrowserWindow({ show: false });
  const site = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  const stopped = once(site.webContents, "did-stop-loading");
  await site.loadURL("http://127.0.0.1:" + server.address().port + "/");
  await stopped;
  const tab = { generation: 1, keepLoaded: false, sharedChrome: true, contents: window.webContents,
    browser: { view: site, contents: site.webContents, shellUrl: "http://127.0.0.1/browser" } };
  const host = { window, tabs: [tab] };
  const file = path.join(scratch, "local.html");
  const notices = [];
  const manager = Object.assign(Object.create(TabManager.prototype), {
    choosePageSavePath: async () => file,
    log: console.error,
    publishNotificationToast: (_source, toast) => notices.push(toast.type),
  });
  assert.equal(manager.protectedWork(tab), false, "Unexpected work before saving");
  assert.equal(manager.busyPage(site.webContents), false, "Site is still busy before saving");
  assert.equal(await manager.canUnloadIdleTab(tab), true, "The original site should pass the idle probe");
  const saving = manager.browserMenuAction(host, tab, "save");
  // The dialog promise has resolved and the native page save has started.
  await Promise.resolve();
  assert.equal(await manager.canUnloadIdleTab(tab), false);
  await saving;
  assert.deepEqual(notices, ["success"]);
  assert(fs.readFileSync(file, "utf8").includes(marker));
  assert.equal(await manager.canUnloadIdleTab(tab), true);
  server.close();
  fs.writeFileSync(path.join(scratch, "passed.json"), JSON.stringify({ passed: true }));
}).catch(error => {
  console.error(error);
  app.exit(1);
});
