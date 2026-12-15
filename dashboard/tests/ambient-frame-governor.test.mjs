import test from "node:test";
import assert from "node:assert/strict";
import { AMBIENT_FRAMES_PER_SECOND, AMBIENT_LIGHTING_CHANGE, FOREGROUND_AMBIENT_FPS, TERMINAL_REVEAL, cssPlayStateFor, isAmbientLoop, pauseHiddenGlassEnabled, setAmbientEffectPlaying, setAmbientLightPhase, startAmbientFrameGovernor } from "../src/lib/ambient-frame-governor.ts";

test("hidden glass pauses by default, supports rollback and tolerates blocked storage", () => {
  for (const value of [null, "0", "false", "true", "1"]) {
    assert.equal(pauseHiddenGlassEnabled({ defaultView: { localStorage: { getItem: () => value } } }), value === null || value === "1");
  }
  assert.equal(pauseHiddenGlassEnabled({ defaultView: { get localStorage() { throw new Error("blocked"); } } }), false);
});

test("a hidden active tab stops all scans, seeks on prepare and resumes one clock", t => {
  let time = 5000, id = 0, scans = 0, reads = 0;
  t.mock.method(Date, "now", () => time);
  const timers = new Map(), frames = new Map();
  class CSSAnimation {
    playState = "running";
    currentTime = 0;
    animationName = "ring";
    effect = { target: { isConnected: true, matches: () => true },
      getTiming: () => ({ duration: 10_000, iterations: Infinity, direction: "alternate" }) };
    pause() { this.playState = "paused"; }
    play() { this.playState = "running"; }
  }
  const ring = new CSSAnimation();
  const view = {
    CSSAnimation, performance: { now: () => time },
    localStorage: { getItem(key) { reads++; assert.equal(key, "breadboard:pause-hidden-glass"); return null; } },
    getComputedStyle: () => ({ animationName: "ring", animationPlayState: "running", getPropertyValue: () => "30" }),
    setInterval(fn) { timers.set(++id, fn); return id; }, clearInterval: n => timers.delete(n),
    requestAnimationFrame(fn) { frames.set(++id, fn); return id; }, cancelAnimationFrame: n => frames.delete(n),
  };
  const doc = Object.assign(new EventTarget(), {
    defaultView: view, hidden: false, getAnimations() { scans++; return [ring]; },
  });
  const stop = startAmbientFrameGovernor(doc, { visible: () => true, subscribe: () => () => {} });
  for (let i = 0; i < 100; i++) {
    doc.dispatchEvent(new Event(AMBIENT_LIGHTING_CHANGE));
    assert.equal(frames.size, 2, "one clock and a queued scan");
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    const before = scans;
    time += 63_278;
    doc.dispatchEvent(new Event("animationstart"));
    doc.dispatchEvent(new Event(AMBIENT_LIGHTING_CHANGE));
    assert.equal(frames.size + timers.size, 0);
    assert.equal(scans, before);
    doc.dispatchEvent(new Event(TERMINAL_REVEAL));
    assert.equal(scans, before + 1);
    assert.equal(ring.currentTime, time % 20_000);
    assert.equal(frames.size + timers.size, 0);
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(frames.size, 1);
    assert.equal(timers.size, 1);
  }
  stop();
  assert.equal(ring.playState, "running");
  assert.equal(frames.size + timers.size, 0);
  assert.equal(reads, 1);
});

test("only slow infinite loops are governed; spinners keep the display rate", () => {
  assert.ok(isAmbientLoop({ iterations: Infinity, duration: 14000 }));
  assert.ok(!isAmbientLoop({ iterations: Infinity, duration: 800 }), "a spinner");
  assert.ok(!isAmbientLoop({ iterations: 1, duration: 2800 }), "a one-shot transition");
  assert.ok(isAmbientLoop({ iterations: 1, duration: 20000 }), "the 20 s palette fade is ambience");
  assert.ok(!isAmbientLoop({ iterations: Infinity, duration: "auto" }));
  assert.ok(AMBIENT_FRAMES_PER_SECOND <= 15);
});

test("the stylesheet's play state is read per animation name", () => {
  assert.equal(cssPlayStateFor("breathe", "drift, breathe", "running, paused"), "paused");
  assert.equal(cssPlayStateFor("drift", "drift, breathe", "running, paused"), "running");
  assert.equal(cssPlayStateFor("breathe", "drift, breathe", "paused"), "paused", "a single state applies to every animation");
  assert.equal(cssPlayStateFor("other", "drift", "paused"), "running");
});

test("governed animations advance together from one clock, respect a stylesheet pause, and are handed back", () => {
  class CSSAnimation {
    constructor(name, duration, state = "running") { this.animationName = name; this.playState = "running"; this.currentTime = 0; this.playbackRate = 1; this.cssState = state;
      this.effect = { target: { isConnected: true, owner: this, closest: () => null }, pseudoElement: null, getTiming: () => ({ iterations: Infinity, duration }) }; }
    pause() { this.playState = "paused"; }
    play() { this.playState = "running"; }
  }
  const drift = new CSSAnimation("drift", 14000);
  const spinner = new CSSAnimation("spin", 700);
  const held = new CSSAnimation("tide", 19000, "paused");
  const listeners = new Map();
  let now = 0; const timers = []; const frames = new Map(); let frameId = 0;
  const tick = () => { const due = [...frames.values()]; frames.clear(); for (const fn of due) fn(now); };
  const nextFrame = tick;
  const view = {
    CSSAnimation, performance: { now: () => now },
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearInterval: (id) => { timers[id - 1] = null; },
    getComputedStyle: (target) => ({ animationName: target.owner.animationName, animationPlayState: target.owner.cssState, getPropertyValue: () => "" }),
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: fn => { frames.set(++frameId, fn); return frameId; },
    cancelAnimationFrame: id => frames.delete(id),
  };
  const doc = { defaultView: view, hidden: false, getAnimations: () => [drift, spinner, held],
    addEventListener: (event, fn) => listeners.set(event, fn), removeEventListener: event => listeners.delete(event) };
  const stop = startAmbientFrameGovernor(doc);
  assert.equal(drift.playState, "paused", "adopted");
  assert.equal(spinner.playState, "running", "left alone");
  now = 250; tick();
  assert.equal(drift.currentTime, 250);
  assert.equal(held.currentTime, 0, "the stylesheet paused it");
  held.cssState = "running";
  listeners.get(AMBIENT_LIGHTING_CHANGE)();
  nextFrame();
  drift.currentTime = 5000; now = 350; tick();
  assert.equal(drift.currentTime, 5100, "a phase set by the component is kept");
  assert.equal(held.currentTime, 100, "resumed lighting advances without waiting for the one-second scan");
  // A hidden page gets no frames, so nothing is advanced (no tick here).
  now = 9000;
  assert.equal(drift.currentTime, 5100, "a hidden page draws nothing");
  stop();
  assert.equal(drift.playState, "running", "handed back to the browser");
  assert.ok(timers.every((timer) => timer === null));
  assert.equal(frames.size, 0);
});

test("a long one-shot is advanced at the ambient rate, then handed back finished", () => {
  class CSSAnimation {
    constructor() { this.animationName = "palette"; this.playState = "running"; this.currentTime = 19900; this.playbackRate = 1;
      this.effect = { target: { isConnected: true }, pseudoElement: "::after", getTiming: () => ({ iterations: 1, duration: 20000 }) }; }
    pause() { this.playState = "paused"; }
    play() { this.playState = "running"; }
    finish() { this.playState = "finished"; this.currentTime = 20000; }
  }
  const fade = new CSSAnimation();
  let now = 0; const frames = new Map(); let frameId = 0;
  const tick = () => { const due = [...frames.values()]; frames.clear(); for (const fn of due) fn(now); };
  const view = { CSSAnimation, performance: { now: () => now }, setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: fn => { frames.set(++frameId, fn); return frameId; }, cancelAnimationFrame: id => frames.delete(id),
    getComputedStyle: () => ({ animationName: "palette", animationPlayState: "running", getPropertyValue: () => "" }), matchMedia: () => ({ matches: false }) };
  const stop = startAmbientFrameGovernor({ defaultView: view, hidden: false, getAnimations: () => [fade] });
  assert.equal(fade.playState, "paused", "adopted");
  now = 70; tick();
  assert.equal(fade.currentTime, 19970);
  now = 140; tick();
  assert.equal(fade.playState, "finished", "ends in its own fill state");
  now = 210; tick();
  assert.equal(fade.currentTime, 20000, "no longer advanced");
  stop();
  assert.equal(fade.playState, "finished", "a finished fade is not restarted on release");
});

test("Terminal seeks paused rotations and alternating ink to the same phase before reveal without waking a loop", t => {
  let time = 19_333;
  t.mock.method(Date, "now", () => time);
  class CSSAnimation {
    playState = "running";
    currentTime = 0;
    animationName = "ring";
    constructor(duration, direction) {
      this.effect = { target: { isConnected: true, matches: selector => selector === "[data-terminal-rings]" },
        getTiming: () => ({ duration, direction, iterations: Infinity }) };
    }
    pause() { this.playState = "paused"; }
    play() { this.playState = "running"; }
  }
  const rotate = new CSSAnimation(25_380, "normal"), ink = new CSSAnimation(16_920, "alternate");
  const view = {
    CSSAnimation, performance: { now: () => time },
    getComputedStyle: () => ({ animationName: "ring", animationPlayState: "running", getPropertyValue: () => "30" }),
  };
  const doc = Object.assign(new EventTarget(), { defaultView: view, getAnimations: () => [rotate, ink] });
  const stop = startAmbientFrameGovernor(doc,
    { visible: () => false, subscribe: () => () => {} });
  assert.equal(ink.currentTime, time);
  time += 63_278;
  doc.dispatchEvent(new Event(TERMINAL_REVEAL));
  assert.equal(rotate.currentTime, time % 25_380);
  assert.equal(ink.currentTime, time % 33_840);
  assert.equal(ink.playState, "paused");
  stop();
});

test("one frame clock samples lights and lines at 30 FPS and other loops at 15 only while presented", t => {
  class CSSAnimation {
    playState = "running";
    currentTime = 0;
    playbackRate = 1;
    constructor(name, rate, duration = 4000, iterations = Infinity) {
      this.animationName = name;
      this.effect = { target: { isConnected: true, rate, name, closest: () => name === "album" },
        getTiming: () => ({ duration, iterations }) };
    }
    pause() { this.playState = "paused"; }
    play() { this.playState = "running"; }
  }
  const ring = new CSSAnimation("ring", 30), light = new CSSAnimation("light", 30);
  const album = new CSSAnimation("album", 30, 2800, 1), plant = new CSSAnimation("plant", 15);
  class CSSTransition {
    currentTime = 0;
    playbackRate = 1;
    playState = "running";
    transitionProperty = "opacity";
    constructor(isLighting) {
      this.effect = { target: { isConnected: true, rate: 30, matches: () => isLighting },
        getTiming: () => ({ duration: 2800, iterations: 1 }) };
    }
    pause() { this.playState = "paused"; }
    play() { this.playState = "running"; }
    finish() { this.playState = "finished"; this.currentTime = 2800; }
  }
  const crossfade = new CSSTransition(true), menu = new CSSTransition(false);
  const beam = {
    effect: { target: { isConnected: true }, getTiming: () => ({ duration: 27_000, iterations: Infinity }) },
    playState: "running", currentTime: 0, playbackRate: 1,
    play() { this.playState = "running"; }, pause() { this.playState = "paused"; },
  };
  const timers = new Map();
  const frames = new Map();
  let nextId = 0, now = 0, presented = false, notify;
  // Runs the callbacks pending for one display frame.
  const frame = () => { const due = [...frames.values()]; frames.clear(); for (const fn of due) fn(now); };
  const scan = frame;
  const view = {
    CSSAnimation, CSSTransition, performance: { now: () => now },
    setInterval(fn, ms) { timers.set(++nextId, {fn, ms}); return nextId; },
    clearInterval(id) { timers.delete(id); },
    requestAnimationFrame(fn) { frames.set(++nextId, fn); return nextId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    getComputedStyle: target => ({
      animationName: target.name, animationPlayState: "running", getPropertyValue: () => String(target.rate),
    }),
  };
  const doc = { defaultView: view, hidden: false, getAnimations: () => [ring, light, album, plant, crossfade, menu, beam] };
  const stop = startAmbientFrameGovernor(doc, {
    visible: () => presented, subscribe: fn => { notify = fn; return () => {}; },
  });
  setAmbientEffectPlaying(doc, beam, true);
  scan();
  assert.equal(beam.playState, "paused", "a prewarmed composer never starts its own compositor loop");
  assert.equal(timers.size + frames.size, 0, "a visible prewarmed document has no timers");
  now = 10_000;
  presented = true; notify();
  assert.equal(frames.size, 1, "one frame clock");
  frame();
  let plantUpdates = 0, lastPlant = 0;
  for (let i = 1; i <= FOREGROUND_AMBIENT_FPS; i++) {
    now = 10_000 + i * 1000 / FOREGROUND_AMBIENT_FPS;
    frame();
    assert.equal(ring.currentTime, now - 10_000);
    assert.equal(light.currentTime, ring.currentTime);
    assert.equal(album.currentTime, ring.currentTime);
    assert.equal(crossfade.currentTime, 2800, "source fade elapsed while the prewarmed document was covered");
    assert.equal(beam.currentTime, ring.currentTime);
    assert.equal(menu.playState, "running");
    if (plant.currentTime !== lastPlant) plantUpdates++;
    lastPlant = plant.currentTime;
  }
  assert.equal(plantUpdates, 15);
  setAmbientEffectPlaying(doc, beam, false);
  scan();
  const heldBeamTime = beam.currentTime;
  presented = false; notify();
  assert.equal(timers.size + frames.size, 0);
  now += 60_000;
  presented = true; notify();
  frame();
  now += 33;
  frame();
  assert.equal(light.currentTime, 1033, "time spent hidden is excluded");
  assert.equal(beam.currentTime, heldBeamTime, "typing holds the composer's phase");
  // An album or tab can join between ticks. The next frame must advance only
  // the time since the seek, even when the previous tick was delayed.
  t.mock.method(Date, "now", () => 50_010);
  setAmbientLightPhase(light, 50_000, 1_234);
  now += 200;
  frame();
  assert.equal(light.currentTime, 1244);
  stop();
  assert.equal(beam.playState, "paused", "cleanup respects its owner's pause");
  setAmbientEffectPlaying(doc, beam, true);
  assert.equal(beam.playState, "running", "native fallback when no governor is mounted");
  assert.equal(timers.size + frames.size, 0);
});
