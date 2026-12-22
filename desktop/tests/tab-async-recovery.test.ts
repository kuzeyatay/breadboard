import assert from "node:assert/strict";
import test from "node:test";
import { OUTGOING_PAGE_MAX_HOLD_MS, OUTGOING_PAGE_SETTLE_MS, TabManager } from "../src/main/tab-manager";
import { lifecycleCounts } from "../src/main/tab-lifecycle";
import { GuestSurface } from "../src/main/unified-surfaces";

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

function selection() {
  const tabs = Object.create(TabManager.prototype);
  const contents = { isDestroyed: () => false, isCrashed: () => false };
  const tab = { id: 1, generation: 1, loaded: true, painted: true, contents };
  const host = {
    activeId: 1, pending: tab as typeof tab | null, tabs: [tab], revealToken: 1,
    pendingAtFront: false, shellEnabled: false, window: { isDestroyed: () => false },
    revealRetry: undefined as NodeJS.Timeout | undefined,
  };
  Object.assign(tabs, {
    enabled: true, lifecycle: lifecycleCounts(), options: { log: () => { throw new Error("log closed"); } },
    hasTerminalSurface: () => false, parkBrowserPage: async () => true,
    hideLoadingScene() {}, refreshTabSurface() {}, broadcast() {}, layout() {}, settle() {}, syncBrowser() {},
  });
  return { tabs, host, tab };
}

for (const front of [true, false]) {
  test("a failed frame check retries once and presents the " + (front ? "selected" : "parked") + " page", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { tabs, host, tab } = selection();
    host.shellEnabled = host.pendingAtFront = front;
    let probes = 0, presented = 0;
    tabs.frameReady = async () => {
      if (++probes === 1) throw new Error("compositor not ready");
      return true;
    };
    tabs.settle = () => { presented++; };
    await tabs.reveal(host, tab, 1);
    assert.ok(host.revealRetry);
    t.mock.timers.tick(250);
    await turn();
    assert.equal(host.pending, null);
    assert.equal(host.revealRetry, undefined);
    t.mock.timers.tick(5000);
    await turn();
    assert.equal(probes, 2);
    assert.equal(presented, 1);
  });
}

for (const change of ["navigation", "new selection", "page destroyed", "window destroyed"]) {
  test("a rejected parked frame cannot retry against a " + change, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { tabs, host, tab } = selection();
    let probes = 0;
    tabs.frameReady = async () => {
      probes++;
      await turn();
      if (change === "navigation") tab.generation++;
      if (change === "new selection") {
        host.activeId = 2;
        host.pending = { ...tab, id: 2 };
        host.revealToken++;
      }
      if (change === "page destroyed") tab.contents.isDestroyed = () => true;
      if (change === "window destroyed") host.window.isDestroyed = () => true;
      throw new Error("renderer replaced");
    };
    await tabs.reveal(host, tab, 1);
    assert.equal(!!host.revealRetry, false);
    t.mock.timers.tick(1000);
    await turn();
    assert.equal(probes, 1);
    assert.equal(host.pending?.id, host.activeId);
  });
}

test("a document changed during the delay cannot inherit the old frame retry", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { tabs, host, tab } = selection();
  let checks = 0;
  tabs.frameReady = async () => { checks++; return false; };
  await tabs.reveal(host, tab, 1);
  assert.ok(host.revealRetry);
  tab.generation++;
  t.mock.timers.tick(250);
  await turn();
  assert.equal(checks, 1);
  assert.equal(host.revealRetry, undefined);
  assert.equal(host.revealToken, 1);
});

for (const failure of ["ownership probe", "session write"]) {
  test("a failed " + failure + " cannot reject background view restoration", async () => {
    const { tabs, host, tab } = selection();
    const url = "https://example.test/gardens/example";
    const saved = { owner: "owner", generation: 1, url, state: {} };
    const view = Object.assign(tab, { url, savedView: saved, restoreAttempt: undefined });
    Object.assign(tab.contents, { mainFrame: { executeJavaScript: async () => true } });
    tabs.authenticatedUser = saved.owner;
    tabs.ownedView = () => {
      if (failure === "ownership probe") throw new Error("Object has been destroyed");
      return true;
    };
    tabs.rememberSession = () => {
      if (failure === "session write") throw new Error("session unavailable");
    };
    await tabs.restoreView(host, tab);
    assert.equal(view.restoreAttempt, undefined);
    assert.equal(view.savedView, undefined);
    assert.equal(tabs.lifecycle.restored, failure === "ownership probe" ? 0 : 1);
  });
}

test("a stalled compositor capture releases the old page at the hard deadline", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { tabs, host, tab } = selection();
  const hold = { incoming: tab };
  const shown = Object.assign(host, { revealUnderlay: hold });
  Object.assign(tab, { view: Object.create(GuestSurface.prototype) });
  let finish!: (ok: boolean) => void;
  tabs.guestComposited = () => new Promise<boolean>(resolve => { finish = resolve; });
  tabs.commitReveal(host, tab);
  t.mock.timers.tick(OUTGOING_PAGE_SETTLE_MS);
  await turn();
  assert.equal(typeof finish, "function");
  assert.equal(shown.revealUnderlay, hold);
  t.mock.timers.tick(OUTGOING_PAGE_MAX_HOLD_MS - OUTGOING_PAGE_SETTLE_MS);
  await turn();
  assert.equal(!!shown.revealUnderlay, false);
  const next = { incoming: { ...tab, id: 2 } };
  shown.revealUnderlay = next;
  finish(false);
  await turn();
  t.mock.timers.tick(5000);
  assert.equal(shown.revealUnderlay, next);
});
