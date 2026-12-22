// Test-only Electron main process. No desktop profile, network access or OS input.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, contentTracing, screen, powerMonitor } from "electron";
import { measureGlassStages } from "./stages.mjs";
import { alignGlassScene, glassPairPlan, glassTrialSettings, readGlassTrace, compareTrials } from "./timing.mjs";
const scratch = process.argv[2];
const config = JSON.parse(fs.readFileSync(path.join(scratch, "config.json"), "utf8"));
const profile = config.lowEndTrial ? "profile-" + config.index + "-" + config.arm : "profile";
app.setPath("userData", path.join(scratch, profile));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.on("window-all-closed", () => {});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = setTimeout(() => app.exit(2), 120000 + config.pairs * 4 * (config.durationMs + 30000 + 2000 * config.cycles));

function install({ theme, pauseHidden, noDepth, depthTrial, controlPainter }) {
  document.documentElement.dataset.theme = theme;
  localStorage.clear();
  // Keep the control independent of the product default after rollout.
  localStorage.setItem("breadboard:pause-hidden-glass", pauseHidden ? "1" : "0");
  localStorage.setItem("breadboard:glass-no-depth", noDepth ? "1" : "0");
  if (depthTrial) {
    // The lens scratch canvas is off-DOM. Capture both actual contexts at
    // startup, then restore getContext. Weak references let the memory sample
    // check the final buffer sizes without retaining a discarded context.
    const contexts = new Set();
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (...args) {
      const context = original.apply(this, args);
      if (args[0] === "webgl2" && context) contexts.add(context);
      return context;
    };
    window.readGlassDepth = wallpaper => {
      HTMLCanvasElement.prototype.getContext = original;
      delete window.readGlassDepth;
      const tracked = [...contexts].map(gl => ({
        role: gl.canvas === wallpaper ? "wallpaper" : "lens", ref: new WeakRef(gl),
      }));
      contexts.clear();
      window.readVisibleGlassDepth = () => tracked.map(({ role, ref }) => {
        const gl = ref.deref();
        return { role, depth: gl?.getContextAttributes()?.depth,
          width: gl?.drawingBufferWidth, height: gl?.drawingBufferHeight };
      });
      return window.readVisibleGlassDepth();
    };
  }
  const tabs = { enabled: true, activeId: 1, selfId: 1, visibleIds: [1], tabs: [{ id: 1, url: location.href, title: "Terminal" }] };
  window.breadboardDesktop = {
    getTabsState: async () => tabs,
    tabs: async () => true,
    onTabsState: receive => {
      window.cover = value => receive(value ? { ...tabs, activeId: 2, visibleIds: [2] } : tabs);
      return () => { delete window.cover; };
    },
  };
  const script = document.createElement("script");
  script.src = controlPainter ? "control.js" : "fixture.js";
  document.body.append(script);
}

async function prepare() {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wallpaper = document.querySelector("[data-ambient-canvas]");
  const glass = document.querySelector("#probe > canvas");
  const cards = document.querySelectorAll("[data-garden-grid] canvas");
  if (document.hidden || cards.length !== 20 || !wallpaper?.hasAttribute("data-drawing") ||
      !glass?.parentNode.hasAttribute("data-glass-ready")) return false;
  const gl = wallpaper.getContext("webgl2");
  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : "unavailable";
  const ctx = glass.getContext("2d");
  const upload = WebGL2RenderingContext.prototype.texSubImage2D;
  const copy = ctx.drawImage.bind(ctx);
  const counters = { uploads: 0, draws: 0, scans: 0, wallpaperFrames: 0, sampledRevisions: 0 };
  // Count completed submissions to the display canvas independently of
  // the lens upload path. The smaller lighting pass targets a framebuffer.
  let onscreen = true, lastSampled = -1;
  const bind = gl.bindFramebuffer.bind(gl), draw = gl.drawArrays.bind(gl);
  gl.bindFramebuffer = (target, buffer) => {
    bind(target, buffer);
    if (target === gl.FRAMEBUFFER || target === gl.DRAW_FRAMEBUFFER) onscreen = buffer === null;
  };
  gl.drawArrays = (mode, first, count) => {
    draw(mode, first, count);
    if (onscreen) counters.wallpaperFrames++;
  };
  const getAnimations = document.getAnimations.bind(document);
  let tracing = false;
  // Count whole-scene work independently of the lens under the pointer.
  // No per-card trace marks, pixel reads or additional frame callbacks.
  let cardCopies = 0;
  const drawImage = CanvasRenderingContext2D.prototype.drawImage;
  function countCopy() {
    cardCopies++;
    return drawImage.apply(this, arguments);
  }
  for (const card of cards) card.getContext("2d").drawImage = countCopy;
  document.getAnimations = (...args) => { counters.scans++; return getAnimations(...args); };
  ctx.drawImage = (...args) => {
    copy(...args);
    counters.draws++;
    if (tracing) performance.mark("breadboard:lens");
  };
  WebGL2RenderingContext.prototype.texSubImage2D = function (...args) {
    const result = upload.call(this, ...args);
    if (args.at(-1) === wallpaper) {
      counters.uploads++;
      if (lastSampled !== counters.wallpaperFrames) {
        lastSampled = counters.wallpaperFrames;
        counters.sampledRevisions++;
      }
      if (tracing) performance.mark("breadboard:wallpaper");
    }
    return result;
  };
  window.testMotion = (ms, trace) => new Promise(resolve => {
    let count = 0, start, sceneStartMs, initialCopies, initial;
    const rect = glass.getBoundingClientRect();
    const step = now => {
      if (!count) {
        start = now;
        sceneStartMs = Date.now();
        initialCopies = cardCopies;
        initial = { ...counters };
        tracing = trace;
        if (trace) performance.mark("breadboard:start");
      }
      const elapsed = now - start;
      if (elapsed >= ms) {
        if (trace) performance.mark("breadboard:end");
        tracing = false;
        resolve({ frames: count, ms: elapsed, fps: 1000 * count / elapsed,
          wallpaperFrames: counters.wallpaperFrames - initial.wallpaperFrames,
          sampledRevisions: counters.sampledRevisions - initial.sampledRevisions,
          sceneStartMs, cardCopies: cardCopies - initialCopies });
        return;
      }
      count++;
      if (trace) performance.mark("breadboard:input");
      glass.dispatchEvent(new PointerEvent("pointermove", {
        pointerType: "mouse", bubbles: true,
        clientX: rect.left + rect.width * (0.5 + 0.4 * Math.cos(elapsed / 140)),
        clientY: rect.top + rect.height * (0.5 + 0.4 * Math.sin(elapsed / 140)),
      }));
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  window.glassCounts = () => ({ ...counters, hidden: document.hidden });
  window.testHidden = async () => {
    // Emulate the race between a hidden Electron guest and an active desktop
    // snapshot while Chromium still gives it frames. Drive synthetic events at
    // a known cadence so a disappearing compositor cannot mask work in JS.
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await wait(150);
    const before = { ...counters };
    for (let i = 0; i < 12; i++) {
      document.dispatchEvent(new Event("breadboard:ambient-lighting-change"));
      document.documentElement.style.setProperty("--glass-probe", String(i));
      await wait(100);
    }
    const hidden = Object.fromEntries(Object.keys(before).map(k => [k, counters[k] - before[k]]));
    const prior = { ...counters };
    document.documentElement.dispatchEvent(new Event("breadboard:prepare-terminal", { bubbles: true }));
    delete document.hidden;
    delete document.visibilityState;
    document.dispatchEvent(new Event("visibilitychange"));
    await wait(400);
    if (gl.isContextLost() || counters.uploads === prior.uploads || counters.draws === prior.draws) throw Error("Glass failed to wake");
    return hidden;
  };
  return { renderer, dpr: devicePixelRatio, width: innerWidth, height: innerHeight,
    contexts: window.readGlassDepth?.(wallpaper) };
}

// Run after timing. Observe resource lifetime without wrapping WebGL calls
// during the pointer sweep, or sampling pixels while measuring presentation.
function watchResources() {
  const balance = {};
  const prototype = WebGL2RenderingContext.prototype;
  for (const kind of ["Texture", "Framebuffer", "Buffer", "Sync"]) {
    balance[kind] = 0;
    for (const verb of ["create", "delete"]) {
      const name = kind === "Sync" && verb === "create" ? "fenceSync" : verb + kind;
      const original = prototype[name];
      prototype[name] = function (...args) {
        const result = original.apply(this, args);
        if (verb === "create" && result) balance[kind]++;
        if (verb === "delete" && args[0]) balance[kind]--;
        return result;
      };
    }
  }
  window.glassResources = () => ({
    balance: { ...balance }, canvases: document.querySelectorAll("canvas").length,
    ready: document.querySelector("#probe").hasAttribute("data-glass-ready"),
    lost: document.querySelector("[data-ambient-canvas]").getContext("webgl2").isContextLost(),
  });
}

async function exerciseRestore(win, page, count) {
  const memory = [], drawObservedMs = [];
  const pid = page.getOSProcessId();
  await page.executeJavaScript(`(${watchResources})()`);
  const sample = async cycle => {
    const resources = await page.executeJavaScript("window.glassResources()");
    if (resources.lost || !resources.ready || page.getOSProcessId() !== pid) throw Error("Renderer or glass lost on cycle " + cycle);
    const processes = app.getAppMetrics();
    memory.push({ cycle, ...resources, renderer: processes.find(p => p.pid === pid).memory,
      gpu: processes.find(p => p.type === "GPU")?.memory });
  };
  const poll = async predicate => {
    const until = performance.now() + 5000;
    while (performance.now() < until) {
      const counts = await page.executeJavaScript("window.glassCounts()");
      if (predicate(counts)) return counts;
      await wait(15);
    }
    throw Error("Guest did not change visibility or draw on cycle " + (drawObservedMs.length + 1));
  };
  await sample(0);
  for (let i = 1; i <= count; i++) {
    if (win.isFocused()) throw Error("Test window unexpectedly acquired focus");
    win.minimize();
    const parked = await poll(s => s.hidden && win.isMinimized());
    await wait(70);
    const before = await page.executeJavaScript("window.glassCounts()");
    if (!before.hidden || before.draws !== parked.draws || before.uploads !== parked.uploads) throw Error("Unexpected minimized rendering");
    const start = performance.now();
    win.restore();
    await poll(s => !s.hidden && s.draws > before.draws && s.uploads > before.uploads);
    drawObservedMs.push(Math.round(performance.now() - start));
    if (i % 10 === 0 || i === count) {
      await wait(200);
      await sample(i);
    }
  }
  return { memory, drawObservedMs };
}

// Device policies can change compositor tile formats independently of
// WebGL dimensions. A canvas can preserve 8-bit colors while ordinary CSS
// tiles are dithered. Check both after the timing and memory samples.
async function checkColorRamp(page) {
  const rect = await page.executeJavaScript(`(async () => {
    const root = document.createElement("div");
    root.id = "qa-color-ramp";
    root.style.cssText = "position:fixed;left:8px;top:8px;width:256px;height:256px;z-index:2147483647;pointer-events:none";
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    canvas.style.cssText = "display:block;width:256px;height:256px";
    root.appendChild(canvas);
    const ctx = canvas.getContext("2d", { alpha: false });
    for (let i = 0; i < 256; i++) {
      const x = i % 16 * 16, y = Math.floor(i / 16) * 16;
      ctx.fillStyle = "rgb(" + [i, 255 - i, (i * 73) % 256].join(",") + ")";
      ctx.fillRect(x, y, 16, 16);
      const tile = document.createElement("div");
      tile.style.cssText = "position:absolute;width:16px;height:8px;left:" + x + "px;top:" + (y + 8) + "px;background:" + ctx.fillStyle;
      root.appendChild(tile);
    }
    document.body.appendChild(root);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return { x: 8, y: 8, width: 256, height: 256 };
  })()`);
  try {
    const image = await page.capturePage(rect);
    const scaleFactor = Math.max(...image.getScaleFactors());
    const size = image.getSize(scaleFactor);
    const pixels = image.toBitmap({ scaleFactor });
    // The requested square is in DIP. Index the raw bitmap in pixels.
    const width = Math.sqrt(pixels.length / 4), height = width;
    if (size.width !== size.height || width < 256 || !Number.isInteger(width)) throw Error("Incomplete color ramp");
    const channels = [new Set(), new Set(), new Set()];
    let maxError = 0, cssMaxError = 0;
    for (let i = 0; i < 256; i++) {
      const x = Math.floor((i % 16 + 0.5) * width / 16);
      const y = Math.floor((Math.floor(i / 16) + 0.25) * height / 16);
      const cssY = Math.floor((Math.floor(i / 16) + 0.75) * height / 16);
      [i, 255 - i, (i * 73) % 256].forEach((value, c) => {
        const actual = pixels[(y * width + x) * 4 + 2 - c];
        channels[c].add(actual);
        maxError = Math.max(maxError, Math.abs(value - actual));
        // Check adjacent pixels as well as the center of the dither pattern.
        for (let dx = -1; dx <= 1; dx++) {
          const css = pixels[(cssY * width + x + dx) * 4 + 2 - c];
          cssMaxError = Math.max(cssMaxError, Math.abs(value - css));
        }
      });
    }
    return { maxError, cssMaxError, distinct: channels.map(s => s.size) };
  } finally {
    await page.executeJavaScript("document.getElementById('qa-color-ramp')?.remove()");
  }
}

async function trial(theme, candidate, sceneEpochMs, hz, warmup = false) {
  const win = new BrowserWindow({
    width: 1000, height: 760, useContentSize: true, show: false, opacity: 0,
    focusable: false, skipTaskbar: true, webPreferences: { sandbox: true, contextIsolation: true },
  });
  win.setIgnoreMouseEvents(true);
  const errors = [];
  let shell, surfaces;
  try {
    let page = win.webContents;
    if (config.unified) {
      const { default: { WindowShell } } = await import("../../../desktop/dist/main/window-shell.js");
      const { default: { UnifiedSurfaces } } = await import(pathToFileURL(path.join(scratch, "surfaces.cjs")).href);
      shell = new WindowShell(() => null, () => false, () => {}, true);
      surfaces = new UnifiedSurfaces({
        window: win, shellView: shell.view, shellContents: shell.contents, poolSize: { app: 1, web: 0 },
        preferencesFor: () => ({ sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: true }),
      });
      surfaces.addChildView(shell.view);
      win.showInactive();
      if (!await surfaces.whenReady(["app"], 10000)) throw Error("Unified shell guest unavailable");
      const guest = surfaces.claim("app");
      surfaces.addChildView(guest, 0);
      page = guest.webContents;
    }
    page.on("console-message", event => { if (event.level === "error") errors.push(event.message.slice(0, 140)); });
    page.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_, done) => done({ cancel: true }));
    await page.loadFile(path.join(scratch, "fixture.html"));
    if (!config.unified) win.showInactive();
    const settings = { theme, ...glassTrialSettings(config, candidate) };
    await page.executeJavaScript(`(${alignGlassScene})(${sceneEpochMs}); (${install})(${JSON.stringify(settings)})`);
    let adapter;
    for (let i = 0; i < 100 && !adapter; i++) {
      await wait(100);
      adapter = await page.executeJavaScript(`(${prepare})()`);
    }
    if (!adapter) throw Error("WebGL2 glass unavailable " + errors.join(" "));
    if (screen.getDisplayMatching(win.getBounds()).displayFrequency !== hz) throw Error("Display refresh changed");
    function cpu() {
      const metrics = app.getAppMetrics();
      return Object.fromEntries(["renderer", "gpu"].map(role => {
        const row = metrics.find(p => role === "renderer" ? p.pid === page.getOSProcessId() : p.type === "GPU");
        return [role, { pid: row?.pid, seconds: row?.cpu.cumulativeCPUUsage }];
      }));
    }
    const beforeCpu = cpu();
    const noTrace = await page.executeJavaScript(`window.testMotion(${config.painterTrial ? config.durationMs : 1200},false)`);
    const afterCpu = cpu();
    for (const role of ["renderer", "gpu"]) {
      const start = beforeCpu[role], end = afterCpu[role];
      if (!start.pid || start.pid !== end.pid || !(end.seconds >= start.seconds)) {
        if (config.painterTrial) throw Error("Missing CPU accounting for " + role);
        continue;
      }
      noTrace[role + "CpuMs"] = (end.seconds - start.seconds) * 1000;
    }
    await contentTracing.startRecording({ included_categories: ["benchmark", "blink.user_timing"] });
    const withTrace = await page.executeJavaScript(`window.testMotion(${config.durationMs},true)`);
    await wait(120);
    const tracePath = await contentTracing.stopRecording(path.join(scratch, "trial.json"));
    const { traceEvents } = JSON.parse(fs.readFileSync(tracePath, "utf8"));
    const motion = readGlassTrace(traceEvents, hz);
    await wait(800);
    // Outside the timed sweep, while both contexts are still presented.
    let visibleMemory;
    if (config.depthTrial || config.lowEndTrial) {
      const contexts = await page.executeJavaScript("window.readVisibleGlassDepth()");
      const metrics = app.getAppMetrics();
      visibleMemory = {
        contexts,
        gpu: metrics.find(p => p.type === "GPU")?.memory,
        renderer: metrics.find(p => p.pid === page.getOSProcessId())?.memory,
      };
    }
    // Electron owns the guest's hidden property. Exercise a real minimization
    // there, and reserve the synthetic race for a standalone renderer.
    let hidden, stressAndRevealCpuMs;
    if (!config.unified) {
      const rendererCpu = () => app.getAppMetrics().find(p => p.pid === page.getOSProcessId()).cpu.cumulativeCPUUsage;
      const startCpu = rendererCpu();
      hidden = await page.executeJavaScript("window.testHidden()");
      stressAndRevealCpuMs = Math.round(1000 * (rendererCpu() - startCpu));
    }
    if (config.unified) win.minimize();
    else win.hide();
    await wait(180);
    const before = await page.executeJavaScript("window.glassCounts()");
    await wait(2200);
    const after = await page.executeJavaScript("window.glassCounts()");
    const windowHidden = { hidden: before.hidden && after.hidden, scans: after.scans - before.scans,
      wallpaperFrames: after.wallpaperFrames - before.wallpaperFrames, sampledRevisions: after.sampledRevisions - before.sampledRevisions,
      draws: after.draws - before.draws, uploads: after.uploads - before.uploads };
    if (!windowHidden.hidden || (config.unified && !win.isMinimized())) throw Error("Document remained visible in background");
    if (config.unified) win.restore();
    else win.showInactive();
    await wait(500);
    const resumed = await page.executeJavaScript("window.glassCounts()");
    if (resumed.hidden || resumed.draws <= after.draws || resumed.uploads <= after.uploads) throw Error("No live glass after showing window");
    const cycles = !warmup && config.cycles ? await exerciseRestore(win, page, config.cycles) : undefined;
    const ramp = config.lowEndTrial ? await checkColorRamp(page) : undefined;
    const stages = !warmup && config.stages
      ? await page.executeJavaScript(`(${measureGlassStages})(${Math.min(4000, config.durationMs)})`) : undefined;
    if (errors.length) throw Error(errors.join(" "));
    const features = config.lowEndTrial && app.getGPUFeatureStatus();
    return { sceneEpochMs, adapter, noTrace, withTrace, motion, visibleMemory, hidden, stressAndRevealCpuMs, windowHidden, cycles, stages,
      ...(features ? { ramp, lowEnd: app.commandLine.hasSwitch("enable-low-end-device-mode"),
        rendererLimit: app.commandLine.getSwitchValue("renderer-process-limit"),
        perSite: app.commandLine.hasSwitch("process-per-site"),
        jsFlags: app.commandLine.getSwitchValue("js-flags"),
        compositing: features.gpu_compositing, webgl: features.webgl } : {}) };
  } finally {
    surfaces?.dispose();
    shell?.close();
    win.destroy();
  }
}

app.whenReady().then(async () => {
  const hz = screen.getPrimaryDisplay().displayFrequency;
  const data = {
    config, hz, electron: process.versions.electron, onBattery: powerMonitor.isOnBatteryPower(),
    comparison: {}, samples: {},
  };
  // Cold shader compilation and the first tracing session can take several
  // seconds on Windows. Prime them once with a separate control before
  // assigning any pairs. Keep its full trace metrics for inspection.
  if (config.warmup) {
    data.warmup = await trial(config.themes[0], false, glassPairPlan(0, 0).sceneEpochMs, hz, true);
    console.log("warmup", config.themes[0], data.warmup.motion.fps);
  }
  for (const [themeIndex, theme] of config.themes.entries()) {
    if (config.lowEndTrial) {
      const { sceneEpochMs } = glassPairPlan(config.index, themeIndex);
      const result = await trial(theme, config.arm === "candidate", sceneEpochMs, hz);
      if (result.lowEnd !== (config.arm === "candidate")) throw Error("Incorrect device policy");
      if (powerMonitor.isOnBatteryPower() !== data.onBattery) throw Error("Power source changed");
      data.samples[theme] = result;
      console.log(theme, config.index, config.arm, result.motion.fps, result.windowHidden);
      continue;
    }
    const pairs = [];
    for (let i = 0; i < config.pairs; i++) {
      const pair = {};
      const { order, sceneEpochMs } = glassPairPlan(i, themeIndex);
      for (const name of order) {
        pair[name] = await trial(theme, name === "candidate", sceneEpochMs, hz);
        if (powerMonitor.isOnBatteryPower() !== data.onBattery) throw Error("Power source changed");
        console.log(theme, i, name, pair[name].motion.fps, pair[name].hidden ?? "guest", pair[name].windowHidden);
      }
      pairs.push(pair);
    }
    data.samples[theme] = pairs;
    data.comparison[theme] = compareTrials(pairs, hz, config);
  }
  fs.writeFileSync(path.join(scratch, "report.json"), JSON.stringify(data));
  clearTimeout(timeout);
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
