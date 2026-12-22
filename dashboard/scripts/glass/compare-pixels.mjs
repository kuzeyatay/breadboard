// Compare the entire Terminal fixture at fixed palette and animation times.
// Run separately from performance tests. No production process is touched.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { chromium } from "@playwright/test";
import sharp from "sharp";
import { buildTerminalGlassFixture } from "../../tests/helpers/terminal-glass-fixture.mjs";

const [file, out, mode] = process.argv.slice(2);
assert(!mode || mode === "--live-resize", "Only --live-resize is supported");
const liveResize = mode === "--live-resize";
assert(file && basename(file) === "ambient-canvas.tsx" && out, "Pass control ambient-canvas.tsx and a fresh output directory");
mkdirSync(out);
const arms = [
  await buildTerminalGlassFixture({ gardenContents: true, painterSource: readFileSync(file, "utf8") }),
  await buildTerminalGlassFixture({ gardenContents: true }),
];
assert.equal(arms[0].css, arms[1].css);
const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(existsSync);
const browser = await chromium.launch({ headless: true, executablePath });
const results = [];

const large = { width: 1000, height: 760 }, small = { width: 879, height: 627 };
async function frames(arm, theme, scale, motion, viewport, phases) {
  const page = await browser.newPage({ viewport,
    reducedMotion: motion, deviceScaleFactor: scale, colorScheme: theme });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.route("**/*", route => route.request().resourceType() === "document"
      ? route.fulfill({ contentType: "text/html", body: `<!doctype html><html data-theme="${theme}"><body><div id="root"></div></body></html>` })
      : route.abort());
    await page.goto("https://glass.test/terminal");
    await page.addStyleTag({ content: arm.css });
    await page.evaluate(() => {
      window.sampleTime = Date.UTC(2026, 0, 1) + 2_500;
      Date.now = () => window.sampleTime;
      const tabs = { enabled: true, activeId: 1, selfId: 1, visibleIds: [2],
        tabs: [{ id: 1, title: "Terminal", url: location.href }] };
      window.breadboardDesktop = { tabs: async () => true, getTabsState: async () => tabs, onTabsState: () => () => {} };
    });
    await page.addScriptTag({ content: arm.js });
    await page.waitForSelector("[data-ambient-canvas][data-drawing]");
    await page.waitForSelector("#probe[data-glass-ready] > canvas");
    await page.evaluate(() => document.fonts.ready);
    const shots = [];
    for (const phase of phases) {
      if (liveResize && phase === 24100) await page.setViewportSize(small);
      if (phase === 25600) {
        await page.evaluate(() => {
          // A second palette mid-blend exercises fractional RGB channels in
          // the live layers, while keeping album art and playback offline.
          const lights = document.querySelectorAll('[data-ambient-layer][data-active="true"] > span');
          if (!lights.length) throw Error("No live lights in the test scene");
          for (const [i, light] of lights.entries()) {
            light.style.setProperty("--ambient-previous-color", i % 2 ? "#3d31ac" : "#bc5be1");
            light.style.setProperty("--ambient-current-color", i % 2 ? "#d98344" : "#47aca2");
          }
        });
        await page.addStyleTag({ content: '[data-ambient-layer][data-active="true"] > span::after { opacity: .43 !important; }' });
      }
      if (liveResize && phase === 31000) await page.setViewportSize(large);
      await page.evaluate(async phase => {
        window.sampleTime = Date.UTC(2026, 0, 1) + phase;
        for (let i = 0; i < 6; i++) {
          for (const animation of document.getAnimations()) {
            animation.pause();
            animation.currentTime = phase;
          }
          document.documentElement.dispatchEvent(new Event("breadboard:prepare-terminal", { bubbles: true }));
          await new Promise(requestAnimationFrame);
        }
        const gl = document.querySelector("[data-ambient-canvas]").getContext("webgl2");
        if (gl.isContextLost() || gl.getError()) throw Error("Invalid WebGL frame");
      }, phase);
      const png = await page.screenshot({ scale: "device", caret: "hide" });
      const pixels = await sharp(png).removeAlpha().raw().toBuffer();
      shots.push({ png, pixels, phase, hash: createHash("sha256").update(pixels).digest("hex") });
    }
    assert.deepEqual(errors, []);
    if (motion !== "reduce" && phases[0] === 2500) {
      assert.equal(new Set(shots.slice(0, 3).map(frame => frame.hash)).size, 3, "Frozen wallpaper");
    }
    if (phases.includes(24100)) {
      assert.notEqual(shots[phases.indexOf(24100)].hash, shots[phases.indexOf(25600)].hash, "Frozen palette");
    }
    return shots;
  } finally { await page.close(); }
}

// On some GPUs a live resize changes the rasterization of the address-bar
// shadow even between two identical builds. Measure that sequence separately
// with the same strict pixel gate. Never mask or tolerate a differing pixel.
async function capture(arm, theme, scale, motion) {
  const initial = motion === "reduce" ? [2500] : [2500, 9300, 21100];
  if (liveResize) return frames(arm, theme, scale, motion, large, [...initial, 24100, 25600, 31000]);
  return [
    ...await frames(arm, theme, scale, motion, large, initial),
    ...await frames(arm, theme, scale, motion, small, [24100, 25600, 31000]),
  ];
}

try {
  for (const theme of ["light", "dark"]) for (const scale of [1, 1.25]) for (const motion of ["no-preference", "reduce"]) {
    const control = await capture(arms[0], theme, scale, motion);
    const trial = await capture(arms[1], theme, scale, motion);
    for (const [i, a] of control.entries()) {
      const b = trial[i];
      assert.equal(a.pixels.length, b.pixels.length);
      let changed = 0, max = 0;
      for (let j = 0; j < a.pixels.length; j += 3) {
        const d = Math.max(Math.abs(a.pixels[j] - b.pixels[j]),
          Math.abs(a.pixels[j+1] - b.pixels[j+1]), Math.abs(a.pixels[j+2] - b.pixels[j+2]));
        if (d) changed++;
        max = Math.max(max, d);
      }
      const key = [theme, scale, motion, a.phase].join("-");
      if (changed) {
        writeFileSync(join(out, key + "-control.png"), a.png);
        writeFileSync(join(out, key + "-trial.png"), b.png);
      }
      results.push({ key, liveResize, pixels: a.pixels.length / 3, changed, max, control: a.hash, trial: b.hash });
      console.log(key, changed, "changed pixels, max channel difference", max);
    }
  }
  writeFileSync(join(out, "pixels.json"), JSON.stringify(results, null, 2));
  assert.equal(results.filter(row => row.changed).length, 0, "Inspect saved frames with pixel differences");
} finally { await browser.close(); }
