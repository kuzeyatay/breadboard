"use client";

// The Terminal's ambient wallpaper and its two rings, painted on one canvas.
//
// The glass engine samples this same frame for every lens. The CSS lights
// remain the source of animation timing, including pause and reduced motion.
import { useEffect, useRef } from "react";
import { getDesktopTabsSnapshot, isAmbientTabPresented, isTerminalBrowsing, subscribeDesktopTabs } from "@/lib/desktop-browser-tabs";
import { BOOT_SIZE, bootWallpaperKey, encodeBootWallpaper } from "@/lib/terminal-boot-wallpaper";
import { AMBIENT_LIGHTING_CHANGE, FOREGROUND_AMBIENT_FPS, pauseHiddenGlassEnabled, TERMINAL_REVEAL } from "@/lib/ambient-frame-governor";
import { getGlassEngine, glassDepthEnabled, type WallpaperFrame } from "@/vendor/liquid-glass/engine";

const BACKGROUND = ":scope > [data-spotify-ambient] > [data-spotify-background]";
const RINGS = ":scope > [data-terminal-rings]";
const MAX_LIGHTS = 8;
const FRAME_MS = 1000 / FOREGROUND_AMBIENT_FPS - 2;
/**
 * The first frame fades in from the picture the page painted before its
 * scripts ran (lib/terminal-boot-wallpaper.ts) over this long. That picture is
 * close to now's wallpaper, not equal to it; slower, the rest of the way reads
 * as the wallpaper's own drift, not as a change of colour.
 */
const FADE_MS = 1500;
/** Limit thumbnail storage events in other tabs. */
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
uniform vec2 uViewport;
uniform sampler2D uFieldMap;
uniform bool uLightsOnly;
uniform vec2 uOffset;
uniform vec2 uField;
uniform int uCount;
uniform mat2 uInv[${MAX_LIGHTS}];
uniform vec2 uCenter[${MAX_LIGHTS}];
uniform vec2 uHalf[${MAX_LIGHTS}];
uniform vec4 uLight[${MAX_LIGHTS}];
uniform vec3 uBase;
uniform float uOpacity;
uniform vec3 uPaper, uRaised, uAccent2, uAccent3;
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
  c = mix(c, uWash, a);
  if (uOpacity >= 1.0) return c;
  // The three radial gradients of .browser-start-page under a Spotify-only
  // wallpaper. Keep them in the same texture through the last frame of a fade.
  vec2 dir = vec2(.573576, .819152);
  vec3 paper = mix(uPaper, vec3(223.,233.,223.) / 255., .08 * dot(p, dir) / dot(uField, dir));
  float tr = length(p - uField * vec2(.88, .12)) / length(uField * .88);
  float bl = length(p - uField * vec2(.12, .88)) / length(uField * .88);
  float mid = length(p - uField * vec2(.5, .34)) / length(uField * vec2(.5, .66));
  paper = mix(paper, uAccent2, .13 * max(0.0, 1.0 - tr / .27));
  paper = mix(paper, uAccent3, .17 * max(0.0, 1.0 - bl / .30));
  paper = mix(paper, uRaised, .92 * clamp((.45 - mid) / .32, 0.0, 1.0));
  return mix(paper, c, uOpacity);
}

// The rings: ellipse outlines uRingWidth px wide, anti-aliased as a Gaussian
// of the same ink (sigma 0: just the line's own width).
vec3 rings(vec3 c, vec2 p, float sigma) {
  for (int i = 0; i < 2; i++) {
    if (uRingInk[i].a <= 0.0) continue;
    vec2 v = p - uRing[i].xy;
    vec2 q = vec2(uRingTurn[i].x * v.x + uRingTurn[i].y * v.y, -uRingTurn[i].y * v.x + uRingTurn[i].x * v.y);
    vec2 ab = uRing[i].zw;
    float l = length(q / ab);
    if (abs(l - 1.0) * min(ab.x, ab.y) > 3.0) continue;
    float dist = (l - 1.0) * l / max(length(q / (ab * ab)), 1e-6);
    float s = sqrt(sigma * sigma + uRingWidth * uRingWidth / 12.0);
    float ink = min(1.0, uRingWidth / (2.5066 * s)) * exp(-0.5 * dist * dist / (s * s));
    c = mix(c, uRingInk[i].rgb, uRingInk[i].a * ink);
  }
  return c;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  vec2 p = vec2(uv.x, 1.0 - uv.y) * uViewport + uOffset;
  if (uLightsOnly) {
    outColor = vec4(field(p), 1.0);
    return;
  }
  vec3 c = rings(texture(uFieldMap, uv).rgb, p, .32 * uViewport.x / uSize.x);
  if (uFade > 0.0) c = mix(c, texture(uPrev, uv).rgb, uFade);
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

type Painter = {
  draw: (reveal?: boolean) => boolean;
  dispose: () => void;
  canSave: boolean;
  thumbnail: (ready: (rgba: Uint8ClampedArray) => void) => void;
  cancelThumbnail: () => void;
  fadeFrom: (image: HTMLImageElement) => void;
};

function createPainter(canvas: HTMLCanvasElement, motion: MediaQueryList, invalidate: () => void): Painter | null {
  // A boot thumbnail or a newly mounted lens can sample the last presented frame.
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: glassDepthEnabled(), preserveDrawingBuffer: true, powerPreference: "low-power" });
  if (!gl) return null;
  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    // A successful link validates both shaders without two GPU round trips.
    return shader;
  };
  const program = gl.createProgram()!;
  for (const shader of [compile(gl.VERTEX_SHADER, VERTEX), compile(gl.FRAGMENT_SHADER, FRAGMENT)]) {
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "link");
  gl.useProgram(program);
  const u = (name: string) => gl.getUniformLocation(program, name);
  const loc = Object.fromEntries(["uViewport", "uLightsOnly", "uFieldMap", "uOffset", "uField", "uCount", "uInv", "uCenter", "uHalf", "uLight",
    "uBase", "uOpacity", "uPaper", "uRaised", "uAccent2", "uAccent3", "uDark", "uWash", "uWashA", "uRing", "uRingTurn", "uRingInk", "uRingWidth", "uPrev", "uFade", "uSize"].map(n => [n, u(n)]));
  // The picture a fade starts from (texture unit 0).
  const previous = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, previous);
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  gl.uniform1i(loc.uPrev, 0);
  // The broad lights vary over hundreds of pixels. Render the gradients into
  // a small reusable texture and keep only the fine rings at display density.
  const lights = gl.createTexture();
  const fieldBuffer = gl.createFramebuffer();
  if (!lights || !fieldBuffer) return null;
  gl.uniform1i(loc.uFieldMap, 1);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, lights);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fieldBuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, lights, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  let fieldWidth = 0, fieldHeight = 0;
  let cancelRead = () => {};
  // How much of the old picture still shows (1 → 0), and when it last went down.
  let fade = 0;
  let fadeAt = 0;
  let bootAt = 0;
  let hadSource = false;
  const inv = new Float32Array(MAX_LIGHTS * 4);
  const center = new Float32Array(MAX_LIGHTS * 2);
  const half = new Float32Array(MAX_LIGHTS * 2);
  const light = new Float32Array(MAX_LIGHTS * 4);
  const ring = new Float32Array(8);
  const ringTurn = new Float32Array(4);
  const ringInk = new Float32Array(8);
  // The last frame's numbers, compared one by one (no string built per frame).
  let last: number[] = [];
  // Where things are (the canvas, the wallpaper, its lights' boxes, the rings' host): read once
  // and kept until something resizes or scrolls. Read every frame, they forced a layout of the
  // whole page before the glass drew, twice a frame while a panel opened and the DOM changed.
  type Geometry = { field: DOMRect; box: DOMRect; hostBox?: DOMRect; spans: Map<HTMLElement, number[]> };
  let geometry: Geometry | null = null;
  const moved = () => { geometry = null; invalidate(); };
  const scrolled = (event: Event) => {
    // The rings and the fixed wallpaper share the same page. A separate
    // list (suggestions, clock, tab strip) cannot move either of them.
    if (!(event.target instanceof Element) || event.target.contains(canvas)) moved();
  };
  const resized = new ResizeObserver(moved);
  const watched = new WeakSet<Element>();
  const watch = (element: Element | null | undefined) => {
    if (element && !watched.has(element)) { watched.add(element); resized.observe(element); }
  };
  resized.observe(canvas);
  window.addEventListener("resize", moved);
  window.addEventListener("scroll", scrolled, { capture: true, passive: true });
  const painter: Painter = {
    canSave: false,
    cancelThumbnail: () => cancelRead(),
    // Not loseContext(): a remount (StrictMode, Fast Refresh) gets this same
    // context back from getContext and could not compile into a lost one.
    dispose: () => {
      if (canvas.hasAttribute("data-drawing")) getGlassEngine()?.wallpaper(null);
      cancelRead();
      gl.deleteTexture(lights);
      gl.deleteFramebuffer(fieldBuffer);
      gl.deleteProgram(program);
      gl.deleteTexture(previous);
      resized.disconnect();
      window.removeEventListener("resize", moved);
      window.removeEventListener("scroll", scrolled, { capture: true });
    },
    fadeFrom(image) {
      gl.activeTexture(gl.TEXTURE0);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.activeTexture(gl.TEXTURE1);
      fade = 1;
      bootAt = fadeAt = performance.now();
    },
    thumbnail(ready) {
      // Queue a tiny read, then return to the compositor. Reading the full
      // wallpaper into a CPU canvas here could block for several frames.
      cancelRead();
      const pack = gl.createBuffer();
      if (!pack) return;
      const [w, h] = BOOT_SIZE;
      const pixels = new Uint8ClampedArray(w * h * 4);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, pixels.length, gl.STREAM_READ);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fieldBuffer);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.uniform1i(loc.uLightsOnly, 1);
      gl.uniform2f(loc.uSize, w, h);
      gl.viewport(0, 0, w, h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, lights);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      let frame = 0;
      cancelRead = () => {
        cancelAnimationFrame(frame);
        gl.deleteSync(fence);
        gl.deleteBuffer(pack);
        cancelRead = () => {};
      };
      const finish = () => {
        const status = fence && gl.clientWaitSync(fence, 0, 0);
        if (status === gl.TIMEOUT_EXPIRED) { frame = requestAnimationFrame(finish); return; }
        if (!status || status === gl.WAIT_FAILED) { cancelRead(); return; }
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        cancelRead();
        // WebGL rows start at the bottom, the persisted image at the top.
        const result = new Uint8ClampedArray(pixels.length);
        for (let y = 0; y < h; y++) result.set(pixels.subarray(y * w * 4, (y + 1) * w * 4), (h - 1 - y) * w * 4);
        ready(result);
      };
      frame = requestAnimationFrame(finish);
    },
    draw(reveal = false) {
      if (reveal) {
        // A selected page already has a live predecessor on screen. Never
        // blend in an old thumbnail from a different song or window size.
        fade = 0;
        // Retain measured lenses on an ordinary switch. ResizeObserver may
        // still be pending if the window changed size while we were hidden.
        if (geometry && (geometry.box.width !== canvas.clientWidth || geometry.box.height !== canvas.clientHeight)) geometry = null;
      }
      const scope = canvas.closest<HTMLElement>("[data-combined-home]") ?? document.body;
      const background = scope.querySelector<HTMLElement>(BACKGROUND);
      if (!background || gl.isContextLost()) {
        if (canvas.hasAttribute("data-drawing")) getGlassEngine()?.wallpaper(null);
        delete canvas.dataset.drawing;
        painter.canSave = false;
        last = [];
        return false;
      }
      const ringHost = scope.querySelector<HTMLElement>(RINGS);
      watch(background);
      watch(ringHost);
      geometry ??= { field: background.getBoundingClientRect(), box: canvas.getBoundingClientRect(), hostBox: ringHost?.getBoundingClientRect(), spans: new Map() };
      const { field, box, hostBox, spans } = geometry;
      if (!box.width || !box.height || !field.width || !field.height) return false;
      // Preserve thin line detail at Windows 125% and 150% scaling. Bound the
      // full-window pass and the shared mip chain on high-resolution monitors.
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(3_200_000 / (box.width * box.height)));
      const width = Math.max(1, Math.round(box.width * dpr));
      const height = Math.max(1, Math.round(box.height * dpr));

      // The light field, read from the wallpaper's own (governor-sampled) styles.
      let count = 0;
      const signature: number[] = [width, height, box.x - field.x, box.y - field.y];
      const opacity = Number(getComputedStyle(background).opacity);
      const dark = background.dataset.theme === "dark";
      if (background.dataset.active === "true") hadSource = true;
      else if (hadSource && opacity === 0) {
        // A confirmed stop with no random fallback. Do not resurrect the
        // album on reload or clear it during an initial unknown sample.
        hadSource = false;
        try { localStorage.removeItem(bootWallpaperKey(background.dataset.theme ?? "")); } catch {}
      }
      let fading = opacity > 0 && opacity < 1;
      signature.push(opacity, +dark, field.width, field.height);
      // By frames drawn, at most one frame's worth each: a page busy just after it is
      // shown (it often is) must not use the fade up unseen and then cut.
      if (fade > 0) {
        const now = performance.now();
        // A prewarmed document can spend minutes parked on its first frame.
        // While starting, let the first source arrive before fading to paper.
        if (motion.matches || now - fadeAt > 2000) fade = 0;
        else if (opacity > 0 || now - bootAt > FADE_MS) {
          fade = Math.max(0, fade - Math.min(now - fadeAt, 1000 / FOREGROUND_AMBIENT_FPS) / FADE_MS);
        }
        fadeAt = now;
      }
      signature.push(fade);
      fading ||= fade > 0;
      for (const layer of background.querySelectorAll<HTMLElement>(":scope > [data-ambient-layer]")) {
        const layerOpacity = Number(getComputedStyle(layer).opacity);
        if (layerOpacity < 0.002 || opacity === 0) continue;
        fading ||= layerOpacity < 1;
        for (const span of layer.children as HTMLCollectionOf<HTMLElement>) {
          if (count === MAX_LIGHTS) break;
          const style = getComputedStyle(span);
          const [a, b, c, d, e, f] = parseMatrix(style.transform);
          const det = a * d - b * c || 1;
          inv.set([d / det, -b / det, -c / det, a / det], count * 4);
          let at = spans.get(span);
          if (!at) { at = [span.offsetLeft, span.offsetTop, span.offsetWidth, span.offsetHeight]; spans.set(span, at); watch(span); }
          center.set([at[0] + at[2] / 2 + e, at[1] + at[3] / 2 + f], count * 2);
          half.set([at[2] / 2, at[3] / 2], count * 2);
          const previous = parseColor(span.style.getPropertyValue("--ambient-previous-color"));
          const current = parseColor(span.style.getPropertyValue("--ambient-current-color"));
          const blend = Number(getComputedStyle(span, "::after").opacity);
          const amount = Number(/saturate\(([\d.]+)/.exec(style.filter)?.[1] ?? 1);
          const rgb = saturate([0, 1, 2].map(i => previous[i] + (current[i] - previous[i]) * blend), amount);
          light.set([...rgb, Number(style.opacity) * layerOpacity], count * 4);
          signature.push(a, b, c, d, e, f, ...at, ...rgb, light[count * 4 + 3]);
          if (layer.dataset.ambientLayer === "spotify" && blend > 0 && blend < 1) fading = true;
          count++;
        }
      }

      // The rings, read from their own (governor-sampled) styles. border-box:
      // the line's middle lies half a border inside the box; the transform is
      // a turn about the centre.
      ringInk.fill(0);
      let ringWidth = 1;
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
        signature.push(...ring.subarray(i * 4, i * 4 + 4), a, b, ringWidth, ...ink, ringInk[i * 4 + 3]);
      }

      painter.canSave = !fading && opacity === 1 && count > 0;
      if (signature.length === last.length && signature.every((v, i) => v === last[i] || (Number.isNaN(v) && Number.isNaN(last[i])))) return false;
      last = signature;

      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      gl.uniform1f(loc.uOpacity, opacity);
      if (opacity < 1) {
        const styles = getComputedStyle(background);
        const paper = (name: string) => parseColor(styles.getPropertyValue(name)).slice(0, 3);
        gl.uniform3fv(loc.uPaper, paper("--paper-bg"));
        gl.uniform3fv(loc.uRaised, paper("--paper-raised"));
        gl.uniform3fv(loc.uAccent2, paper("--botanical-2"));
        gl.uniform3fv(loc.uAccent3, paper("--botanical-3"));
      }
      gl.uniform2f(loc.uViewport, box.width, box.height);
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
      gl.uniform1f(loc.uFade, fade * fade * (3 - 2 * fade));
      const fw = Math.max(BOOT_SIZE[0], Math.ceil(width / 6));
      const fh = Math.max(BOOT_SIZE[1], Math.ceil(height / 6));
      if (fw !== fieldWidth || fh !== fieldHeight) {
        fieldWidth = fw;
        fieldHeight = fh;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, fw, fh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fieldBuffer);
      gl.viewport(0, 0, fw, fh);
      gl.uniform1i(loc.uLightsOnly, 1);
      gl.uniform2f(loc.uSize, fw, fh);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, lights);
      gl.viewport(0, 0, width, height);
      gl.uniform1i(loc.uLightsOnly, 0);
      gl.uniform2f(loc.uSize, width, height);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (!canvas.hasAttribute("data-drawing")) canvas.dataset.drawing = "";
      const crossesRing: WallpaperFrame["crossesRing"] = (x, y, hx, hy) => {
        // In screen coordinates each rotated ellipse is a quadratic form.
        // Projecting the lens into the ring's bounding box would also redraw
        // cards clear of the line, especially near the diagonal.
        for (let i = 0; i < 2; i++) {
          const j = i * 4;
          if (!ringInk[j + 3]) continue;
          const dx = x - field.x - ring[j], dy = y - field.y - ring[j + 1];
          const cos = ringTurn[2 * i], sin = ringTurn[2 * i + 1];
          const a = 1 / (ring[j + 2] ** 2), b = 1 / (ring[j + 3] ** 2);
          const xx = cos * cos * a + sin * sin * b, yy = sin * sin * a + cos * cos * b;
          const xy = cos * sin * (a - b);
          const radius2 = (u: number, v: number) => xx * u * u + 2 * xy * u * v + yy * v * v;
          // Leave room for the bend and for the line to leave the lens.
          const left = dx - hx - 16, right = dx + hx + 16, top = dy - hy - 16, bottom = dy + hy + 16;
          // All four corners inside means the whole lens is inside.
          if (radius2(left, top) < 1 && radius2(left, bottom) < 1 &&
              radius2(right, top) < 1 && radius2(right, bottom) < 1) continue;
          // The minimum is at the centre or on one of the two edges facing
          // it. Minimize along those edges, clamping each point to the lens.
          const u = Math.max(left, Math.min(0, right)), v = Math.max(top, Math.min(0, bottom));
          if (radius2(u, Math.max(top, Math.min(-xy * u / yy, bottom))) <= 1 ||
              radius2(Math.max(left, Math.min(-xy * v / xx, right)), v) <= 1) return true;
        }
        return false;
      };
      getGlassEngine()?.wallpaper({ canvas, box, fading, crossesRing, reveal });
      return true;
    },
  };
  return painter;
}

/**
 * The ambient wallpaper and rings as one canvas; place it after the wallpaper
 * and the rings. Without WebGL2 the CSS wallpaper shows. A Spotify-only
 * wallpaper blends into the page colours when playback stops.
 */
export default function AmbientCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const pauseHidden = pauseHiddenGlassEnabled(document);
    let frame = 0;
    let running = false;
    let stopped = false;
    const invalidate = () => {
      if (running && !frame && !stopped) frame = requestAnimationFrame(loop);
    };
    let painter: Painter | null = null;
    try { painter = createPainter(canvas, motion, invalidate); } catch { painter = null; }
    if (!painter) {
      delete document.documentElement.dataset.bootWallpaper;
      return;
    }
    let at = -Infinity;
    let idle = 0;
    const root = document.documentElement;
    const booting = "bootWallpaper" in root.dataset;
    let bootTimer = 0;
    const dropBoot = () => { window.clearTimeout(bootTimer); delete root.dataset.bootWallpaper; };
    // Read back only a small thumbnail, after the boot fade has finished.
    // Avoid synchronous readback or storage work on tab switches.
    let savedAt = motion.matches ? -Infinity : performance.now() - BOOT_SAVE_MS + 2500;
    const save = () => {
      idle = 0;
      const theme = root.dataset.theme;
      if (!theme || !running || !painter.canSave || !canvas.hasAttribute("data-drawing")) return;
      savedAt = performance.now();
      const random = Boolean(canvas.parentElement?.querySelector(BACKGROUND + ' > [data-ambient-layer="random"][data-active="true"]'));
      const sampledAt = Date.now();
      painter.thumbnail(pixels => {
        if (!running || !painter.canSave || theme !== root.dataset.theme) return;
        try { localStorage.setItem(bootWallpaperKey(theme), encodeBootWallpaper(pixels, random, sampledAt)); }
        catch { /* Storage may be full or unavailable. */ }
      });
    };
    const draw = (now: number) => {
      if (painter.draw() && booting && "bootWallpaper" in root.dataset) dropBoot();
      if (running && !idle && painter.canSave && now - savedAt > BOOT_SAVE_MS) {
        if (typeof requestIdleCallback === "function") idle = requestIdleCallback(save);
        else save();
      }
    };
    const loop = (now: number) => {
      // Static wallpaper only wakes for a new palette, geometry or visibility.
      frame = running && !motion.matches ? requestAnimationFrame(loop) : 0;
      if (frame && now - at < FRAME_MS) return;
      at = now;
      draw(now);
    };
    const presented = () => {
      if (stopped) return;
      // A webview may still be reported visible by Chromium while covered.
      // Resume at selection, before the shell confirms the presented frame.
      const state = getDesktopTabsSnapshot();
      const arriving = state?.selfId != null && state.selfId === state.activeId && !state.preparingNewTab && !isTerminalBrowsing(state);
      const visible = !document.hidden && (arriving || isAmbientTabPresented());
      if (running !== visible) {
        running = visible;
        cancelAnimationFrame(frame);
        window.clearTimeout(bootTimer);
        if (running && booting && "bootWallpaper" in root.dataset) bootTimer = window.setTimeout(dropBoot, 2000);
        at = -Infinity;
        frame = running ? requestAnimationFrame(loop) : 0;
      }
      if (!pauseHidden) return;
      if (document.hidden) {
        // A palette update may already have queued a one-shot frame, even
        // when this tab was not running. Drop pending thumbnail readbacks too.
        if (frame) { cancelAnimationFrame(frame); frame = 0; }
        if (idle) { cancelIdleCallback(idle); idle = 0; }
        painter.cancelThumbnail();
      }
      // On resume queue the wallpaper first, before dirty lenses repaint.
      if (canvas.hasAttribute("data-drawing")) getGlassEngine()?.setWallpaperHidden(canvas, document.hidden);
    };
    // A prepared tab gets one fresh frame on palette changes, no polling.
    const lightsSeeked = () => {
      if ((running && !motion.matches) || frame || stopped || (pauseHidden && document.hidden)) return;
      if (!isTerminalBrowsing()) frame = requestAnimationFrame(loop);
    };
    let unsubscribe = () => {};
    let started = false;
    const start = () => {
      if (stopped || started) return;
      started = true;
      draw(performance.now());
      document.addEventListener(AMBIENT_LIGHTING_CHANGE, lightsSeeked);
      motion.addEventListener("change", invalidate);
      document.addEventListener("visibilitychange", presented);
      unsubscribe = subscribeDesktopTabs(presented);
      presented();
    };
    const prepare = () => {
      if (stopped) return;
      // This also wins a race with image.decode on a newly claimed spare.
      // No ongoing loop is needed while the guest is parked.
      if (!running && frame) { cancelAnimationFrame(frame); frame = 0; }
      if (painter.draw(true) || canvas.hasAttribute("data-drawing")) dropBoot();
      start();
    };
    window.addEventListener(TERMINAL_REVEAL, prepare);
    // Fade from the picture already shown by the first-paint script.
    const boot = booting ? /^url\("(data:image\/png;base64,[^"]+)"\)$/.exec(root.style.getPropertyValue("--bb-boot-wallpaper"))?.[1] : undefined;
    if (boot && !motion.matches && !getDesktopTabsSnapshot()?.preparingNewTab) {
      const image = new Image();
      image.onload = () => { if (!stopped && !started) painter.fadeFrom(image); start(); };
      image.onerror = start;
      image.src = boot;
    } else start();
    const lost = () => {
      getGlassEngine()?.wallpaper(null);
      delete canvas.dataset.drawing;
      stopped = true;
      cancelAnimationFrame(frame);
    };
    canvas.addEventListener("webglcontextlost", lost);
    return () => {
      stopped = true;
      unsubscribe();
      window.removeEventListener(TERMINAL_REVEAL, prepare);
      document.removeEventListener("visibilitychange", presented);
      window.clearTimeout(bootTimer);
      cancelAnimationFrame(frame);
      if (idle) cancelIdleCallback(idle);
      document.removeEventListener(AMBIENT_LIGHTING_CHANGE, lightsSeeked);
      motion.removeEventListener("change", invalidate);
      canvas.removeEventListener("webglcontextlost", lost);
      painter.dispose();
      delete canvas.dataset.drawing;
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

