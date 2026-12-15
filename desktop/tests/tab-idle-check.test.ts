import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { TabManager } from "../src/main/tab-manager";
import { lifecycleCounts } from "../src/main/tab-lifecycle";

function documentPage(probe: (code: string) => Promise<unknown>) {
  let destroyed = false;
  return {
    destroy() { destroyed = true; },
    isDestroyed: () => destroyed,
    isCurrentlyAudible() {
      if (destroyed) throw new Error("Object has been destroyed");
      return false;
    },
    isDevToolsOpened: () => false,
    isBeingCaptured: () => false,
    isLoadingMainFrame: () => false,
    getURL: () => "about:blank",
    mainFrame: { executeJavaScript: probe },
  };
}

test("the normal idle probe consults only the trusted dashboard and fails closed on uncertain work", async () => {
  const url = "http://127.0.0.1:3210/gardens/empty";
  const location = new URL(url);
  const document = { querySelector: () => null, querySelectorAll: () => [] };
  let state: boolean | undefined;
  let calls = 0;
  const lifecycle = { canDiscard: () => { calls++; return state; } };
  const window = { __breadboardTabLifecycle: lifecycle as object };
  const shell = documentPage(async code => runInNewContext(code, { window, document, location }));
  const manager = Object.create(TabManager.prototype);
  Object.assign(manager, { sessionDashboardUrl: url });
  const tab = { contents: shell, generation: 1, keepLoaded: false };
  for (const result of [false, undefined, true]) {
    state = result;
    assert.equal(await manager.canUnloadIdleTab(tab), result === true);
  }
  assert.equal(calls, 3);
  window.__breadboardTabLifecycle = { canDiscard: () => { throw Error("unavailable"); } };
  assert.equal(await manager.canUnloadIdleTab(tab), false);
  window.__breadboardTabLifecycle = { snapshot: () => null };
  assert.equal(await manager.canUnloadIdleTab(tab), true, "old dashboard has no discard hook");
  state = false;
  window.__breadboardTabLifecycle = lifecycle;
  location.hostname = "other.invalid";
  assert.equal(await manager.canUnloadIdleTab(tab), true, "navigation left the trusted origin");
  location.hostname = "127.0.0.1";
  assert.equal(await manager.canUnloadIdleTab({ ...tab, sharedChrome: true, browser: { contents: documentPage(
    async code => runInNewContext(code, { window, document, location })) } }), true);
  assert.equal(calls, 3, "a site guest may not invoke the dashboard hook even at a matching URL");
});

test("sleep rechecks edits, session identity and expiry in the final task", async () => {
  for (const change of ["input", "account", "session", "expired", "none"]) {
    const manager = Object.create(TabManager.prototype);
    const url = "http://127.0.0.1:3210/settings";
    let slept = 0;
    const contents = documentPage(async code => runInNewContext(code, {
      location: new URL(url), Date: { now: () => change === "expired" ? Infinity : Date.now() },
      document: {
        querySelector: () => null,
        querySelectorAll: (selector: string) => change === "input" && selector === "textarea, input"
          ? [{ type: "text", value: "draft", defaultValue: "" }] : [],
      },
      window: { __breadboardTabLifecycle: { setSleeping: () => { slept++; return true; } } },
    }));
    const tab = { id: 1, url, contents, keepLoaded: false, generation: 1,
      backgroundSince: Date.now() - 60_000, sleeping: false };
    const tabs = [tab, ...[2, 3, 4].map(id => ({ id, backgroundSince: Date.now() - 1000 }))];
    Object.assign(manager, {
      hosts: new Map([[1, { tabs }]]), lifecycle: lifecycleCounts(), authenticatedUser: "a", restoreGeneration: 1,
      safeBackground: () => true, ownedView: () => true,
      canUnloadIdleTab: async () => {
        if (change === "account") manager.authenticatedUser = "b";
        if (change === "session") manager.restoreGeneration++;
        return true;
      },
    });
    await manager.sleepIdleTabs();
    assert.equal(slept, change === "none" ? 1 : 0, change);
    assert.equal(tab.sleeping, change === "none", change);
  }
});

test("only the current restoring document can signal progress completion", t => {
  const previous = process.env.BREADBOARD_TAB_READY_RETRY;
  t.after(() => {
    if (previous === undefined) delete process.env.BREADBOARD_TAB_READY_RETRY;
    else process.env.BREADBOARD_TAB_READY_RETRY = previous;
  });
  let wakes = 0;
  const contents = { id: 21 };
  const other = { id: 22 };
  const tab = { id: 7, contents, generation: 3, restoreAttempt: { ticket: 42, pageReady: () => wakes++ } };
  const host = { tabs: [tab, { id: 8, contents: other }], groups: [], activeId: 7,
    retainedTabControls: new Set(), window: { isDestroyed: () => false } };
  const manager = Object.create(TabManager.prototype);
  manager.hostByContents = new Map([[21, host], [22, host]]);
  const signal = (sender: typeof contents, generation: number, ticket = 42) =>
    manager.handleCommand(sender, { type: "restore-ready", id: 7, documentGeneration: generation, ticket });
  process.env.BREADBOARD_TAB_READY_RETRY = "0";
  assert.equal(signal(contents, 3), false);
  assert.equal(wakes, 0);
  process.env.BREADBOARD_TAB_READY_RETRY = "1";
  assert.equal(signal(contents, 3, 41), false);
  assert.equal(signal(other, 3), false);
  assert.equal(signal(contents, 2), false);
  assert.equal(wakes, 0);
  assert.equal(signal(contents, 3), true);
  assert.equal(wakes, 1);
});

test("idle tab checks keep pages replaced or closed during the unsaved-input probe", async t => {
  for (const change of ["close", "replace", "navigate", "capture", "protect", "none"]) {
    await t.test(change, async () => {
      let finish!: (unsaved: boolean) => void;
      const shell = documentPage(() => new Promise(resolve => { finish = resolve; }));
      const site = documentPage(async () => false);
      const tab = { contents: shell, browser: { contents: site }, keepLoaded: false, generation: 1 };
      const tabs = Object.create(TabManager.prototype);
      const result = tabs.canUnloadIdleTab(tab);
      if (change === "close") site.destroy();
      if (change === "replace") tab.browser.contents = documentPage(async () => true);
      if (change === "navigate") tab.generation++;
      if (change === "capture") shell.isBeingCaptured = () => true;
      if (change === "protect") tab.keepLoaded = true;
      finish(false);
      assert.equal(await result, change === "none");
    });
  }
});

function pageOutputFixture() {
  const notices: string[] = [];
  const page = Object.assign(documentPage(async () => false), {
    print: (_options: unknown, _done: (ok: boolean, reason: string) => void) => {},
    savePage: async (_file: string, _mode: string) => {},
  });
  const tab = { contents: documentPage(async () => false), sharedChrome: true, keepLoaded: false, generation: 1,
    browser: { contents: page, view: {}, shellUrl: "http://127.0.0.1/browser" } };
  const host = { tabs: [tab], window: { isDestroyed: () => false } };
  const manager = Object.assign(Object.create(TabManager.prototype), {
    log: () => {}, publishNotificationToast: (_target: unknown, toast: { type: string }) => notices.push(toast.type),
  });
  const run = (action: "print" | "save"): Promise<void> => manager.browserMenuAction(host, tab, action);
  return { tab, page, manager, notices, run };
}

test("printing starting during the idle check protects only its source until the last callback", async () => {
  const { tab, page, manager, run, notices } = pageOutputFixture();
  const done: ((ok: boolean, reason: string) => void)[] = [];
  page.print = (_options, callback) => { done.push(callback); };
  const pending = manager.canUnloadIdleTab(tab);
  const first = run("print"), second = run("print");
  assert.equal(await pending, false);
  assert.equal(await manager.canUnloadIdleTab(pageOutputFixture().tab), true);
  done[1]!(false, "cancelled");
  await second;
  assert.equal(await manager.canUnloadIdleTab(tab), false);
  done[0]!(true, "");
  await first;
  assert.equal(await manager.canUnloadIdleTab(tab), true);
  assert.deepEqual(notices, []);
  page.print = () => { throw Error("Printer disconnected"); };
  await run("print");
  assert.deepEqual(notices, ["error"]);
  assert.equal(await manager.canUnloadIdleTab(tab), true);
});

test("Save Page As protects the live website during the dialog and write, including error paths", async () => {
  for (const result of ["cancel", "closed", "reject", "saved"]) {
    const { tab, page, manager, run, notices } = pageOutputFixture();
    let choose!: (path?: string) => void;
    manager.choosePageSavePath = () => new Promise(resolve => { choose = resolve; });
    let writes = 0;
    page.savePage = async (file, mode) => {
      writes++;
      assert.equal(file, "fixture.html");
      assert.equal(mode, "HTMLComplete");
      assert.equal(await manager.canUnloadIdleTab(tab), false);
      if (result === "reject") throw Error("No space");
    };
    const operation = run("save");
    assert.equal(await manager.canUnloadIdleTab(tab), false);
    if (result === "closed") page.destroy();
    choose(result === "cancel" ? undefined : "fixture.html");
    await operation;
    assert.equal(writes, Number(result === "saved" || result === "reject"));
    assert.deepEqual(notices, result === "saved" ? ["success"] : result === "reject" ? ["error"] : []);
    assert.equal(manager.protectedWork(tab), false);
    if (result !== "closed") assert.equal(await manager.canUnloadIdleTab(tab), true);
  }
});

test("pressure changing while a probe is pending rechecks fresh candidates without another timer", async () => {
  const tabs = Object.create(TabManager.prototype);
  let headroom = 3500;
  const entries = [70000, 30000].map((age, id) => ({
    id, generation:1, backgroundSince:Date.now()-age, keepLoaded:false,
  }));
  const host = { tabs:entries, window:{isDestroyed:()=>false} };
  const released: number[] = [];
  let checks = 0;
  Object.assign(tabs, {
    lifecycle:lifecycleCounts(), enabled:true, hosts:new Map([[1, host]]),
    safeBackground:()=>true, commitHeadroom:()=>headroom, broadcast:()=>{}, flushSession:()=>{},
    canUnloadIdleTab:async () => {
      checks++;
      headroom = 700;
      return true;
    },
    neutralizeTab:(_:unknown, tab:{id:number}) => { released.push(tab.id); return true; },
  });
  const saved = process.env.BREADBOARD_TAB_PRESSURE;
  delete process.env.BREADBOARD_TAB_PRESSURE;
  try {
    await tabs.unloadIdleTabs();
    assert.deepEqual(released,[0,1]);
    assert.equal(checks,3);
    assert.equal(tabs.unloadingIdleTabs,false);
  } finally {
    if (saved !== undefined) process.env.BREADBOARD_TAB_PRESSURE = saved;
  }
});

test("a pure tab switch skips only unrelated app pages and still delivers changed state", () => {
  const manager = Object.create(TabManager.prototype);
  const recipients: number[] = [];
  const state = { activeId:1, presentedId:1, visibleIds:[1], presentationRevision:1,
    tabs:[1,2,3,4], focused:true };
  const host = {
    window:{ isDestroyed:()=>false }, activeId:1, presentedId:1,
    tabs:[
      {id:1, contents:{id:11}},
      {id:2, contents:{id:12}},
      {id:3, contents:{id:13}},
      {id:4, contents:{id:14}, browser:{}},
      {id:5, dormantHost:{}, get contents() { throw Error("woke a dormant document"); }},
    ],
  };
  Object.assign(manager, {
    rememberSession:()=>{}, state:()=>state, stateForTab:()=>state,
    send:(contents:{id:number})=>recipients.push(contents.id),
  });
  const deliver = (leaving?: number[]) => {
    Object.assign(host, { leavingForeground:leaving && new Set(leaving), foregroundRecipients:new Set([11]) });
    manager.flushBackgroundBroadcast(host);
    return recipients.splice(0);
  };
  assert.deepEqual(deliver([]), [12,13,14]);
  state.presentationRevision++;
  assert.deepEqual(deliver([12]), [12,14], "a page that just left a split still gets its update");
  state.focused = false;
  assert.deepEqual(deliver([]), [12,13,14]);
  state.tabs.push(5);
  assert.deepEqual(deliver([]), [12,13,14], "membership changes reach every resident background document");
  assert.deepEqual(deliver([]), [14]);
  assert.deepEqual(deliver(), [12,13,14], "the control path restores ordinary broadcasts");
});

test("coalescing keeps the requesting page informed until its presentation resolves", () => {
  const saved = process.env.BREADBOARD_COALESCE_BACKGROUND_TABS;
  process.env.BREADBOARD_COALESCE_BACKGROUND_TABS = "1";
  try {
    const manager = Object.create(TabManager.prototype);
    const recipients: number[] = [];
    const sender = { id: 11 };
    const host = {
      unified: {}, window: { isDestroyed: () => false }, activeId: 2, presentedId: 2,
      tabs: [{ id: 1, contents: sender }, { id: 2, contents: { id: 12 } }, { id: 3, contents: { id: 13 } }],
      groups: [], retainedTabControls: new Set(), presentationStatus: "presented",
    };
    Object.assign(manager, {
      hostByContents: new Map([[sender.id, host]]), enabled: true,
      state: () => ({ activeId: 2, tabs: [1, 2, 3], presentationStatus: host.presentationStatus }),
      stateForTab: () => ({}), rememberSession: () => {}, activate: () => { host.presentationStatus = "pending"; },
      send: (contents: typeof sender) => recipients.push(contents.id),
    });
    const deliver = () => {
      Object.assign(host, { leavingForeground: new Set(), foregroundRecipients: new Set([12]) });
      manager.flushBackgroundBroadcast(host);
      return recipients.splice(0);
    };
    assert.deepEqual(deliver(), [11, 13]);
    for (const result of ["presented", "failed"]) {
      assert.equal(manager.handleCommand(sender, { type: "activate", id: 2 }), true);
      assert.deepEqual(deliver(), [11]);
      assert.deepEqual(deliver(), [11]);
      host.presentationStatus = result;
      assert.deepEqual(deliver(), [11]);
      assert.deepEqual(deliver(), []);
    }
  } finally {
    if (saved === undefined) delete process.env.BREADBOARD_COALESCE_BACKGROUND_TABS;
    else process.env.BREADBOARD_COALESCE_BACKGROUND_TABS = saved;
  }
});

test("the hidden browser drops only repeated app selections and refreshes on reveal", () => {
  const manager = Object.create(TabManager.prototype);
  const delivered: number[] = [];
  let loading = false;
  const contents = {
    id: 21, isDestroyed: () => false, isCrashed: () => false, isLoadingMainFrame: () => loading,
    mainFrame: { isDestroyed: () => false, send: (_name: string, value: { selfId: number }) => delivered.push(value.selfId) },
  };
  const browser = { id: 3, contents, generation: 1, sharedChrome: true, browser: {} };
  const callers = new WeakSet<typeof contents>();
  const host = {
    unified: {}, browserChrome: browser, activeId: 1, tabs: [{ id: 1 }, { id: 2 }, browser],
    retainedTabControls: new Set(), presentationCallers: callers,
  };
  Object.assign(manager, {
    filterHiddenBrowser: true, hostByContents: new Map([[contents.id, host]]),
    notificationState: (_contents: unknown, state: unknown) => state,
  });
  let revision = 0;
  const send = (id: number, patch = {}) => {
    host.activeId = id;
    return manager.send(contents, { activeId: id, presentedId: id, visibleId: id, visibleIds: [id], selfId: id,
      enabled: true, persistentShell: true, presentationStatus: "presented", presentationRevision: ++revision,
      tabs: [{ id: 1 }, { id: 2 }, { id: 3, browser: { title: "test" } }], notificationVisibleRects: [], ...patch });
  };
  send(1);
  assert.equal(send(2), "unchanged");
  assert.deepEqual(delivered, [1]);
  send(3);
  send(1);
  assert.deepEqual(delivered, [1, 3, 1]);
  for (const change of [
    { visibleIds: [1, 3] }, { visibleId: 3 }, { notificationVisibleRects: [{ x: 1, y: 1, width: 10, height: 10 }] },
    { notificationVisibleRects: undefined }, { presentationStatus: "pending" }, { presentationStatus: "failed" },
    { navigationPending: true }, { retainedBrowserTab: { id: 3 } }, { windowFocused: false },
    { theme: "dark" }, { tabs: [{ id: 1 }, { id: 2 }, { id: 3, browser: { title: "updated" } }] },
  ]) {
    const before = delivered.length;
    send(2, change);
    send(1);
    assert.deepEqual(delivered.slice(before), [2, 1]);
    assert.equal(send(2), "unchanged");
  }
  const before = delivered.length;
  callers.add(contents);
  send(2);
  callers.delete(contents);
  send(1);
  browser.generation++;
  send(2);
  loading = true;
  send(1);
  loading = false;
  send(2);
  assert.equal(send(1), "unchanged");
  manager.filterHiddenBrowser = false;
  send(1);
  send(2);
  assert.deepEqual(delivered.slice(before), [2, 1, 2, 1, 2, 1, 2]);
});

test("an interrupted document can return to sleep without replacing the original position", async () => {
  const saved = process.env.BREADBOARD_TAB_RESTORE;
  process.env.BREADBOARD_TAB_RESTORE = "1";
  try {
    const url = "http://127.0.0.1:3210/settings";
    const state = {version:1, revision:"one", offset:382};
    for (const change of ["owner", "revision", "generation", "none"]) {
      const tabs = Object.create(TabManager.prototype);
      let submitted;
      const contents = documentPage(async () => ({ ...state, revision:change==="revision"?"two":"one", offset:0 }));
      contents.getURL = () => url;
      const tab = {
        id:1, generation:2, url, contents, keepLoaded:false, backgroundSince:Date.now()-700000,
        savedView:{ owner:change==="owner"?"other":"test", generation:change==="generation"?1:2, url, state },
      };
      const host = { tabs:[tab], window:{isDestroyed:()=>false} };
      Object.assign(tabs,{
        lifecycle:lifecycleCounts(), enabled:true, sessionDashboardUrl:url, authenticatedUser:"test",
        hosts:new Map([[1,host]]), commitHeadroom:()=>700, flushSession:()=>{}, broadcast:()=>{},
        safeBackground:(_host:unknown, _tab:unknown, allow:boolean)=>allow,
        canUnloadIdleTab:async()=>true,
        neutralizeTab:(_:unknown, _tab:unknown, record:unknown)=>{ submitted=record; return true; },
      });
      await tabs.unloadIdleTabs();
      assert.deepEqual(submitted,change==="none"?state:undefined);
    }
  } finally {
    if (saved === undefined) delete process.env.BREADBOARD_TAB_RESTORE;
    else process.env.BREADBOARD_TAB_RESTORE=saved;
  }
});
