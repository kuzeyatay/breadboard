const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, ipcMain, webContents } = require("electron");
const { WindowManager } = require("../../dist/main/window-manager.js");
const { mainWindowOptions } = require("../../dist/main/window-options.js");
const dir = process.argv.at(-1);
app.setPath("userData", path.join(dir, "profile"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.on("window-all-closed", () => {});
const until = async (probe, label) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out: ${label}`);
};

app.whenReady().then(async () => {
  let releaseSlow;
  const server = http.createServer((req, res) => {
    const respond = () => {
      res.setHeader("Content-Type", "text/html");
      res.end('<!doctype html><title>Theme fixture</title><body><input value="unsaved work"></body>');
    };
    if (req.url === "/slow") releaseSlow = respond;
    else respond();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const scenePath = path.join(dir, "loading.html");
  fs.writeFileSync(scenePath, '<!doctype html><html data-theme="light"><body>Loading</body></html>');
  const sceneUrl = pathToFileURL(scenePath).toString();
  const preloadPath = path.resolve(__dirname, "../../dist/preload/preload.js");
  const manager = new WindowManager({
    startupHtmlPath: scenePath, loadingHtmlPath: scenePath, recoveryHtmlPath: scenePath,
    preloadPath,
    allowed: { origins: new Set([origin]), localFiles: new Set([sceneUrl]) },
    minimumStartupVisibleMs: 0,
  });
  ipcMain.handle("breadboard:set-theme", (_event, theme) => { manager.rememberTheme(theme); return true; });
  await manager.showDashboard(origin + "/dashboard");
  const main = manager.window;
  main.setBounds({ x: -12000, y: -12000, width: 900, height: 700 });
  const crashes = [];
  app.on("render-process-gone", (_event, contents, details) => crashes.push({ id: contents.id, ...details }));
  const workspace = manager.page(main);
  await workspace.executeJavaScript('window.documentMarker = "workspace"; document.querySelector("input").value = "edited draft"');
  assert.equal(manager.tabs.handleCommand(workspace, { type: "open", url: origin + "/second" }), true);
  const strip = manager.tabs.hosts.get(main.id).shell.contents;
  await until(() => strip.executeJavaScript("document.querySelectorAll('.bb-tab').length === 2"), "both tabs");
  const second = await until(() => webContents.getAllWebContents().find(contents => contents.getURL() === origin + "/second" && !contents.isLoading()), "second tab loaded");
  await second.executeJavaScript('document.querySelector("input").focus()');
  const selected = await strip.executeJavaScript('document.querySelector(".bb-tab[data-active]").dataset.tabId');
  await strip.executeJavaScript(`window.stripFades = 0;
  document.querySelector(".desktop-title-bar").addEventListener("transitionrun", event => {
    if (event.target === event.currentTarget && event.propertyName === "background-color") window.stripFades++;
  });
  function tabPalette() {
    const active = document.querySelector(".bb-tab[data-active]");
    const inactive = document.querySelector(".bb-tab:not([data-active])");
    return [document.documentElement.dataset.theme, active.dataset.tabId,
      getComputedStyle(document.querySelector(".desktop-title-bar")).backgroundColor,
      getComputedStyle(active.querySelector(".bb-tab-selection")).backgroundColor,
      getComputedStyle(active).color, getComputedStyle(inactive).color];
  }`);
  const palettes = {
    light: ["rgb(250, 247, 239)", "rgb(255, 254, 251)", "rgb(15, 26, 22)", "rgb(80, 97, 90)"],
    dark: ["rgb(24, 29, 26)", "rgb(33, 40, 35)", "rgb(233, 237, 229)", "rgb(150, 161, 150)"],
  };
  const pick = theme => second.executeJavaScript(`window.breadboardDesktop.setTheme(${JSON.stringify(theme)}, {mode:"manual"})`);
  const expectStrip = theme => until(async () => {
    const [painted, id, ...colors] = await strip.executeJavaScript("window.tabPalette()");
    return painted === theme && id === selected && colors.every((color, i) => color === palettes[theme][i]);
  }, theme + " tab colors without interacting with the strip");
  // The separate, nonpersistent host still uses a loading scene. Exercise both
  // paths against the same theme change while a navigation is outstanding.
  const legacy = new BrowserWindow({ ...mainWindowOptions(preloadPath), show: false });
  manager.tabs.attach(legacy);
  await legacy.loadURL(origin + "/dashboard");
  assert.equal(manager.tabs.handleCommand(legacy.webContents, { type: "open", url: origin + "/slow" }), true);
  // Change the choice while the scene's first document is still being loaded.
  manager.rememberTheme("dark");
  manager.rememberTheme("light");
  manager.rememberTheme("dark");
  const scene = await until(() => webContents.getAllWebContents().find(contents => contents.getURL().startsWith(sceneUrl) && !contents.isLoading()), "loading scene");
  await until(() => scene.executeJavaScript('document.documentElement.dataset.theme === "dark"'), "latest in-flight theme");
  await scene.executeJavaScript('window.documentMarker = "loading"');
  const navigations = [];
  scene.on("did-start-navigation", (_event, url, inPlace) => { if (!inPlace) navigations.push(url); });
  for (const theme of ["light", "dark", "light", "light", "dark"]) {
    assert.equal(await pick(theme), true);
    await expectStrip(theme);
    await until(() => scene.executeJavaScript(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`), theme);
    assert.equal(await scene.executeJavaScript("window.documentMarker"), "loading", "changing theme must preserve the loading renderer");
    assert.equal(await workspace.executeJavaScript("window.documentMarker"), "workspace");
    assert.equal(await workspace.executeJavaScript("document.querySelector('input').value"), "edited draft");
    assert.equal(await second.executeJavaScript("document.activeElement.tagName"), "INPUT");
  }
  // Reverse a running fade repeatedly, then use the same focused input.
  for (let i = 0; i < 16; i++) {
    await pick(i % 2 ? "dark" : "light");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  await expectStrip("dark");
  assert.ok(await strip.executeJavaScript('matchMedia("(prefers-reduced-motion: reduce)").matches || window.stripFades > 0'),
    "the visible tab strip must ease the palette under normal motion settings");
  await second.insertText("!");
  assert.match(await second.executeJavaScript("document.querySelector('input').value"), /!/);
  assert.deepEqual(navigations, []);
  assert.deepEqual(crashes, []);
  await until(() => releaseSlow, "slow page request");
  releaseSlow();
  await until(() => webContents.getAllWebContents().some(contents => contents.getURL() === origin + "/slow" && !contents.isLoading()), "workspace finishes loading");
  server.closeAllConnections();
  server.close();
  fs.writeFileSync(path.join(dir, "passed.json"), JSON.stringify({ passed: true }));
}).catch(error => { console.error(error); app.exit(1); });
