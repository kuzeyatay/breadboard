"use client";

// The Terminal's ambient wallpaper and its two rings, painted on one canvas.
//
// Terminal widgets are liquid glass (src/vendor/liquid-glass, via
// new-tab/terminal-glass.tsx). That glass pictures the page behind it with a
// DOM snapshot, which paints <canvas> elements as they are but cannot paint
// the CSS wallpaper (masks, ::before/::after palettes, blend modes) or the
// rings (pseudo-elements). So the wallpaper is also drawn here: the same
// light field the CSS paints, evaluated per pixel, plus the rings. While this
// canvas draws, the CSS wallpaper and rings are hidden under it
// (combined-home.module.css), so the screen and the glass see one picture.
// It redraws at most 30 times a second and only when something it reads
// changed; one draw is a single full-screen quad.

import { useEffect, useRef } from "react";
import { isAmbientTabPresented, subscribeDesktopTabs } from "@/lib/desktop-browser-tabs";
import { BOOT_SIZE, bootWallpaperKey, encodeBootWallpaper } from "@/lib/terminal-boot-wallpaper";
import { AMBIENT_LIGHTING_CHANGE } from "@/lib/ambient-frame-governor";

const ACTIVE_BACKGROUND = '[data-spotify-background][data-active="true"]';
/** The Terminal's ring outlines (globals.css .browser-start-page::before/::after). */
const RINGS = "[data-terminal-rings]";
const MAX_LIGHTS = 8;
/** 30 a second, less a little so a 60 Hz display lands every other frame. */
const FRAME_MS = 1000 / 30 - 2;
/**
 * The first frame fades in from the picture the page painted before its
 * scripts ran (lib/terminal-boot-wallpaper.ts) over this long. That picture is
 * close to now's wallpaper, not equal to it; slower, the rest of the way reads
 * as the wallpaper's own drift, not as a change of colour.
 */
const FADE_MS = 1500;
/** Saved at most this often while shown (each save is a storage event in every other tab), and whenever it stops. */
const BOOT_SAVE_MS = 30_000;

const VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

// field() repeats spotify-ambient-background.module.css: each .light is a box
// under its animated transform, masked by radial-gradient(ellipse at center,
// #000 12%, 85% 32%, transparent 72%), source-over in light theme and
// screen-blended in dark; then the .wash ellipse at 50% 38%. rings() draws the
// two ring outlines over it.
const FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uScale;
uniform float uHeight;
uniform vec2 uOffset;
uniform vec2 uField;
uniform int uCount;
uniform mat2 uInv[${MAX_LIGHTS}];
uniform vec2 uCenter[${MAX_LIGHTS}];
uniform vec2 uHalf[${MAX_LIGHTS}];
uniform vec4 uLight[${MAX_LIGHTS}];
uniform vec3 uBase;
uniform float uDark;
uniform vec3 uWash;
uniform vec3 uWashA;
uniform vec4 uRing[2];
uniform vec2 uRingTurn[2];
uniform vec4 uRingInk[2];
uniform float uRingWidth;
uniform sampler2D uPrev;
uniform float uFade;
uniform vec2 uSize;
out vec4 outColor;

vec3 field(vec2 p) {
  vec3 c = uBase;
  for (int i = 0; i < ${MAX_LIGHTS}; i++) {
    if (i >= uCount) break;
    vec2 q = uInv[i] * (p - uCenter[i]);
    if (abs(q.x) > uHalf[i].x || abs(q.y) > uHalf[i].y) continue;
    float t = length(q / (uHalf[i] * 1.41421356));
    float m = t < 0.12 ? 1.0 : t < 0.32 ? mix(1.0, 0.85, (t - 0.12) / 0.2) : mix(0.85, 0.0, clamp((t - 0.32) / 0.4, 0.0, 1.0));
    vec3 l = uLight[i].rgb;
    c = mix(c, uDark > 0.5 ? 1.0 - (1.0 - c) * (1.0 - l) : l, m * uLight[i].a);
  }
  vec2 w = (p - vec2(0.5, 0.38) * uField) / (vec2(0.5, 0.38) * uField) / 1.9137;
  float t = length(w);
  float a = t < 0.55 ? mix(uWashA.x, uWashA.y, t / 0.55) : mix(uWashA.y, uWashA.z, clamp((t - 0.55) / 0.45, 0.0, 1.0));
  return mix(c, uWash, a);
}

// The pane's corners: uCorner 2 is a circular arc, 4 a squircle, as CSS
// corner-shape: squircle (superellipse(2), |x|^4 + |y|^4 = 1) draws it.
// The rings: ellipse outlines uRingWidth px wide, anti-aliased as a Gaussian
// of the same ink (sigma 0: just the line's own width).
vec3 rings(vec3 c, vec2 p, float sigma) {
  for (int i = 0; i < 2; i++) {
    if (uRingInk[i].a <= 0.0) continue;
    vec2 v = p - uRing[i].xy;
    vec2 q = vec2(uRingTurn[i].x * v.x + uRingTurn[i].y * v.y, -uRingTurn[i].y * v.x + uRingTurn[i].x * v.y);
    vec2 ab = uRing[i].zw;
    float l = length(q / ab);
    float dist = (l - 1.0) * l / max(length(q / (ab * ab)), 1e-6);
    float s = sqrt(sigma * sigma + uRingWidth * uRingWidth / 12.0);
    float ink = min(1.0, uRingWidth / (2.5066 * s)) * exp(-0.5 * dist * dist / (s * s));
    c = mix(c, uRingInk[i].rgb, uRingInk[i].a * ink);
  }
  return c;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uHeight - gl_FragCoord.y) / uScale + uOffset;
  vec3 c = rings(field(p), p, 0.0);
  if (uFade > 0.0) c = mix(c, texture(uPrev, gl_FragCoord.xy / uSize).rgb, uFade);
  outColor = vec4(c, 1.0);
}`;

const colorCache = new Map<string, [number, number, number, number]>();
let colorContext: CanvasRenderingContext2D | null = null;
/** Any CSS colour → sRGB 0..1 and alpha, by letting a 2D context normalise it. */
function parseColor(value: string): [number, number, number, number] {
  const key = value.trim();
  const cached = colorCache.get(key);
  if (cached) return cached;
  colorContext ??= document.createElement("canvas").getContext("2d");
  let rgba: [number, number, number, number] = [0, 0, 0, 0];
  if (colorContext && key) {
    colorContext.fillStyle = "#000";
    colorContext.fillStyle = key;
    const s = String(colorContext.fillStyle);
    if (s.startsWith("#")) rgba = [parseInt(s.slice(1, 3), 16) / 255, parseInt(s.slice(3, 5), 16) / 255, parseInt(s.slice(5, 7), 16) / 255, 1];
    else if (s.startsWith("color(srgb")) {
      // color-mix() results keep this form, channels already 0..1.
      const [r, g, b, a = 1] = s.slice(10, -1).split(/[\s/]+/).filter(Boolean).map(Number);
      rgba = [r, g, b, a];
    } else {
      const [r, g, b, a = 1] = s.slice(s.indexOf("(") + 1, -1).split(",").map(Number);
      rgba = [r / 255, g / 255, b / 255, a];
    }
  }
  colorCache.set(key, rgba);
  return rgba;
}

/** CSS filter saturate(s), as the spec's colour matrix. */
function saturate([r, g, b]: number[], s: number): [number, number, number] {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return [
    clamp((0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * b),
    clamp((0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * b),
    clamp((0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * b),
  ];
}

/** [a, b, c, d, e, f] of a computed transform. */
function parseMatrix(value: string): number[] {
  if (!value || value === "none") return [1, 0, 0, 1, 0, 0];
  const m = value.slice(value.indexOf("(") + 1, -1).split(",").map(Number);
  return m.length === 16 ? [m[0], m[1], m[4], m[5], m[12], m[13]] : m;
}

/** draw() says whether the picture changed. */
/** `palette`: the wallpaper's colours as of the last draw (not where its lights are). */
/** fadeFrom(): the next frames fade in from `image` (the picture painted before the first frame). */
type Painter = { draw: () => boolean; dispose: () => void; palette: string; fadeFrom: (image: HTMLImageElement) => void };

function createPainter(canvas: HTMLCanvasElement): Painter | null {
  // preserveDrawingBuffer: the glass's snapshot copies this canvas with
  // drawImage at any time, not only in the frame it was drawn.
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, preserveDrawingBuffer: true, powerPreference: "low-power" });
  if (!gl) return null;
  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "shader");
    return shader;
  };
  const program = gl.createProgram()!;
  gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link");
  gl.useProgram(program);
  gl.bindVertexArray(gl.createVertexArray());
  const u = (name: string) => gl.getUniformLocation(program, name);
  const loc = Object.fromEntries(["uScale", "uHeight", "uOffset", "uField", "uCount", "uInv", "uCenter", "uHalf", "uLight",
    "uBase", "uDark", "uWash", "uWashA", "uRing", "uRingTurn", "uRingInk", "uRingWidth", "uPrev", "uFade", "uSize"].map(n => [n, u(n)]));
  // The picture a fade starts from (texture unit 0, the only one).
  const previous = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, previous);
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  gl.uniform1i(loc.uPrev, 0);
  // How much of the old picture still shows (1 → 0), and when it last went down.
  let fade = 0;
  let fadeAt = 0;
  const inv = new Float32Array(MAX_LIGHTS * 4);
  const center = new Float32Array(MAX_LIGHTS * 2);
  const half = new Float32Array(MAX_LIGHTS * 2);
  const light = new Float32Array(MAX_LIGHTS * 4);
  const ring = new Float32Array(8);
  const ringTurn = new Float32Array(4);
  const ringInk = new Float32Array(8);
  // The last frame's numbers, compared one by one (no string built per frame).
  let last: number[] = [];
  const painter: Painter = {
    palette: "",
    // Not loseContext(): a remount (StrictMode, Fast Refresh) gets this same
    // context back from getContext and could not compile into a lost one.
    dispose: () => { gl.deleteProgram(program); gl.deleteTexture(previous); },
    fadeFrom(image) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      fade = 1;
      fadeAt = performance.now();
    },
    draw() {
      const scope = canvas.closest<HTMLElement>("[data-combined-home]") ?? document.body;
      const background = scope.querySelector<HTMLElement>(ACTIVE_BACKGROUND);
      if (!background || gl.isContextLost()) {
        delete canvas.dataset.drawing;
        last = [];
        return false;
      }
      const field = background.getBoundingClientRect();
      const box = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(box.width * dpr));
      const height = Math.max(1, Math.round(box.height * dpr));

      // The light field, read from the wallpaper's own (governor-sampled) styles.
      let count = 0;
      const signature: number[] = [width, height, box.x - field.x, box.y - field.y];
      let palette = "";
      // By frames drawn, at most one frame's worth each: a page busy just after it is
      // shown (it often is) must not use the fade up unseen and then cut.
      if (fade > 0) {
        const now = performance.now();
        fade = Math.max(0, fade - Math.min(now - fadeAt, 1000 / 30) / FADE_MS);
        fadeAt = now;
      }
      signature.push(fade);
      for (const layer of background.querySelectorAll<HTMLElement>(":scope > [data-ambient-layer]")) {
        const layerOpacity = Number(getComputedStyle(layer).opacity);
        if (layerOpacity < 0.002) continue;
        for (const span of layer.children as HTMLCollectionOf<HTMLElement>) {
          if (count === MAX_LIGHTS) break;
          const style = getComputedStyle(span);
          const [a, b, c, d, e, f] = parseMatrix(style.transform);
          const det = a * d - b * c || 1;
          inv.set([d / det, -b / det, -c / det, a / det], count * 4);
          center.set([span.offsetLeft + span.offsetWidth / 2 + e, span.offsetTop + span.offsetHeight / 2 + f], count * 2);
          half.set([span.offsetWidth / 2, span.offsetHeight / 2], count * 2);
          const previous = parseColor(span.style.getPropertyValue("--ambient-previous-color"));
          const current = parseColor(span.style.getPropertyValue("--ambient-current-color"));
          const blend = Number(getComputedStyle(span, "::after").opacity);
          const amount = Number(/saturate\(([\d.]+)/.exec(style.filter)?.[1] ?? 1);
          const rgb = saturate([0, 1, 2].map(i => previous[i] + (current[i] - previous[i]) * blend), amount);
          light.set([...rgb, Number(style.opacity) * layerOpacity], count * 4);
          signature.push(a, b, c, d, e, f, ...rgb, light[count * 4 + 3]);
          palette += rgb.map(v => Math.round(v * 40)).join(".") + ";";
          count++;
        }
      }

      // The rings, read from their own (governor-sampled) styles. border-box:
      // the line's middle lies half a border inside the box; the transform is
      // a turn about the centre.
      ringInk.fill(0);
      let ringWidth = 1;
      const ringHost = scope.querySelector<HTMLElement>(RINGS);
      const hostBox = ringHost?.getBoundingClientRect();
      for (const [i, pseudo] of ["::before", "::after"].entries()) {
        if (!ringHost || !hostBox) break;
        const style = getComputedStyle(ringHost, pseudo);
        const w = parseFloat(style.width);
        const h = parseFloat(style.height);
        if (style.content === "none" || style.display === "none" || !(w > 0) || !(h > 0)) continue;
        ringWidth = parseFloat(style.borderTopWidth) || 1;
        const [a, b] = parseMatrix(style.transform);
        const turn = Math.hypot(a, b) || 1;
        ring.set([hostBox.x + parseFloat(style.left) + w / 2 - field.x, hostBox.y + parseFloat(style.top) + h / 2 - field.y,
          w / 2 - ringWidth / 2, h / 2 - ringWidth / 2], i * 4);
        ringTurn.set([a / turn, b / turn], i * 2);
        const ink = parseColor(style.borderTopColor);
        ringInk.set([ink[0], ink[1], ink[2], ink[3] * Number(style.opacity)], i * 4);
        signature.push(...ring.subarray(i * 4, i * 4 + 4), a, b, ringInk[i * 4 + 3]);
      }

      painter.palette = palette;
      if (signature.length === last.length && signature.every((v, i) => v === last[i] || (Number.isNaN(v) && Number.isNaN(last[i])))) return false;
      last = signature;

      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.viewport(0, 0, width, height);
      const dark = background.dataset.theme === "dark";
      gl.uniform2f(loc.uScale, width / box.width, height / box.height);
      gl.uniform1f(loc.uHeight, height);
      gl.uniform2f(loc.uOffset, box.x - field.x, box.y - field.y);
      gl.uniform2f(loc.uField, field.width, field.height);
      gl.uniform1i(loc.uCount, count);
      gl.uniformMatrix2fv(loc.uInv, false, inv);
      gl.uniform2fv(loc.uCenter, center);
      gl.uniform2fv(loc.uHalf, half);
      gl.uniform4fv(loc.uLight, light);
      gl.uniform3fv(loc.uBase, dark ? [9 / 255, 16 / 255, 20 / 255] : [238 / 255, 243 / 255, 237 / 255]);
      gl.uniform1f(loc.uDark, dark ? 1 : 0);
      gl.uniform3fv(loc.uWash, dark ? [3 / 255, 8 / 255, 12 / 255] : [250 / 255, 252 / 255, 248 / 255]);
      gl.uniform3fv(loc.uWashA, dark ? [0.42, 0.2, 0.12] : [0.52, 0.2, 0.1]);
      gl.uniform4fv(loc.uRing, ring);
      gl.uniform2fv(loc.uRingTurn, ringTurn);
      gl.uniform4fv(loc.uRingInk, ringInk);
      gl.uniform1f(loc.uRingWidth, ringWidth);
      gl.uniform1f(loc.uFade, fade);
      gl.uniform2f(loc.uSize, width, height);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      canvas.dataset.drawing = "";
      return true;
    },
  };
  return painter;
}

/**
 * The ambient wallpaper and rings as one canvas; place it after the wallpaper
 * and the rings. Without WebGL2 or an active ambient wallpaper it draws
 * nothing and the CSS wallpaper shows (the CSS keys off `data-drawing`).
 */
export default function AmbientCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let painter: Painter | null = null;
    try { painter = createPainter(canvas); } catch { painter = null; }
    if (!painter) {
      delete document.documentElement.dataset.bootWallpaper;
      return;
    }
    // One loop at the wallpaper's own pace (the governor seeks its CSS
    // animations at most 30 times a second): read, draw only if something
    // changed, and then tell the glass its picture is stale. That signal is
    // the library's own for a scrolled box holding the glass (glass-layer
    // onScroll); the glass is not `live`, which re-pictures every frame even
    // when nothing moved. rAF stops by itself in a hidden tab.
    // A new palette (another song's colours) changes what the glass reads only
    // when it measures (its tint, tone and rim), which it otherwise does on
    // resize or hover: tell every glass to measure, at most every 250 ms while
    // the colours cross-fade and once more after they settle.
    const remeasure = () => {
      for (const host of document.querySelectorAll("[data-glass-host]")) host.dispatchEvent(new Event("glass-measure"));
    };
    let palette = "";
    let measuredAt = 0;
    let settle = 0;
    // Saving work without changing the picture: in the desktop app, while a
    // web tab covers the Terminal (the page is not hidden then, so
    // rAF would go on; the governor has stopped the wallpaper's clock), the
    // loop stops until the Terminal is shown again.
    let frame = 0;
    let at = 0;
    // The picture the page painted before its scripts ran (combined-home.module.css)
    // gives way once this canvas has drawn: at its first frame, or after two seconds
    // on screen without one (no WebGL frame to give way to; the CSS wallpaper shows).
    const root = document.documentElement;
    const booting = "bootWallpaper" in root.dataset;
    const dropBoot = () => { window.clearTimeout(bootTimer); delete root.dataset.bootWallpaper; };
    let bootTimer = 0;
    // Keep a small copy of the wallpaper for that first-frame picture.
    let savedAt = -Infinity;
    let small: HTMLCanvasElement | null = null;
    const save = () => {
      const theme = root.dataset.theme;
      if (!theme || !canvas.hasAttribute("data-drawing")) return;
      try {
        small ??= Object.assign(document.createElement("canvas"), { width: BOOT_SIZE[0], height: BOOT_SIZE[1] });
        const context = small.getContext("2d", { willReadFrequently: true });
        if (!context) return;
        context.drawImage(canvas, 0, 0, BOOT_SIZE[0], BOOT_SIZE[1]);
        const random = Boolean(document.querySelector('[data-ambient-layer="random"][data-active="true"]'));
        localStorage.setItem(bootWallpaperKey(theme), encodeBootWallpaper(context.getImageData(0, 0, BOOT_SIZE[0], BOOT_SIZE[1]).data, random, Date.now()));
      } catch {
        // Storage full or unavailable: the first frame is then the bare background.
      }
    };
    const drew = (now: number) => {
      if (booting) dropBoot();
      if (now - savedAt > BOOT_SAVE_MS) { savedAt = now; save(); }
      canvas.parentElement?.dispatchEvent(new Event("scroll"));
    };
    const loop = (now: number) => {
      frame = requestAnimationFrame(loop);
      if (now - at < FRAME_MS) return;
      at = now;
      if (!painter.draw()) return;
      drew(now);
      if (painter.palette === palette) return;
      palette = painter.palette;
      if (now - measuredAt > 250) { measuredAt = now; remeasure(); }
      window.clearTimeout(settle);
      settle = window.setTimeout(remeasure, 300);
    };
    let running = false;
    const presented = () => {
      if (isAmbientTabPresented() === running) return;
      running = !running;
      cancelAnimationFrame(frame);

      window.clearTimeout(bootTimer);
      if (!running) save();
      if (running && booting && "bootWallpaper" in root.dataset) bootTimer = window.setTimeout(dropBoot, 2000);
      if (running) frame = requestAnimationFrame(loop);
    };
    // Covered, it draws one frame whenever the lights are seeked (a palette
    // change, the tab coming forward), so the frame it is shown with is now's.
    let seeked = 0;
    const lightsSeeked = () => {
      if (running || seeked) return;
      seeked = requestAnimationFrame(() => { seeked = 0; if (!running) painter.draw(); });
    };
    document.addEventListener(AMBIENT_LIGHTING_CHANGE, lightsSeeked);
    let unsubscribe = () => {};
    let stopped = false;
    const start = () => {
      if (stopped) return;
      // One frame now, shown or not: a Terminal prepared in the background then
      // has its wallpaper (and its glass a picture of it) before it is shown.
      if (painter.draw()) drew(performance.now());
      unsubscribe = subscribeDesktopTabs(presented);
      presented();
    };
    // The picture layout.tsx painted (already in now's colour), to fade from.
    const boot = booting ? /^url\("(data:image\/png;base64,[^"]+)"\)$/.exec(root.style.getPropertyValue("--bb-boot-wallpaper"))?.[1] : undefined;
    if (boot) {
      const image = new Image();
      image.onload = () => { if (!stopped) painter.fadeFrom(image); start(); };
      image.onerror = start;
      image.src = boot;
    } else start();
    const leave = () => save();
    window.addEventListener("pagehide", leave);
    const lost = () => { delete canvas.dataset.drawing; };
    canvas.addEventListener("webglcontextlost", lost);
    return () => {
      stopped = true;
      unsubscribe();
      window.removeEventListener("pagehide", leave);
      if (booting) dropBoot();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(seeked);
      document.removeEventListener(AMBIENT_LIGHTING_CHANGE, lightsSeeked);
      window.clearTimeout(settle);
      canvas.removeEventListener("webglcontextlost", lost);
      delete canvas.dataset.drawing;
      painter.dispose();
    };
  }, []);
  return <canvas ref={ref} aria-hidden="true" data-ambient-canvas="" style={{
    position: "fixed", inset: 0, width: "100%", height: "100%", pointerEvents: "none", zIndex: -1,
  }} />;
}

/**
 * The Terminal without the ambient wallpaper (another wallpaper, or none):
 * drop the picture painted before the first frame, and the saved one, so the
 * next load does not paint a wallpaper that is no longer chosen.
 */
export function BootWallpaperRelease({ theme }: { theme: string }) {
  useEffect(() => {
    delete document.documentElement.dataset.bootWallpaper;
    try { localStorage.removeItem(bootWallpaperKey(theme)); } catch {}
  }, [theme]);
  return null;
}

