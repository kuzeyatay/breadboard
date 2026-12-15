import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";

const settle = () => new Promise(resolve => setImmediate(resolve));
function load(file, dependencies, environment) {
  const source = fs.readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  const { code } = transformSync(source, { loader: "tsx", format: "cjs", jsx: "automatic" });
  const module = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(environment), code)(
    name => { assert.ok(name in dependencies, name); return dependencies[name]; },
    module, module.exports, ...Object.values(environment),
  );
  return module.exports;
}

// The native voice page can be invisible even though Chromium reports a
// visible document. The login page lives in a separate renderer.
function fixture({ companion = true, open = false, initial = 401, pending = false, alwaysOn = false } = {}) {
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { hidden: false });
  const listeners = new Set(), channels = new Set(), effects = [], timers = new Map(), requests = [], releases = [], wakes = [];
  let serial = 0, status = initial, ring = false, spoken = 0;
  const timer = (fn, delay) => { timers.set(++serial, { fn, delay }); return serial; };
  const clear = id => timers.delete(id);
  Object.assign(window, { setInterval: timer, clearInterval: clear });
  class Channel {
    constructor(name) { this.name = name; channels.add(this); }
    postMessage(data) {
      for (const other of channels) if (other !== this && other.name === this.name) other.onmessage?.({ data });
    }
    close() { channels.delete(this); }
  }
  const voice = companion ? {
    state: async () => open, onNotification: () => () => {},
    onOpen(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  } : null;
  const env = {
    window, document, BroadcastChannel: Channel, setTimeout: timer, clearTimeout: clear,
    setInterval: timer, clearInterval: clear,
    navigator: { locks: { request: async (_key, _options, run) => run() } },
    fetch: async (url, init) => {
      const request = { url, signal: init.signal, action: init.body && JSON.parse(init.body).action };
      requests.push(request);
      const code = status;
      if (pending) await new Promise(resolve => releases.push(resolve));
      return {
        status: code, ok: code === 200,
        json: async () => request.action === "answer" ? { text: "Synthetic call" }
          : request.action ? { enabled: true, call: ring ? { id: 1, state: "ringing", expiresAt: Date.now() + 25000 } : null }
          : { preferences: { alwaysOnVoiceAssistant: alwaysOn }, userId: "7" },
      };
    },
  };
  // Keep the receiver's refs and state for the render after a ring.
  const refs = [];
  let cursor = 0, call = null, mounted = false;
  const hooks = {
    useRef: current => refs[cursor++] ??= { current },
    useEffect: effect => { if (!mounted) effects.push(effect); },
    useState: () => [call, next => { call = next; }],
  };
  const jsx = (type, props) => ({ type, props });
  const idle = () => () => {};
  const auth = load("lib/auth-events.ts", {}, env);
  const deps = {
    react: hooks, "react/jsx-runtime": { jsx, jsxs: jsx }, "next/navigation": { usePathname: () => companion ? "/voice" : "/dashboard" },
    "@/lib/auth-events": auth, "@/lib/speech/voice-window": { voiceCompanionBridge: () => voice },
    "@/lib/speech/voice-cues": {},
    "@/lib/speech/wake-listener": { listenForHeyBread: signal => {
      wakes.push(signal);
      return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    } },
    "@/lib/speech/notification-speech": { speakNotification: async () => { spoken++; } },
    "@/lib/speech/notification-events": {}, "@/lib/chat-notification-inbox": {},
    "@/lib/speech/assistant-preferences": { DEFAULT_VOICE_ASSISTANT: {}, VOICE_ASSISTANT_CHANNEL: "voice",
      parseVoiceAssistantPreferences: value => value },
    "@/lib/speech/clap/audio-focus": { AUDIO_FOCUS_EVENT: "audio", audioFocusChannel: idle, foregroundAudioActive: () => false },
    "@/lib/notification-view-presence": { subscribeNotificationViews: idle },
    "@/lib/speech/subscription-live": { clearSubscriptionPreload: async () => {} },
    "@/lib/speech/settings-client": { loadSpeechSettings: async () => ({}), onSpeechSettingsChanged: idle },
    "@/lib/speech/prepare-client": {}, "@/lib/speech/dictation-priority": { watchDictationPriority: idle, dictationHasPriority: () => false },
  };
  const client = load("app/components/initiative-call-receiver.tsx", deps, env);
  client.default();
  load("app/components/voice-assistant-runtime.tsx", deps, env).default({});
  mounted = true;
  const cleanup = effects.map(fn => fn());
  const loginEnv = { ...env, window: new EventTarget() };
  const login = load("lib/auth-client.ts", {
    "./auth-events": load("lib/auth-events.ts", {}, loginEnv),
    "next-auth/react": { signOut: async () => {} },
    "./desktop-browser-tabs": { desktopTabsBridge: () => ({ tabs: async () => true }) },
    "./auth-navigation": {},
    "@/app/components/navigation-progress": { startNavigationProgress() {} },
  }, loginEnv);
  return {
    requests, timers, window, channels, listeners, wakes,
    calls: () => requests.filter(item => item.action === "poll").length,
    preferences: () => requests.filter(item => item.url === "/api/profile/voice-assistant").length,
    status: value => { status = value; },
    ring: () => { ring = true; },
    view: () => { cursor = 0; return client.default(); },
    spoken: () => spoken,
    setOpen: value => { for (const listener of listeners) listener(value); },
    notifyLogin: () => login.completeSignIn("/dashboard"),
    signOut: () => login.signOutOfWorkspace(),
    notifyLocally: () => auth.notifyAuthChanged(),
    release: () => { pending = false; releases.splice(0).forEach(fn => fn()); },
    tick: delay => { for (const timer of [...timers.values()]) if (timer.delay === delay) timer.fn(); },
    dispose: () => cleanup.forEach(fn => fn?.()),
  };
}

test("a closed voice companion idles through login then immediately resumes authenticated preferences", async () => {
  const f = fixture();
  await settle();
  assert.equal(f.calls(), 0);
  assert.equal(f.preferences(), 1);
  assert.equal(f.timers.size, 0);
  f.status(200);
  await f.notifyLogin();
  await settle();
  assert.equal(f.preferences(), 2);
  assert.equal(f.calls(), 0);
  assert.deepEqual([...f.timers.values()].map(item => item.delay).sort((a,b) => a-b), [500, 3000]);
  f.tick(3000);
  await settle();
  assert.equal(f.preferences(), 3);
  f.setOpen(true);
  await settle();
  assert.equal(f.calls(), 1);
  f.tick(4000);
  await settle();
  assert.equal(f.calls(), 2);
  f.setOpen(false);
  f.tick(4000);
  await settle();
  assert.equal(f.calls(), 2);
  f.dispose();
  assert.equal(f.timers.size + f.channels.size + f.listeners.size, 0);
});

test("401 pauses both loops while visible, auth cues restart them and transient failures still retry", async () => {
  for (const event of ["broadcast", "storage", "local"]) {
    const f = fixture({ companion: false });
    await settle();
    assert.equal(f.calls(), 1);
    assert.equal(f.preferences(), 1);
    assert.equal(f.timers.size, 0);
    f.status(503);
    if (event === "broadcast") await f.notifyLogin();
    else if (event === "storage") f.window.dispatchEvent(Object.assign(new Event("storage"), { key: "nextauth.message" }));
    else f.notifyLocally();
    await settle();
    assert.equal(f.calls(), 2);
    assert.equal(f.preferences(), 2);
    f.status(200);
    f.tick(12000);
    f.tick(3000);
    await settle();
    assert.equal(f.calls(), 3);
    assert.equal(f.preferences(), 3);
    f.dispose();
    assert.equal(f.timers.size + f.channels.size, 0);
  }
});

test("the configured wake listener starts on login even while closed and stops on sign-out", async () => {
  const f = fixture({ alwaysOn: true });
  await settle();
  assert.equal(f.wakes.length, 0);
  f.status(200);
  await f.notifyLogin();
  await settle();
  f.tick(500);
  f.tick(3000);
  await settle();
  assert.equal(f.wakes.length, 1);
  assert.equal(f.wakes[0].aborted, false);
  assert.equal(f.calls(), 0);
  f.status(401);
  await f.signOut();
  await settle();
  assert.equal(f.wakes[0].aborted, true);
  assert.equal(f.timers.size, 0);
  f.dispose();
});

test("a signed-in receiver can answer and acknowledge a simulated call after login", async () => {
  const f = fixture({ open: true });
  await settle();
  f.status(200);
  f.ring();
  await f.notifyLogin();
  await settle();
  const answer = f.view().props.children[2].props.children[0];
  assert.equal(answer.props.children, "Answer");
  answer.props.onClick();
  await settle();
  assert.equal(f.spoken(), 1);
  assert.deepEqual(f.requests.map(item => item.action).filter(Boolean), ["poll", "poll", "answer", "spoken"]);
  assert.equal(f.view(), null);
  f.dispose();
});

test("sign-in while the old response is in flight never reinstates a signed-out timer or drops recovery", async () => {
  const f = fixture({ open: true, pending: true });
  await settle();
  f.status(200);
  await f.notifyLogin();
  f.release();
  await settle();
  f.tick(0);
  await settle();
  assert.equal(f.calls(), 2);
  assert.equal(f.preferences(), 2);
  assert.deepEqual([...f.timers.values()].map(item => item.delay).sort((a,b) => a-b), [500, 3000, 4000]);
  f.dispose();
});

test("a poll from the previous session cannot surface a stale call after sign-out", async () => {
  const f = fixture({ open: true, initial: 200, pending: true });
  await settle();
  f.ring();
  f.status(401);
  await f.signOut();
  f.release();
  await settle();
  assert.equal(f.view(), null);
  f.tick(0);
  await settle();
  assert.equal(f.calls(), 2);
  assert.equal(f.preferences(), 2);
  assert.equal(f.timers.size, 0);
  assert.equal(f.view(), null);
  f.dispose();
});
