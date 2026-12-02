import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

async function themeFixture(t) {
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
      function App() {
        const appearance = usePageAppearance('theme-test', 'new-tab');
        React.useEffect(markStartupHydrated, []);
        return <><Runtime/><output data-wallpaper={appearance.wallpaper?.src} data-tone={appearance.wallpaperTone}>{appearance.theme}</output></>;
      }
      window.pickTheme = applyAppTheme;
      createRoot(document.getElementById('root')).render(<App/>);
    ` },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic",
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
  return { page, errors, mount: () => page.addScriptTag({ content: bundle.outputFiles[0].text }) };
}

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
