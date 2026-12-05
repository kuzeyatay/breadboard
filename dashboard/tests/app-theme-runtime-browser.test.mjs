import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

async function themeFixture(t, { picker = false } = {}) {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    absWorkingDir: root,
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import Runtime from './src/app/components/app-theme-runtime';
      import {usePageAppearance} from './src/app/components/use-page-appearance';
      import {markStartupHydrated} from './src/app/components/startup-readiness';
      import {applyAppTheme} from './src/lib/app-theme';
      ${picker ? "import PageAppearance from './src/app/components/page-appearance';" : ""}
      function App() {
        const appearance = usePageAppearance('theme-test', 'new-tab');
        React.useEffect(markStartupHydrated, []);
        return <><Runtime/><output data-wallpaper={appearance.wallpaper?.src} data-tone={appearance.wallpaperTone}>{appearance.theme}</output>
          ${picker ? '<main className="browser-start-page"><PageAppearance page="new-tab" ownerKey="theme-test" /></main>' : ""}
        </>;
      }
      window.pickTheme = applyAppTheme;
      createRoot(document.getElementById('root')).render(<App/>);
    ` },
    bundle: true, write: false, outfile: "fixture.js", format: "iife", platform: "browser", jsx: "automatic",
  });
  const executablePath = [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/chromium",
  ].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("http://theme.test/**", route => route.fulfill({
    contentType: "text/html", body: '<!doctype html><html data-theme="light"><body><div id="root"></div></body></html>',
  }));
  await page.goto("http://theme.test/?theme=light");
  await page.evaluate(() => {
    window.themeCalls = [];
    window.testVisibility = "visible";
    Object.defineProperty(document, "visibilityState", { get: () => window.testVisibility });
    window.breadboardDesktop = { setTheme: async (theme, schedule) => { window.themeCalls.push({ theme, schedule }); return true; } };
    window.fetch = async () => new Response("{}", { headers: { "Content-Type": "application/json" } });
    localStorage.setItem("breadboard:theme", "light");
  });
  if (picker) {
    const globals = fs.readFileSync(path.join(root, "src/app/globals.css"), "utf8").replace(/^@(import|source) .*;$/gm, "");
    await page.addStyleTag({ content: globals });
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css")).text });
  }
  return { page, errors, mount: () => page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text }) };
}

test("the appearance picker eases the panel and home colors in both directions and respects reduced motion", { timeout: 45_000 }, async t => {
  const { page, errors, mount } = await themeFixture(t, { picker: true });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await mount();
  await expect(page.locator("html")).toHaveAttribute("data-breadboard-startup", "ready");
  await page.getByRole("button", { name: "Customize appearance" }).click();
  const choices = page.getByRole("group", { name: "App theme", exact: true });
  for (const [theme, reduced] of [["Dark", false], ["Light", false], ["Dark", true]]) {
    if (reduced) await page.emulateMedia({ reducedMotion: "reduce" });
    const samples = await choices.getByRole("button", { name: theme, exact: true }).evaluate(async button => {
      const panel = document.querySelector("[data-appearance-panel]");
      const home = document.querySelector(".browser-start-page");
      const read = () => [getComputedStyle(panel).backgroundColor, getComputedStyle(home).backgroundColor,
        getComputedStyle(home).getPropertyValue("--bb-home-glow")];
      const before = read();
      button.click();
      read(); // Resolve the new computed style and its CSS transitions.
      const transitions = [panel, home].flatMap(node => node.getAnimations())
        .filter(a => a instanceof CSSTransition && ["background-color", "--bb-home-glow"].includes(a.transitionProperty));
      for (const a of transitions) a.currentTime = a.effect.getTiming().duration / 2;
      const middle = read();
      await Promise.all(transitions.map(a => a.finished));
      return { before, middle, after: read(), count: transitions.length };
    });
    assert.equal(samples.count, reduced ? 0 : 3);
    for (let i = 0; i < samples.before.length; i++) {
      assert.notEqual(samples.before[i], samples.after[i]);
      if (reduced) assert.equal(samples.middle[i], samples.after[i]);
      else {
        assert.notEqual(samples.middle[i], samples.before[i]);
        assert.notEqual(samples.middle[i], samples.after[i]);
      }
    }
    await expect(choices.getByRole("button", { name: theme, exact: true })).toHaveAttribute("aria-pressed", "true");
    assert.equal(await page.evaluate(() => window.themeCalls.at(-1).theme), theme.toLowerCase());
  }
  await expect(page.locator("html")).not.toHaveAttribute("data-theme-transition", "");
  await page.getByRole("button", { name: "Close appearance" }).click();
  await expect(page.getByRole("button", { name: "Customize appearance" })).toBeFocused();
  assert.deepEqual(errors, []);
});

test("hidden workspace pages defer theme painting and catch up when shown", { timeout: 30_000 }, async (t) => {
  const { page, errors, mount } = await themeFixture(t);
  await mount();
  await expect.poll(() => page.evaluate(() => window.themeCalls.length)).toBeGreaterThan(0);
  await expect(page.locator("output")).toHaveText("light");
  const callsBefore = await page.evaluate(() => {
    window.testVisibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    return window.themeCalls.length;
  });
  // A different tab picks dark while this renderer is parked.
  await page.evaluate(() => {
    localStorage.setItem("breadboard:theme", "dark");
    window.dispatchEvent(new StorageEvent("storage", { key: "breadboard:theme", newValue: "dark" }));
    window.dispatchEvent(new CustomEvent("breadboard:theme-change", { detail: "dark" }));
  });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
  assert.equal(await page.locator("output").textContent(), "light");
  assert.equal(await page.evaluate(() => window.themeCalls.length), callsBefore);
  await page.evaluate(() => {
    window.testVisibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("output")).toHaveText("dark");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  assert.equal(new URL(page.url()).searchParams.get("theme"), "dark");
  assert.equal(await page.evaluate(() => window.themeCalls.at(-1).theme), "dark");
  // Manual reversals still apply immediately and preserve this document.
  await page.evaluate(() => { window.documentMarker = {}; window.pickTheme("light"); window.pickTheme("dark"); window.pickTheme("light"); });
  await expect(page.locator("output")).toHaveText("light");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
  assert.equal(await page.evaluate(() => !!window.documentMarker), true);
  // A sunset while the app is hidden is resolved on return, without waking
  // the parked renderer or repainting its wallpaper in the background.
  await page.clock.setFixedTime(new Date(2026, 8, 20, 23));
  const beforeSunset = await page.evaluate(() => {
    window.testVisibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    localStorage.setItem("breadboard:theme-mode", "sun");
    localStorage.removeItem("breadboard:theme-override-until");
    window.dispatchEvent(new Event("breadboard:theme-mode-change"));
    return window.themeCalls.length;
  });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
  assert.equal(await page.evaluate(() => window.themeCalls.length), beforeSunset);
  await page.evaluate(() => {
    window.testVisibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.locator("output")).toHaveText("dark");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  assert.equal(await page.evaluate(() => window.themeCalls.at(-1).schedule.mode), "sun");
  assert.deepEqual(errors, []);
});

test("Terminal waits for saved appearance and decoded wallpaper before its first ready frame", async (t) => {
  const { page, mount, errors } = await themeFixture(t);
  const wallpaper = "/browser-wallpapers/alpine-dawn.webp";
  let releaseImage;
  await page.route("**" + wallpaper, route => {
    releaseImage = () => route.fulfill({ contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="black"/></svg>' });
  });
  await page.evaluate(() => {
    const previousFetch = window.fetch;
    window.fetch = (url, init) => !String(url).startsWith("/api/profile/page-appearance") ? previousFetch(url, init) : new Promise(resolve => {
      window.releasePreferences = () => resolve(Response.json({ preferences: {
        light: { background: "alpine-dawn", nextChangeAt: null },
      } }));
    });
    window.readyFrames = [];
    function inspectFrame() {
      if (document.documentElement.dataset.breadboardStartup === "ready") {
        const output = document.querySelector("output");
        window.readyFrames.push([output?.dataset.wallpaper, output?.dataset.tone]);
      }
      requestAnimationFrame(inspectFrame);
    }
    requestAnimationFrame(inspectFrame);
  });
  await mount();
  await page.waitForFunction(() => typeof window.releasePreferences === "function");
  await expect(page.locator("html")).toHaveAttribute("data-breadboard-startup", "loading");
  await page.evaluate(() => window.releasePreferences());
  await expect.poll(() => typeof releaseImage).toBe("function");
  await expect(page.locator("html")).toHaveAttribute("data-breadboard-startup", "loading");
  await releaseImage();
  await page.waitForFunction(() => window.readyFrames.length >= 2);
  const frames = await page.evaluate(() => window.readyFrames);
  for (const frame of frames) assert.deepEqual(frame, [wallpaper, "dark"]);
  assert.deepEqual(errors, []);
});
