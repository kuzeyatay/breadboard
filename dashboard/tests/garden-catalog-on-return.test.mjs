import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";
import { onPresentationChange, pagePresented } from "../src/lib/presented-work.ts";
import { commandResponseUrl, invalidateCommandResponseCache, loadCachedCommandResponse } from "../src/lib/hermes/command-client-cache.ts";
import { invalidateSkillsCatalogCache, loadCachedSkillsCatalog, skillsCatalogUrl } from "../src/lib/hermes/skills-catalog-client-cache.ts";
import { invalidateAgencyAgentsClientCache, loadAgencyAgentsClientCatalog } from "../src/lib/hermes/agency-agents-client.ts";
import { invalidateBotsCache, loadCachedBots } from "../src/lib/bots/client-cache.ts";

// Run the actual timer and pointer/focus handler with a controlled clock.
// The visibility subscription and all four request caches are the production ones.
const read = file => fs.readFileSync(new URL("../src/app/" + file, import.meta.url), "utf8");
const hub = read("components/hermes/command-hub.tsx");
const { code } = transformSync([
  hub.slice(hub.indexOf("function preloadBots()"), hub.indexOf("// Loaded only when the operator")),
  hub.slice(hub.indexOf("const warmupGarden ="), hub.indexOf("// Opening the palette")),
  hub.match(/function warmPalette\(\) \{[\s\S]*?\n    \}/)[0],
].join("\n"), { loader: "ts" });
const flush = () => new Promise(resolve => setImmediate(resolve));

test("the opt-in flows only from an empty private owner's Garden with no run", () => {
  const flag = file => read(file).match(/deferHiddenCatalog=\{([^}]+)\}/)[1];
  const workspace = flag("gardens/[clusterSlug]/workspace-client.tsx");
  const composer = flag("components/assistant-composer.tsx");
  function eligible(overrides) {
    const context = {
      gardenCatalogOnReturn: true, isOwner: true, clusterVisibility: "private", viewerUserId: 7, gardenId: 1,
      initialChatId: null, linkedChatId: null, viewPublicChats: false, temporaryChat: false,
      chatContentLoading: false, railError: null, chatSessions: [], activeChatId: null,
      messages: [], draftMessages: null, composerSelection: null, chatAttachments: [],
      canStopGardenChat: false, queuedFollowUpsHeader: null, learnOperationActive: false,
      activeRun: false, isSending: false, externalRunActive: false, ...overrides,
    };
    return new Function(...Object.keys(context), "const deferHiddenCatalog = (" + workspace +
      "); return (" + composer + ");")(...Object.values(context));
  }
  assert.equal(eligible(), true);
  assert.equal(eligible({ gardenCatalogOnReturn: false }), undefined);
  for (const change of [{ isOwner: false }, { clusterVisibility: "public" }, { chatContentLoading: true },
    { initialChatId: "2" }, { temporaryChat: true }, { chatSessions: [{}] }, { activeRun: true },
    { isSending: true }, { externalRunActive: true }, { draftMessages: [] }, { chatAttachments: [{}] }]) {
    assert.equal(eligible(change), false, JSON.stringify(change));
  }
});

function fixture(t, options = {}) {
  const document = new EventTarget();
  document.hidden = true;
  const previous = globalThis.document;
  globalThis.document = document;
  const reads = [], timers = new Set(), effects = [], task = { current: { defer: false } };
  let migrations = 0, installs = 0, pointer;
  const pending = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async url => {
    reads.push(url.split("?")[0]);
    await pending.promise;
    return Response.json({ ok: true, groups: {}, agents: [{}], divisions: [{}], bots: [] });
  });
  const dispose = () => { for (const effect of effects.splice(0)) effect.cleanup?.(); };
  t.after(async () => {
    dispose();
    pending.resolve();
    await flush();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
    invalidateCommandResponseCache();
    invalidateSkillsCatalogCache();
    invalidateAgencyAgentsClientCache();
    invalidateBotsCache();
  });
  function render(props = {}) {
    let index = 0;
    const context = {
      window: {
        setTimeout(fn, delay) { assert.equal(delay, 1_000); timers.add(fn); return fn; },
        clearTimeout(fn) { timers.delete(fn); },
      },
      useRef: () => task,
      useEffect(fn, deps) {
        const i = index++, prev = effects[i];
        if (prev && deps.every((v, j) => Object.is(v, prev.deps[j]))) return;
        prev?.cleanup?.();
        effects[i] = { deps, cleanup: fn() };
      },
      onPresentationChange, pagePresented, commandResponseUrl, loadCachedCommandResponse,
      skillsCatalogUrl, loadCachedSkillsCatalog, loadCachedBots,
      agencyAgentsLoaded: false, agencyAgentsLoading: false, loadAgencyAgents: loadAgencyAgentsClientCatalog,
      migrateLegacyPrompts: async () => { migrations++; }, setData: () => { installs++; },
      paletteUrl: commandResponseUrl({ surface: "garden_chat" }), deferHiddenCatalog: true, warmupDelay: 1_000,
      gardenSlug: "first", surface: "garden_chat", requestedOutcome: "", sessionId: null,
      open: false, searchOpen: false, ...options, ...props,
    };
    pointer = new Function(...Object.keys(context), code + "\nreturn warmPalette;")(...Object.values(context));
  }
  render();
  return {
    render, dispose, reads, pointer: () => pointer(), finish: pending.resolve,
    migrations: () => migrations, installs: () => installs,
    listeners: () => getEventListeners(document, "visibilitychange").length,
    tick() { for (const timer of timers) { timers.delete(timer); timer(); } },
    show(hidden = false) { document.hidden = hidden; document.dispatchEvent(new Event("visibilitychange")); },
  };
}

test("a hidden empty Garden warms once on return without waiting another second", async t => {
  const app = fixture(t);
  app.tick();
  assert.equal(app.reads.length, 0);
  app.show();
  await flush();
  assert.equal(app.reads.length, 4);
  assert.equal(app.listeners(), 0);
  app.show(true);
  app.show();
  assert.equal(app.migrations(), 1);
});

test("a hidden empty Garden joins immediate pointer/focus reads on return", async t => {
  const app = fixture(t, { deferHiddenCatalog: false });
  app.render({ deferHiddenCatalog: true }); // workspace settled before the timer
  app.tick();
  assert.deepEqual(app.reads, []);
  assert.equal(app.migrations(), 0);
  assert.equal(app.listeners(), 1);
  app.pointer();
  assert.deepEqual(app.reads.sort(), ["/api/bots", "/api/hermes/agency-agents", "/api/hermes/commands", "/api/hermes/skills"]);
  app.show();
  app.show(true);
  app.show();
  await flush();
  assert.equal(app.listeners(), 0);
  assert.equal(app.migrations(), 1);
  assert.equal(app.reads.length, 4);
  app.finish();
  await flush();
  assert.equal(app.installs(), 1);
});

test("navigation drops a queued Garden warmup and ignores a late command response", async t => {
  const app = fixture(t);
  app.tick();
  app.render({ gardenSlug: "second" });
  app.show();
  assert.equal(app.listeners(), 0);
  assert.equal(app.migrations(), 0);
  app.tick();
  await flush();
  assert.equal(app.reads.length, 4);
  app.dispose();
  app.finish();
  await flush();
  assert.equal(app.installs(), 0);
});

test("a run or keyboard opening releases pending work even before the shell reports visibility", async t => {
  for (const change of [{ deferHiddenCatalog: false }, { open: true }, { searchOpen: true }, { requestedOutcome: "/" }]) {
    await t.test(JSON.stringify(change), async child => {
      const app = fixture(child);
      app.tick();
      app.render(change);
      assert.equal(app.listeners(), 0);
      assert.equal(app.migrations(), 1);
      await flush();
      assert.equal(app.reads.length, 4);
    });
  }
});

test("default, populated, active and non-Garden composers keep their regular warmup", async t => {
  for (const props of [{ deferHiddenCatalog: undefined }, { sessionId: 7 }, { deferHiddenCatalog: false }, { surface: "dashboard_terminal" }]) {
    await t.test(JSON.stringify(props), async child => {
      const app = fixture(child, props);
      assert.deepEqual(app.reads, []);
      app.tick();
      await flush();
      assert.equal(app.listeners(), 0);
      assert.equal(app.reads.length, 4);
    });
  }
});
