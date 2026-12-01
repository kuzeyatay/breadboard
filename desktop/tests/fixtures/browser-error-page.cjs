const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { app, BrowserWindow, webContents } = require("electron");
const { TabManager } = require("../../dist/main/tab-manager.js");
const dir = process.argv.at(-1);
app.setPath("userData", path.join(dir, "profile"));
app.on("window-all-closed", () => {});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (probe, label) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await pause(20);
  }
  throw new Error(`Timed out: ${label}`);
};
const closedPort = () => new Promise(resolve => {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

app.whenReady().then(async () => {
  const refused = `http://127.0.0.1:${await closedPort()}`;
  const server = http.createServer((req, res) => {
    if (req.url === "/empty-404") {
      // A strict policy must not leave the explanation unstyled.
      res.writeHead(404, { "Content-Type": "text/html", "Content-Security-Policy": "default-src 'none'" });
      res.end();
      return;
    }
    if (req.url === "/own-404") {
      res.writeHead(404, { "Content-Type": "text/html" });
      res.end("<!doctype html><title>Own</title><body>Nothing here, says the site</body>");
      return;
    }
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/crashy") { res.write("<!doctype html><title>Crashy</title><body>Crashy"); return; }
    if (req.url === "/framed") {
      res.end(`<!doctype html><title>Framed</title><body><iframe src="${refused}/inner" width="400" height="300"></iframe></body>`);
      return;
    }
    res.end("<!doctype html><title>Error page fixture</title><body>Ready</body>");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const scene = path.join(dir, "scene.html");
  fs.writeFileSync(scene, "<!doctype html><body>Loading</body>");
  const manager = new TabManager({
    allowed: { origins: new Set([origin]), localFiles: new Set() },
    preloadPath: path.resolve(__dirname, "../../dist/preload/preload.js"),
    loadingHtmlPath: () => scene, recoveryHtmlPath: () => scene,
    theme: () => "dark", openWindow: () => assert.fail("unexpected popup window"),
  });
  manager.setBrowserUrl(origin + "/browser");
  const window = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { sandbox: true, contextIsolation: true } });
  manager.attach(window);
  await window.loadURL(origin + "/dashboard");
  const base = window.webContents;
  assert.equal(manager.handleCommand(base, { type: "browser", url: origin + "/page" }), true);
  const chrome = await until(() => webContents.getAllWebContents().find(page => page.getURL() === origin + "/browser"), "trusted browser chrome");
  const state = () => manager.stateFor(chrome);
  const tab = () => state().tabs.find(item => item.id === state().activeId);
  const page = await until(() => webContents.getAllWebContents().find(item => item.getURL() === origin + "/page"), "browser page");
  await until(() => !page.isLoading(), "page loaded");
  const read = script => page.mainFrame.executeJavaScript(script);
  const shown = () => read(`document.documentElement.classList.contains("bb-error-page") && !!document.querySelector("svg.bb-bread") ? document.querySelector(".bb-error").innerText : ""`).catch(() => "");
  const go = url => assert.equal(manager.handleCommand(chrome, { type: "browser-navigate", input: url }), true);

  // A site that refuses the connection.
  go(refused + "/nowhere");
  let text = await until(shown, "refused connection is explained");
  assert.match(text, /This site can’t be reached/);
  assert.match(text, /refused to connect/);
  assert.match(text, /ERR_CONNECTION_REFUSED/);
  assert.equal(page.getURL(), refused + "/nowhere", "the address stays on the page that failed");
  assert.equal(tab().browser.address, refused + "/nowhere");
  assert.equal(tab().loading, false);
  assert.equal(await read(`document.documentElement.getAttribute("data-bb-theme")`), "dark");
  await until(() => tab().title === new URL(refused).host, "tab is named after the site");
  if (process.env.BB_ERROR_PAGE_HTML) fs.writeFileSync(process.env.BB_ERROR_PAGE_HTML, await read("document.documentElement.outerHTML"));

  // The page's own Reload asks for the same address again.
  const retried = new Promise(resolve => page.once("did-start-navigation", (_event, url) => resolve(url)));
  await read(`document.getElementById("bb-error-reload").click()`);
  assert.equal(await retried, refused + "/nowhere");
  await until(shown, "the retry is explained again");

  // A name that does not exist.
  go("http://breadboard-error-page.invalid/");
  text = await until(async () => { const value = await shown(); return /server address/.test(value) && value; }, "unknown name is explained");
  assert.match(text, /ERR_NAME_NOT_RESOLVED/);

  // An error status with nothing to show, behind a strict content policy.
  go(origin + "/empty-404");
  text = await until(async () => { const value = await shown(); return /HTTP ERROR 404/.test(value) && value; }, "empty 404 is explained");
  assert.match(text, /This page can’t be found/);
  await until(() => read(`getComputedStyle(document.querySelector(".bb-error h1")).fontSize === "24px"`), "the policy does not strip the styling");

  // An error page the site wrote itself is left exactly as it is.
  go(origin + "/own-404");
  await until(() => read(`document.body.textContent`).then(value => value === "Nothing here, says the site", () => false), "the site's own 404");
  await pause(300);
  assert.equal(await shown(), "");

  // A frame that cannot load says so in one line, and the page around it stays.
  go(origin + "/framed");
  const frameText = await until(async () => {
    const frame = page.mainFrame.frames[0];
    return frame && frame.executeJavaScript(`document.documentElement.classList.contains("bb-error-frame") ? document.body.innerText : ""`).catch(() => "");
  }, "broken frame is explained");
  assert.match(frameText, /refused to connect/);
  assert.equal(await shown(), "");

  // A working page after all that shows the page.
  go(origin + "/page");
  await until(() => read(`document.body.textContent`).then(value => value === "Ready", () => false), "working page loads after errors");
  assert.equal(await shown(), "");

  // A page that crashes twice before it finishes loading gets the crash
  // notice in place. /crashy never finishes, as a page in a crash loop would not.
  go(origin + "/crashy");
  for (let crash = 0; crash < 2; crash++) {
    await until(() => read(`document.body && document.body.textContent`).then(value => value === "Crashy", () => false), `crashy page committed (${crash})`);
    const gone = new Promise(resolve => page.once("render-process-gone", resolve));
    page.forcefullyCrashRenderer();
    await gone;
  }
  text = await until(shown, "repeated crash is explained");
  assert.match(text, /This page keeps crashing/);
  assert.equal(tab().browser.address, origin + "/crashy", "the address still names the page that crashed");
  assert.equal(manager.handleCommand(chrome, { type: "reload" }), true);
  await until(() => read(`document.body && document.body.textContent`).then(value => value === "Crashy", () => false), "Reload reopens the crashed page");
  assert.equal(page.getURL(), origin + "/crashy");

  server.closeAllConnections();
  server.close();
  fs.writeFileSync(path.join(dir, "passed.json"), JSON.stringify({ passed: true }));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
