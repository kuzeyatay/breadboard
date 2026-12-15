import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

// Exercise the real singleton and browser EventTarget semantics. No shader
// compilation, GPU, desktop or live document is needed to lose the context.
function fixture(localStorage) {
  const media = new EventTarget();
  const window = Object.assign(new EventTarget(), { matchMedia: () => media, localStorage });
  const observers = new Set(), frames = new Map(), canvases = [];
  let serial = 0;
  const gl = new Proxy({}, { get: (_, name) => /^[A-Z]/.test(name) ? 1 : () => ({}) });
  const document = {
    body: new EventTarget(), documentElement: new EventTarget(),
    createElement(tag) {
      assert.equal(tag, "canvas");
      const canvas = Object.assign(new EventTarget(), {
        width: 300, height: 150,
        getContext(kind, options) {
          if (kind !== "webgl2") return {};
          this.options = options;
          return gl;
        },
      });
      canvases.push(canvas);
      return canvas;
    },
  };
  class MutationObserver {
    observe() { observers.add(this); }
    disconnect() { observers.delete(this); }
  }
  const env = {
    window, document, MutationObserver,
    requestAnimationFrame(fn) { frames.set(++serial, fn); return serial; },
    cancelAnimationFrame(id) { frames.delete(id); },
  };
  const source = readFileSync(new URL("../src/vendor/liquid-glass/engine.ts", import.meta.url), "utf8");
  const { code } = transformSync(source, { format: "cjs", loader: "ts" });
  const module = { exports: {} };
  new Function("module", ...Object.keys(env), code)(module, ...Object.values(env));
  const listeners = () => [
    ...["pointermove", "pointerdown", "pointerup", "pointercancel", "keydown", "keyup", "focusout", "resize"]
      .map(type => getEventListeners(window, type).length),
    getEventListeners(media, "change").length,
    getEventListeners(document.documentElement, "pointerleave").length,
  ];
  return {
    ...module.exports, frames, observers, listeners, canvases,
    step() {
      for (const [id, fn] of [...frames]) {
        frames.delete(id);
        fn(16);
      }
    },
  };
}

test("the two flat contexts omit depth by default and honor rollback without changing other attributes", () => {
  const source = readFileSync(new URL("../src/app/components/ambient-canvas.tsx", import.meta.url), "utf8");
  const { code } = transformSync(source + "\nexport { createPainter };", { format: "cjs", loader: "tsx" });
  for (const value of [null, "0", "1", "invalid", "blocked"]) {
    const depth = value !== null && value !== "1";
    const f = fixture({ getItem(key) {
      if (value === "blocked") throw new Error("storage denied");
      return key === "breadboard:glass-no-depth" ? value : null;
    } });
    assert.ok(f.getGlassEngine());
    assert.deepEqual(f.canvases[0].options, { alpha: true, premultipliedAlpha: true, antialias: false, depth });
    const painter = { exports: {} };
    new Function("module", "require", code)(painter, id => id.endsWith("liquid-glass/engine") ? f : {});
    let attributes;
    painter.exports.createPainter({ getContext(kind, options) {
      assert.equal(kind, "webgl2");
      attributes = options;
      return null;
    } });
    assert.deepEqual(attributes, { alpha: false, antialias: false, depth, preserveDrawingBuffer: true, powerPreference: "low-power" });
  }
});

test("lost glass engines release global handlers and scratch pixels, leaving only host motion", () => {
  const f = fixture();
  let previous, counts;
  for (let cycle = 0; cycle < 20; cycle++) {
    const index = f.canvases.length;
    const engine = f.getGlassEngine();
    assert.ok(engine);
    const context = f.canvases[index];
    if (previous) {
      previous.dispatchEvent(new Event("webglcontextlost"));
      assert.equal(f.getGlassEngine(), engine, "a late event must not orphan the replacement");
    }
    counts ??= f.listeners();
    assert.ok(counts.every(n => n > 0));
    assert.deepEqual(f.listeners(), counts);
    assert.equal(f.observers.size, 2);
    let lost = 0, clears = 0, steps = 0;
    const host = { width: 32, height: 16 };
    const wall = { width: 800, height: 600 };
    const view = { canvas: host, lost: () => lost++, ctx: { clearRect: () => clears++ } };
    engine.wallpaper({ canvas: wall, box: 1, crossesRing: () => false });
    engine.add(view);
    engine.drive(() => ++steps < 2);
    assert.equal(f.frames.size, 1);
    if (cycle % 2) engine.setWallpaperHidden(wall, true);
    context.dispatchEvent(new Event("webglcontextlost"));
    assert.equal(lost, 1);
    assert.equal(clears, 1);
    assert.equal(host.width, 32);
    assert.equal(wall.width, 800);
    assert.ok(f.canvases.slice(index + 1).every(canvas => canvas.width <= 1));
    assert.equal(f.observers.size, 0);
    assert.ok(f.listeners().every(n => n === 0));
    assert.equal(f.frames.size, 1, "only the motion handoff remains");
    f.step();
    f.step();
    assert.equal(steps, 2);
    engine.remove(view);
    engine.wake();
    assert.equal(f.frames.size, 0);
    previous = context;
  }
});
