import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

test("Terminal keeps audio alive while idle and only redraws changed dock widgets", { timeout: 180_000 }, async t => {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { BrowserDock } from "./src/app/browser/browser-home-widgets";
      function App() {
        const [mode, setMode] = React.useState("spare");
        window.setMode = setMode;
        const [panel,setPanel] = React.useState(null);
        const setPanelOpen = React.useCallback((id,open) =>
          setPanel(current => open ? id : current === id ? null : current), []);
        return <BrowserDock active={mode === "active"} preparing={mode === "spare"}
          openPanel={panel} setPanelOpen={setPanelOpen}/>;
      }
      createRoot(document.getElementById("root")).render(<App/>);
    ` },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", outfile: "widgets.js",
    define: { "process.env.NODE_ENV": '"production"' },
    // Count actual component executions without modifying the shipped player
    // or making this a timing benchmark sensitive to the host GPU.
    plugins: [{ name: "count-widget-renders", setup(builder) {
      builder.onLoad({ filter: /browser-home-widgets\.tsx$/ }, ({ path: filename }) => ({
        loader: "tsx", contents: fs.readFileSync(filename, "utf8")
          .replace("const playerGlass = ", "window.renders.player++; const playerGlass = ")
          .replace("const battery = useBatteryStatus(", "window.renders.battery++; const battery = useBatteryStatus(")
          .replace("const network = useNetworkStatus(", "window.renders.network++; const network = useNetworkStatus(")
          .replace("const { time, day } = ", "window.renders.clock++; const { time, day } = "),
      }));
    } }],
  });
  const script = bundle.outputFiles.find(file => file.path.endsWith(".js")).text;
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ timezoneId: "UTC", locale: "en-US" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.clock.install({ time: new Date("2026-01-15T12:33:00Z") });
  await page.clock.pauseAt(new Date("2026-01-15T12:33:55Z"));
  await page.addInitScript(() => {
    window.renders = { player: 0, battery: 0, network: 0, clock: 0 };
    window.calls = { status: 0, renew: 0, streams: 0 };
    window.battery = Object.assign(new EventTarget(), { level: 0.83, charging: false, dischargingTime: 5400 });
    window.network = Object.assign(new EventTarget(), { downlink: 10, effectiveType: "4g", rtt: 5 });
    Object.defineProperty(navigator, "getBattery", { value: async () => window.battery });
    Object.defineProperty(navigator, "connection", { value: window.network });
    window.EventSource = class {
      constructor() { window.stream = this; window.calls.streams++; }
      close() { window.stream = null; }
    };
    const track = { id: "0123456789abcdefghijAB", name: "First song", artist: "Test", album: "Album",
      durationMs: 200000, uri: "spotify:track:0123456789abcdefghijAB", imageUrl: null };
    const engine = { ready: true, deviceId: "breadboard", status: "ready", error: null };
    window.playback = { track, deviceId: engine.deviceId, isPlaying: false, positionMs: 0 };
    window.sample = () => window.stream.onmessage({ data: JSON.stringify({ playback: window.playback }) });
    window.fetch = async url => {
      if (String(url).endsWith("/engine")) {
        window.calls.renew++;
        return Response.json(engine);
      }
      if (String(url).endsWith("/api/browser/spotify")) {
        window.calls.status++;
        return Response.json({ connected: true, status: "connected", history: [track], playback: window.playback, engine });
      }
      return Response.json({});
    };
  });
  await page.route("https://widgets.test/**", route => route.request().url().endsWith("/app.js")
    ? route.fulfill({ contentType: "text/javascript", body: script })
    : route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div><script src="/app.js"></script>' }));
  await page.goto("https://widgets.test");
  const title = page.locator(".browser-spotify-copy strong");
  await expect(title).toHaveText("First song");
  await expect(page.locator(".browser-battery")).toContainText("83");
  await page.clock.runFor(60_000);
  const spare = await page.evaluate(() => window.calls);
  t.diagnostic("Prepared dock over 60s " + JSON.stringify(spare));
  assert.equal(spare.status, 1);
  assert.equal(spare.streams, 0);
  assert.ok(spare.renew >= 3);

  await page.evaluate(() => window.setMode("active"));
  await expect.poll(() => page.evaluate(() => window.calls.streams)).toBe(1);
  const clock = page.locator(".browser-dock-time strong");
  await expect(clock).toContainText("12:34");
  const before = await page.evaluate(() => window.renders);
  for (const count of Object.values(before)) assert.ok(count > 0);
  for (let i = 0; i < 10; i++) {
    await page.evaluate(() => {
      window.battery.dischargingTime--;
      window.battery.dispatchEvent(new Event("dischargingtimechange"));
      window.network.rtt++;
      window.network.dispatchEvent(new Event("change"));
      window.sample();
    });
    await page.clock.runFor(1000);
  }
  await expect(clock).toContainText("12:35");
  const after = await page.evaluate(() => window.renders);
  t.diagnostic("Ten duplicate samples, one poll and a minute boundary " +
    JSON.stringify(Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]))));
  assert.deepEqual(after, { ...before, clock: before.clock + 1 });
  assert.ok(await page.evaluate(() => window.calls.status >= 2));
  await page.evaluate(() => {
    window.battery.level = 0.82;
    window.battery.dispatchEvent(new Event("levelchange"));
  });
  await expect(page.locator(".browser-battery")).toContainText("82");
  assert.equal(await page.evaluate(() => window.renders.player), before.player);
  await page.evaluate(() => {
    window.playback.track.name = "Updated title";
    window.playback.isPlaying = true;
    window.sample();
  });
  await expect(title).toHaveText("Updated title");
  await expect(page.getByRole("button", { name: "Pause Spotify", exact: true })).toBeEnabled();
  const playing = await page.evaluate(() => window.renders);
  for (let i = 0; i < 5; i++) {
    await page.clock.runFor(1000);
    await page.evaluate(() => { window.playback.positionMs += 1000; window.sample(); });
  }
  assert.deepEqual(await page.evaluate(() => window.renders), playing);
  await page.evaluate(() => window.setMode("hidden"));
  await expect.poll(() => page.evaluate(() => window.stream === null)).toBe(true);
  const hidden = await page.evaluate(() => window.calls);
  await page.clock.runFor(60_000);
  const parked = await page.evaluate(() => window.calls);
  assert.equal(parked.status, hidden.status);
  assert.ok(parked.renew > hidden.renew);
  assert.deepEqual(errors, []);
});
