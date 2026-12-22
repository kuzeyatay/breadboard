import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

test("Terminal glass opens the dock without polling a hidden player or remeasuring a stable palette", { timeout: 120_000 }, async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { BrowserDock } from "./src/app/browser/browser-home-widgets";
      import BrowserHomeCalendar from "./src/app/browser/browser-home-calendar";
      import { SpotifyAmbientProvider } from "./src/app/components/spotify-ambient-context";
      import AmbientCanvas from "./src/app/components/ambient-canvas";
      import AmbientFrameGovernorRuntime from "./src/app/components/ambient-frame-governor-runtime";
      import SpotifyAmbientBackground from "./src/app/components/spotify-ambient-background";
      import { TerminalGlassProvider } from "./src/app/new-tab/terminal-glass";
      import home from "./src/app/new-tab/combined-home.module.css";
      function App() {
        const [panel,setPanel] = React.useState(null);
        const setPanelOpen = React.useCallback((id,open) =>
          setPanel(current => open ? id : current === id ? null : current), []);
        return <SpotifyAmbientProvider><TerminalGlassProvider enabled dark>
          <AmbientFrameGovernorRuntime/>
          <main className={home.surface+" browser-home-widget-surface"} data-combined-home data-dashboard-page
            data-glass-scene-root data-wallpaper-ready="true" data-wallpaper-tone="dark" style={{minHeight:"100vh"}}>
            <div className={"browser-start-page "+home.backdrop} data-spotify-ambient="true">
              <SpotifyAmbientBackground theme="dark" spotifyColors/>
            </div>
            <div className={"browser-start-page "+home.rings} data-terminal-rings/>
            <AmbientCanvas/>
            <div className={home.accessories}>
              <div/><BrowserDock openPanel={panel} setPanelOpen={setPanelOpen}/>
              <BrowserHomeCalendar open={panel==="calendar"} onOpenChange={open=>setPanelOpen("calendar",open)}/>
            </div>
          </main>
        </TerminalGlassProvider></SpotifyAmbientProvider>;
      }
      createRoot(document.getElementById("root")).render(<App/>);
    ` },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", outfile: "widgets.js",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const css = fs.readFileSync(path.join(root, "src/app/globals.css"), "utf8").replace(/^@(?:import|source).*$/gm, "")
    + "\n" + bundle.outputFiles.find(file => file.path.endsWith(".css")).text;
  const script = bundle.outputFiles.find(file => file.path.endsWith(".js")).text;
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const trial = process.env.BREADBOARD_GLASS_TRIAL !== "0";
  if (!trial) await page.addInitScript(() => localStorage.setItem("breadboard:pause-hidden-glass", "0"));
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const first = { id: "0123456789abcdefghijAB", name: "First song", artist: "Test", album: "Album", durationMs: 200000,
    uri: "spotify:track:0123456789abcdefghijAB", imageUrl: "https://widgets.test/cover/first" };
  await page.addInitScript(track => {
    window.process = { env: {} };
    window.EventSource = class { constructor() { window.events = this; } close() {} };
    const at = Date.now() - 1000;
    localStorage.setItem("breadboard:spotify-paused-display:local", JSON.stringify({
      at, id: "restored", step: 1, source: {
        ...track, playing: false, colors: ["rgb(192 32 48)", "rgb(211 81 72)", "rgb(150 28 44)"], previousColors: null,
        paletteAt: at, paletteImageUrl: track.imageUrl,
      },
    }));
  }, first);
  const engine = { ready: true, deviceId: "breadboard", status: "ready", error: null };
  const playback = { track: first, deviceId: engine.deviceId, isPlaying: false, positionMs: 0 };
  const cover = Promise.withResolvers();
  await page.route("https://widgets.test/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/app.js") return route.fulfill({ contentType: "text/javascript", body: script });
    if (url.pathname === "/style.css") return route.fulfill({ contentType: "text/css", body: css });
    if (url.pathname.endsWith("/engine")) return route.fulfill({ json: engine });
    if (url.pathname.startsWith("/cover/")) {
      const next = url.pathname.endsWith("/next");
      if (next) await cover.promise;
      return route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${next ? "#2060ce" : "#c02030"}"/></svg>` });
    }
    if (url.pathname === "/api/browser/spotify") return route.fulfill({ json: { connected: true, status: "connected", history: [], playback, engine } });
    if (url.pathname === "/api/calendar/calendars") return route.fulfill({ json: { calendars: [] } });
    if (url.pathname.startsWith("/api/")) return route.fulfill({ json: {} });
    return route.fulfill({ contentType: "text/html", body: '<!doctype html><html data-theme="dark"><link rel="stylesheet" href="/style.css"><body><div id="root"></div><script src="/app.js"></script></body></html>' });
  });
  await page.goto("https://widgets.test");
  const dock = page.locator(".browser-spotify-dock");
  const player = page.locator("#browser-spotify-player");
  const clock = page.locator('[data-panel="time"]');
  const openPlayer = page.getByRole("button", { name: "Open Spotify player" });
  const openClock = page.getByRole("button", { name: "Open world clocks" });
  await expect(openPlayer).toBeEnabled();
  await expect(player).toBeHidden();
  if (await player.evaluate(node => node.hasAttribute("data-glass-off"))) {
    assert.ok(!trial, "glass fallback cannot validate the default glass path");
    await openPlayer.click();
    await expect(player).toBeVisible();
    await openClock.click();
    await expect(clock).toBeVisible();
    assert.deepEqual(errors, []);
    return;
  }
  await expect(dock).toHaveAttribute("data-glass-ready", "");
  const wallpaper = page.locator("[data-ambient-canvas]");
  await expect(wallpaper).toHaveAttribute("data-drawing", "");
  await expect(page.locator("[data-spotify-background]")).toHaveAttribute("data-color-source", "spotify");
  const calendar = page.locator(".browser-home-calendar");
  const weather = page.locator(".browser-dock-weather");
  // An ancestor may still have the outgoing theme's background on the first frame.
  await calendar.evaluate(button => {
    button.parentElement.style.backgroundColor = "black";
    document.documentElement.dataset.theme = "light";
  });
  await expect(calendar).toHaveAttribute("data-glass-tone", "light");
  await calendar.evaluate(button => {
    button.parentElement.style.backgroundColor = "white";
    document.documentElement.dataset.theme = "dark";
  });
  await expect(calendar).toHaveAttribute("data-glass-tone", "dark");
  await calendar.evaluate(button => button.parentElement.style.removeProperty("background-color"));
  await calendar.hover();
  await expect(calendar).toHaveAttribute("data-glass-tone", "dark");
  for (const [panel, trigger] of [
    ["calendar", calendar], ["weather", weather],
    ["battery", page.locator(".browser-battery")], ["network", page.locator(".browser-dock-network")],
  ]) {
    await trigger.click();
    const popup = page.locator(`[data-panel="${panel}"]`);
    await expect(popup).toHaveAttribute("data-motion", "true");
    await expect(popup.locator("[data-glass-item]").first()).toHaveCSS("opacity", "1");
    if (panel === "weather") await expect(weather).toHaveCSS("outline-style", "none");
  }
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-panel="network"]')).toHaveCount(0);
  await weather.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-panel="weather"]')).toHaveAttribute("data-motion", "false");
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-panel="weather"]')).toHaveCount(0);
  await expect(weather).toBeFocused();
  await expect(weather).toHaveCSS("outline-style", "solid");
  const firstColor = await dock.evaluate(async element => {
    await Promise.allSettled(element.getAnimations().map(animation => animation.finished));
    return element.style.getPropertyValue("--browser-spotify-surface");
  });
  assert.ok(firstColor);
  await player.evaluate(panel => {
    window.reads = { boxes: 0, items: 0, colors: 0 };
    const bounds = panel.getBoundingClientRect.bind(panel);
    panel.getBoundingClientRect = () => { window.reads.boxes++; return bounds(); };
    const query = panel.querySelectorAll.bind(panel);
    panel.querySelectorAll = selector => {
      if (selector.includes("data-glass-item")) window.reads.items++;
      return query(selector);
    };
    panel.closest(".browser-spotify-dock").addEventListener("glass-measure", () => window.reads.colors++);
  });
  await openClock.click();
  await expect(clock.locator("[data-glass-item]").last()).toHaveCSS("opacity", "1");
  const hidden = await page.evaluate(() => window.reads);
  t.diagnostic("Closed player during world clocks opening " + JSON.stringify(hidden));
  assert.deepEqual(hidden, { boxes: 0, items: 0, colors: 0 });
  await openPlayer.click();
  await expect(player.locator(".browser-spotify-now-playing")).toHaveCSS("opacity", "1");
  await expect(clock).toHaveCount(0);
  assert.equal(await page.evaluate(() => window.reads.colors), 0);
  await openClock.click();
  await openPlayer.click();
  await expect(player.locator(".browser-spotify-now-playing")).toHaveCSS("opacity", "1");
  await expect(player).toBeVisible();
  await expect(clock).toHaveCount(0);
  await expect(wallpaper).toHaveAttribute("data-drawing", "");
  await page.keyboard.press("Escape");
  await expect(player).toBeHidden();
  // A restored palette must survive until the next cover has actually loaded.
  playback.track = { ...first, name: "Second song", imageUrl: "https://widgets.test/cover/next" };
  await page.evaluate(playback => window.events.onmessage({ data: JSON.stringify({ playback }) }), playback);
  await expect(dock.locator(".browser-spotify-copy strong")).toHaveText("Second song");
  const color = () => dock.evaluate(element => element.style.getPropertyValue("--browser-spotify-surface"));
  assert.equal(await color(), firstColor);
  cover.resolve();
  await expect.poll(color).not.toBe(firstColor);
  await expect.poll(() => page.evaluate(() => window.reads.colors)).toBeGreaterThan(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (trial) await page.evaluate(async () => {
    // Queue a hidden repaint. The next click must work immediately on resume,
    // including when reduced motion leaves no continuous loop to rescue it.
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    document.dispatchEvent(new Event("visibilitychange"));
    document.documentElement.style.setProperty("--glass-probe", "resume");
    await new Promise(requestAnimationFrame);
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await openClock.click();
  await expect(dock).toHaveAttribute("data-glass-ready", "");
  await expect(clock.locator("[data-glass-item]").last()).toHaveCSS("opacity", "1");
  await page.keyboard.press("Escape");
  await expect(clock).toHaveCount(0);
  assert.deepEqual(errors, []);
});
