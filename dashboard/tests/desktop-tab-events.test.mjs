import test from "node:test";
import assert from "node:assert/strict";
import { listenToTabState } from "../src/lib/desktop-tab-events.ts";

function source() {
  const pushes = [];
  let stopped = 0;
  return { pushes, stopped: () => stopped, onTabsState(callback) {
    pushes.push(callback);
    return () => { stopped++; };
  } };
}

test("tab readers share one live event stream per bridge and never replay old state", () => {
  const first = source(), second = source();
  const events = [];
  const receive = state => events.push(state.activeId);
  const a = listenToTabState(first, receive);
  first.pushes[0]({ activeId: 1 });
  const b = listenToTabState(first, receive);
  const c = listenToTabState(second, receive);
  assert.equal(first.pushes.length, 1);
  first.pushes[0]({ activeId: 2 });
  second.pushes[0]({ activeId: 3 });
  a();
  a();
  assert.equal(first.stopped(), 0);
  first.pushes[0]({ activeId: 4 });
  b();
  assert.equal(first.stopped(), 1);
  const d = listenToTabState(first, receive);
  first.pushes[0]({ activeId: 99 });
  first.pushes[1]({ activeId: 5 });
  second.pushes[0]({ activeId: 6 });
  c();
  d();
  assert.deepEqual(events, [1, 2, 2, 3, 4, 5, 6]);
  assert.equal(first.stopped(), 2);
  assert.equal(second.stopped(), 1);
});

test("listeners can leave or join during dispatch and an error cannot starve the next reader", t => {
  const bridge = source(), events = [];
  const previous = globalThis.reportError;
  globalThis.reportError = error => events.push(error.message);
  t.after(() => {
    if (previous) globalThis.reportError = previous;
    else delete globalThis.reportError;
  });
  let late;
  const cancel = listenToTabState(bridge, () => {
    removed();
    late ??= listenToTabState(bridge, () => events.push("late"));
    throw Error("failed reader");
  });
  const removed = listenToTabState(bridge, () => events.push("removed"));
  const last = listenToTabState(bridge, () => events.push("last"));
  bridge.pushes[0]({});
  assert.deepEqual(events, ["failed reader", "last"]);
  cancel();
  bridge.pushes[0]({});
  assert.deepEqual(events, ["failed reader", "last", "last", "late"]);
  last();
  late();
  assert.equal(bridge.stopped(), 1);
});

test("a failed bridge registration can be retried and an absent desktop does no work", () => {
  const bridge = source();
  const connect = bridge.onTabsState;
  bridge.onTabsState = () => { throw Error("unavailable"); };
  assert.throws(() => listenToTabState(bridge, () => {}), /unavailable/);
  bridge.onTabsState = connect;
  let received = false;
  const stop = listenToTabState(bridge, () => { received = true; });
  bridge.pushes[0]({});
  assert(received);
  stop();
  listenToTabState(undefined, () => {})();
});

test("the strip and foreground stream share a subscription and stop independently", async t => {
  const bridge = Object.assign(source(), { tabs: async () => true,
    getTabsState: async () => ({ selfId: 1, activeId: 2, tabs: [] }) });
  const before = { window: globalThis.window, document: globalThis.document, EventSource: globalThis.EventSource };
  t.after(() => Object.assign(globalThis, before));
  globalThis.window = { breadboardDesktop: bridge };
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  let open = 0;
  globalThis.EventSource = class {
    constructor() { open++; }
    close() { open--; }
  };
  const { subscribeDesktopTabs, getDesktopTabsSnapshot } = await import("../src/lib/desktop-browser-tabs.ts");
  const { ForegroundEventSource } = await import("../src/lib/foreground-event-source.ts");
  const leave = subscribeDesktopTabs(() => {});
  const stream = new ForegroundEventSource("/fixture");
  assert.equal(bridge.pushes.length, 1);
  bridge.pushes[0]({ selfId: 1, activeId: 1, tabs: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(open, 1);
  assert.equal(getDesktopTabsSnapshot().activeId, 1);
  leave();
  assert.equal(bridge.stopped(), 0);
  bridge.pushes[0]({ selfId: 1, activeId: 2, tabs: [] });
  assert.equal(open, 0);
  stream.close();
  assert.equal(bridge.stopped(), 1);
});
