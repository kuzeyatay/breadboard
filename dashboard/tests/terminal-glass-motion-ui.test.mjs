import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { buildTerminalGlassFixture } from "./helpers/terminal-glass-fixture.mjs";
import { chromium, expect } from "@playwright/test";

test("Terminal keeps the live toolbar, wallpaper and refracted rings through refresh and Gardens changes", { timeout: 120_000 }, async t => {
  const { css, js } = await buildTerminalGlassFixture();
  const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 760 }, deviceScaleFactor: 1.25 });
  const errors = [];
  const trial = process.env.BREADBOARD_GLASS_TRIAL !== "0";
  const noDepth = process.env.BREADBOARD_GLASS_NO_DEPTH !== "0";
  if (process.env.BREADBOARD_GLASS_NO_DEPTH !== undefined) {
    await page.addInitScript(value => localStorage.setItem("breadboard:glass-no-depth", value), noDepth ? "1" : "0");
  }
  if (!trial) await page.addInitScript(() => localStorage.setItem("breadboard:pause-hidden-glass", "0"));
  page.on("pageerror", e => errors.push(e.message));
  await page.route("https://glass.test/**", route => route.fulfill({ contentType: "text/html",
    body: '<!doctype html><html data-theme="dark"><body><div id="root"></div></body></html>' }));
  await page.goto("https://glass.test/new-tab");
  await page.addStyleTag({ content: css });
  const setup = fixedTime => {
    if (fixedTime) Date.now = () => fixedTime;
    const state = (browsing = false) => ({
      enabled: true, activeId: 1, selfId: 1, visibleIds: [1],
      tabs: [{ id: 1, title: "Terminal", url: location.href, browser: browsing ? { terminalOrigin: true } : undefined }],
    });
    window.breadboardDesktop = {
      tabs: async () => true,
      getTabsState: async () => fixedTime ? { ...state(), visibleIds: [2] } : state(),
      onTabsState: receive => {
        window.setBrowsing = browsing => receive(state(browsing));
        window.setCovered = covered => receive(covered ? { ...state(), activeId: 2, visibleIds: [2] } : state());
        return () => { delete window.setBrowsing; delete window.setCovered; };
      },
    };
    if (!document.createElement("canvas").getContext("webgl2")) return false;
    const thumb = document.createElement("canvas");
    const ctx = thumb.getContext("2d");
    ctx.fillStyle = "rgb(24, 48, 204)";
    ctx.fillRect(0, 0, thumb.width, thumb.height);
    document.documentElement.style.setProperty("--bb-boot-wallpaper", 'url("' + thumb.toDataURL() + '")');
    document.documentElement.dataset.bootWallpaper = "";
    window.readPixel = (canvas, x = 0.5, y = 0.5) => {
      const gl = canvas.getContext("webgl2");
      const rgb = new Uint8Array(4);
      gl.readPixels(Math.floor(canvas.width * x), Math.floor(canvas.height * y), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgb);
      return Array.from(rgb);
    };
    window.sampleWallpaper = canvas => [0.1, 0.5, 0.9].flatMap(y =>
      [0.1, 0.5, 0.9].flatMap(x => window.readPixel(canvas, x, y)));
    new MutationObserver((_, observer) => {
      const canvas = document.querySelector("[data-ambient-canvas][data-drawing]");
      if (canvas) {
        window.firstPixel = window.readPixel(canvas);
        observer.disconnect();
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["data-drawing"] });
    return true;
  };
  const supported = await page.evaluate(setup, null);
  if (trial) assert.ok(supported, "WebGL2 required to verify the default glass path");
  await page.addScriptTag({ content: js });
  const field = page.getByRole("textbox", { name: "Breadboard path or website" });
  await expect(field).toBeVisible();
  const grid = page.locator("[data-garden-grid]");
  const wallpaper = page.locator("[data-ambient-canvas]");
  if (supported) {
    await expect(wallpaper).toHaveAttribute("data-drawing", "");
    assert.equal(await wallpaper.evaluate(canvas => canvas.getContext("webgl2").getContextAttributes().depth), !noDepth);
    await expect(page.locator("#probe")).toHaveAttribute("data-glass-ready", "");
    const first = await page.evaluate(() => window.firstPixel);
    assert.ok(first.every((v, i) => Math.abs(v - [24,48,204,255][i]) < 4), "first frame preserves the cached palette: " + first);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("breadboard:terminal-wallpaper:dark")?.length)).toBeGreaterThan(10_000);
    const settled = await wallpaper.evaluate(canvas => window.readPixel(canvas));
    assert.notDeepEqual(first, settled);
  }
  await field.evaluate(input => {
    window.field = input;
    window.wallpaper = document.querySelector("[data-ambient-canvas]");
  });
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  for (const kind of ["toolbar", "shortcut"]) {
    if (kind === "toolbar") await refresh.click();
    else assert.equal(await page.evaluate(() => window.dispatchEvent(new Event("breadboard:refresh-page", { cancelable: true }))), false);
    await expect(page.getByRole("progressbar")).toBeVisible();
    await expect(field).toBeVisible();
    await page.evaluate(() => window.completeRefresh());
    await expect(grid).toHaveAttribute("data-revision", kind === "toolbar" ? "1" : "2");
    await expect(page.getByRole("progressbar")).toHaveCount(0);
    assert.ok(await field.evaluate(node => node === window.field && window.wallpaper.isConnected));
  }
  if (supported) {
    const stats = await page.evaluate(async () => {
      let frames = 0, uploaded = 0, copied = 0, scrolls = 0, measures = 0, tiles = 0;
      const lens = document.querySelector("#probe > canvas");
      const ctx = lens.getContext("2d");
      const draw = ctx.drawImage.bind(ctx);
      ctx.drawImage = (...args) => { copied++; draw(...args); };
      const upload = WebGL2RenderingContext.prototype.texSubImage2D;
      const viewport = WebGL2RenderingContext.prototype.viewport;
      WebGL2RenderingContext.prototype.viewport = function (x, y, width, height) {
        if (x || y) {
          if (x % 2 || y % 2) throw Error("unaligned glass edges");
          tiles++;
        }
        return viewport.call(this, x, y, width, height);
      };
      WebGL2RenderingContext.prototype.texSubImage2D = function (...args) {
        uploaded++;
        if (args.at(-1) === window.wallpaper) frames++;
        return upload.apply(this, args);
      };
      document.addEventListener("glass-measure", () => measures++, true);
      document.querySelector("[data-combined-home]").addEventListener("scroll", () => scrolls++);
      // A moving popup used to suspend all glass updates. Leave that marker
      // present and check that the ring still crosses the lens in phase.
      const panel = document.createElement("div");
      panel.dataset.glassPopup = panel.dataset.open = "";
      panel.style.setProperty("--glass-out", ".4");
      document.body.append(panel);
      for (let i = 0; frames < 12 && i < 80; i++) await new Promise(requestAnimationFrame);
      panel.remove();
      WebGL2RenderingContext.prototype.texSubImage2D = upload;
      WebGL2RenderingContext.prototype.viewport = viewport;
      ctx.drawImage = draw;
      return { frames, copied, uploaded, scrolls, measures, tiles };
    });
    t.diagnostic(JSON.stringify(stats));
    assert.ok(stats.frames >= 5 && stats.copied >= stats.frames - 1, "ring and lens draw on the same frames");
    assert.equal(stats.uploaded, stats.frames, "one wallpaper upload shared across visible cards");
    assert.ok(stats.tiles > 0, "multiple lenses share a drawing surface before copying");
    assert.equal(stats.scrolls + stats.measures, 0, "wallpaper changes never force layout events");
    const menuReads = await page.evaluate(() => {
      const menu = document.createElement("div");
      document.body.append(menu);
      const rect = menu.getBoundingClientRect.bind(menu);
      let reads = 0;
      menu.getBoundingClientRect = () => { reads++; return rect(); };
      menu.dispatchEvent(new Event("scroll"));
      menu.remove();
      return reads;
    });
    assert.equal(menuReads, 0, "scrolling a list does not measure it once per glass host");
  }
  const mine = page.getByRole("radio", { name: "My gardens" });
  const shared = page.getByRole("radio", { name: "Public gardens" });
  await shared.click();
  await expect(grid).toHaveAttribute("data-view", "public");
  await page.evaluate(() => {
    for (const value of ["mine", "public", "mine"]) document.querySelector('[data-value="' + value + '"]').click();
  });
  await expect(mine).toHaveAttribute("aria-checked", "true");
  await expect(grid).toHaveAttribute("data-view", "mine");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await mine.press("ArrowRight");
  await expect(shared).toBeFocused();
  await expect(grid).toHaveAttribute("data-view", "public");
  if (supported) {
    await expect(grid.locator(".dashboard-garden-card").first()).toHaveAttribute("data-glass-ready", "");
    const countWallpaperDraws = () => wallpaper.evaluate(async canvas => {
      const gl = canvas.getContext("webgl2");
      const draw = gl.drawArrays.bind(gl);
      let draws = 0;
      gl.drawArrays = (...args) => { draws++; draw(...args); };
      for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
      gl.drawArrays = draw;
      return draws;
    });
    assert.equal(await countWallpaperDraws(), 0, "the reduced-motion wallpaper sleeps while idle");
    await page.setViewportSize({ width: 920, height: 760 });
    await expect.poll(() => wallpaper.evaluate(canvas => canvas.width)).toBe(1150);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(countWallpaperDraws).toBeGreaterThan(0);
    // The local page is still the selected tab while its website is in front.
    await page.evaluate(() => window.setBrowsing(true));
    assert.equal(await countWallpaperDraws(), 0, "a covered Terminal does no continuous rendering");
    await page.evaluate(() => window.setBrowsing(false));
    await expect.poll(countWallpaperDraws).toBeGreaterThan(0);
    await page.evaluate(() => window.setCovered(true));
    await expect.poll(countWallpaperDraws).toBe(0);
    if (trial) {
      // Simulate a hidden guest which still gets frames. A real Chromium
      // background tab may throttle them and mask accidental paint requests.
      const hidden = await wallpaper.evaluate(async canvas => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        await new Promise(requestAnimationFrame);
        const ctx = document.querySelector("#probe > canvas").getContext("2d");
        const gl = canvas.getContext("webgl2");
        const copy = ctx.drawImage.bind(ctx), draw = gl.drawArrays.bind(gl);
        let draws = 0, copies = 0;
        ctx.drawImage = (...args) => { copies++; copy(...args); };
        gl.drawArrays = (...args) => { draws++; draw(...args); };
        for (let i = 0; i < 12; i++) {
          document.documentElement.style.setProperty("--glass-probe", String(i));
          document.dispatchEvent(new Event("breadboard:ambient-lighting-change"));
          await new Promise(requestAnimationFrame);
        }
        ctx.drawImage = copy;
        gl.drawArrays = draw;
        return { copies, draws };
      });
      assert.deepEqual(hidden, { copies: 0, draws: 0 }, "hidden palette changes do not redraw the wallpaper or the lens");
    }
    const seek = await wallpaper.evaluate(canvas => {
      const readTime = Date.now;
      const time = Math.floor(readTime() / 20_000) * 20_000 + 66_000;
      const rings = document.querySelector("[data-terminal-rings]").getAnimations({ subtree: true });
      const gl = canvas.getContext("webgl2");
      const draw = gl.drawArrays.bind(gl);
      const before = window.sampleWallpaper(canvas);
      const lens = document.querySelector("#probe > canvas");
      const ctx = lens.getContext("2d");
      const copy = ctx.drawImage.bind(ctx);
      const pixels = () => Array.from(ctx.getImageData(0, Math.floor(lens.height / 2), lens.width, 1).data);
      const previous = pixels();
      let draws = 0, copies = 0;
      ctx.drawImage = (...args) => { copies++; copy(...args); };
      gl.drawArrays = (...args) => {
        if (!gl.getParameter(gl.FRAMEBUFFER_BINDING)) draws++;
        draw(...args);
      };
      Date.now = () => time;
      try {
        document.documentElement.dispatchEvent(new Event("breadboard:prepare-terminal", { bubbles: true }));
        return {
          time, draws, before, after: window.sampleWallpaper(canvas), copies,
          changed: pixels().some((v, i) => previous[i] !== v),
          cycle: Number(document.querySelector("[data-spotify-background]").dataset.randomCycle),
          expectedCycle: Math.floor(time / 20_000), phases: rings.map(animation => {
            const { duration, direction } = animation.effect.getTiming();
            return [animation.currentTime, time % (direction === "alternate" ? duration * 2 : duration)];
          }),
        };
      } finally {
        Date.now = readTime;
        gl.drawArrays = draw;
        ctx.drawImage = copy;
      }
    });
    assert.equal(seek.phases.length, 4);
    assert.equal(seek.cycle, seek.expectedCycle, "a suspended tab catches up before sampling its first frame");
    for (const [actual, expected] of seek.phases) assert.ok(Math.abs(actual - expected) < 0.1, JSON.stringify(seek));
    assert.notDeepEqual(seek.after, seek.before);
    assert.equal(seek.draws, 1, "the current wallpaper is ready before the shell uncovers this tab");
    if (trial) {
      assert.equal(seek.copies, 1, "a dirty lens is ready on the same frame");
      assert.ok(seek.changed, "the hidden lens received fresh pixels before presentation");
    }
    assert.equal(await countWallpaperDraws(), 0, "preparing one frame leaves the covered page asleep");
    if (trial) await page.evaluate(() => {
      delete document.hidden;
      delete document.visibilityState;
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.evaluate(() => window.setCovered(false));
    assert.equal(await wallpaper.evaluate(canvas => canvas.getContext("webgl2").getError()), 0);

    // A brand new document starts with a deliberately wrong blue thumbnail.
    // Join the resident tab's clock mid-cycle and compare live pixels before
    // presentation, then again after the shell acknowledges the switch.
    await page.reload();
    await page.addStyleTag({ content: css });
    await page.evaluate(setup, seek.time);
    await page.addScriptTag({ content: js });
    await expect(wallpaper).toHaveAttribute("data-drawing", "");
    const fresh = await wallpaper.evaluate(async canvas => {
      document.documentElement.dispatchEvent(new Event("breadboard:prepare-terminal", { bubbles: true }));
      const first = window.sampleWallpaper(canvas);
      window.setCovered(false);
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
      return { first, presented: window.sampleWallpaper(canvas) };
    });
    const difference = pixels => Math.max(...pixels.map((value, i) => Math.abs(value - seek.after[i])));
    const maxDelta = Math.max(difference(fresh.first), difference(fresh.presented));
    t.diagnostic(`Largest channel difference across nine wallpaper samples before and after the switch: ${maxDelta}`);
    assert.ok(maxDelta <= 2, "fresh and resumed tabs show the same colors at the same time");
  }
  assert.deepEqual(errors, []);
});
