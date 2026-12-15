import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { TabManager } from "../src/main/tab-manager";
import { GuestSurface, UnifiedSurfaces, type SurfaceFrame } from "../src/main/unified-surfaces";
import { installSurfaces } from "../src/window-shell/surfaces";

// Exercise the real frame builder, tab eligibility and shell without a native
// window. Fake only Electron's view tree and the DOM used by the embedder.
function fixture(enabled = true) {
  const tabs = Object.create(TabManager.prototype);
  Object.assign(tabs, { enabled: true, inspectionPreparations: new Map(), codeDock: new Map(),
    newTabUrl: "https://test.invalid/new-tab" });
  const window = Object.assign(new EventEmitter(), {
    getContentSize: () => [800, 600], isDestroyed: () => false, isVisible: () => true,
    isMinimized: () => false, contentView: { children: [], addChildView() {} },
  });
  const shellContents = Object.assign(new EventEmitter(), {
    ipc: Object.assign(new EventEmitter(), { handle() {} }),
    isDestroyed: () => false, send() {},
  });
  const host = { window, activeId: 3, presentedId: 3, shellEnabled: true, presentationStatus: "presented",
    retainedTabControls: new Set(), groups: [], tabs: [] } as any;
  const shellView = { getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) };
  const options = { window, shellContents, shellView, preferencesFor: () => ({}),
    coveredApps: enabled ? () => tabs.coveredApps(host) : undefined, instantTabs: () => tabs.instantTabs(host) };
  const tree = new UnifiedSurfaces(options as any) as any;
  tree.changed = () => {}; // Publish each frame explicitly.
  tree.setShellBounds({ x: 0, y: 0, width: 800, height: 32 });
  for (const id of [1, 2, 3]) {
    const contents = Object.assign(new EventEmitter(), {
      id, isDestroyed: () => false, isCrashed: () => false, isFocused: () => false,
      isCurrentlyAudible: () => false, isDevToolsOpened: () => false, isBeingCaptured: () => false,
      isLoadingMainFrame: () => false,
    });
    const view = new GuestSurface(id, tree, "app", contents as any);
    tree.bySlot.set(id, view);
    tree.spare.app.push(view);
    assert.equal(tree.claim("app"), view);
    view.setBounds({ x: 0, y: 32, width: 800, height: 568 });
    view.setBackgroundColor("#faf7ef");
    tree.addChildView(view);
    host.tabs.push({ id, contents, view, attached: true, painted: true, loaded: true,
      url: "https://test.invalid/gardens/" + id });
  }
  const frame = (): SurfaceFrame => {
    const value = tree.frame();
    tree.current = value;
    return value;
  };
  return { frame, host, tabs, tree, first: host.tabs[0], second: host.tabs[1], front: host.tabs[2] };
}

test("only the opt-in frame hides covered apps while preserving attachment, geometry and instant slots", () => {
  const baseline = fixture(false).frame();
  assert.ok(baseline.items.every(item => item.visible && !item.covered));
  const { frame, first } = fixture();
  const result = frame();
  assert.deepEqual(result.items.map(item => item.visible), [false, false, true]);
  assert.deepEqual(result.instant, baseline.instant);
  assert.deepEqual(result.items[0], { ...baseline.items[0], visible: false, covered: true });
  assert.equal(first.attached && first.view.attached && first.painted && first.view.visible, true);
});

test("a same-size warm return preserves document visibility timing and skips repeat resize probes", () => {
  for (const enabled of [false, true]) {
    const { host, first, tree } = fixture(enabled);
    const events: string[] = [];
    for (const tab of host.tabs) {
      tab.contents._sendInternal = (_channel: string, state: string) => events.push(tab.id + ":" + state);
      tab.view.sentKey = "800x568";
    }
    tree.checkGuestSize = () => assert.fail("Unchanged geometry should not trigger a resize probe");
    tree.flush();
    assert.deepEqual(events, ["1:hidden", "2:hidden", "3:visible"]);
    events.length = 0;
    host.activeId = 1;
    host.revealUnderlay = { incoming: first, outgoingId: 3, outgoingIds: [3] };
    first.view.setBackgroundColor("#00000000");
    tree.addChildView(first.view);
    tree.flush();
    assert.deepEqual(events, ["1:visible"]);
    host.presentedId = 1;
    host.revealUnderlay = undefined;
    first.view.setBackgroundColor("#faf7ef");
    tree.flush();
    assert.deepEqual(events, ["1:visible", "3:hidden"]);
  }
});

test("split, transparent, animated, incomplete, resized and parked layouts keep their surfaces", () => {
  for (const reason of ["split", "transparent", "animated", "pending", "narrow", "parked", "web", "private"]) {
    const { frame, host, first, front } = fixture();
    if (reason === "split") {
      front.groupId = first.groupId = "g";
      host.groups.push({ id: "g", split: true });
    }
    if (reason === "transparent") front.view.setBackgroundColor("#00000000");
    if (reason === "animated") first.view.animate = 100;
    if (reason === "pending") host.presentationStatus = "pending";
    if (reason === "narrow") front.view.bounds.width--;
    if (reason === "parked") first.view.bounds.y = -567;
    if (reason === "web") first.view.kind = "web";
    if (reason === "private") host.privateBrowsing = true;
    assert.equal(frame().items[0]?.visible, true, reason);
  }
});

test("a native base beneath the app allows coverage and a raised native page retains control", () => {
  const { tree, frame } = fixture();
  const base = { getVisible: () => true, getBounds: () => ({ x: 0, y: 32, width: 800, height: 568 }) };
  tree.markNativeContent(base);
  tree.addChildView(base, 0);
  assert.deepEqual(frame().items.map(item => !!item.covered), [true, true, false]);
  tree.addChildView(base);
  const raised = frame();
  assert.equal(raised.full, false);
  assert.ok(raised.items.every(item => !item.visible && !item.covered));
});

test("never hide busy, protected, restoring, captured or media guests", () => {
  for (const key of ["loading", "pageLoading", "automationRunId", "restoreAttempt", "savedView",
    "voiceOverlay", "keepLoaded", "authReturnUrl", "recovering", "browser", "isBeingCaptured",
    "isCurrentlyAudible", "isDevToolsOpened", "isFocused", "isLoadingMainFrame", "isCrashed",
    "terminal", "inspection", "media"]) {
    const { frame, first, tabs } = fixture();
    assert.equal(frame().items[0]?.covered, true, key);
    if (key === "media") first.contents.emit("media-started-playing");
    else if (key === "terminal") first.url = tabs.newTabUrl;
    else if (key === "inspection") tabs.inspectionPreparations.set(first.contents, {});
    else if (key.startsWith("is")) first.contents[key] = () => true;
    else first[key] = true;
    assert.equal(frame().items[0]?.visible, true, key);
    if (key === "media") {
      first.contents.emit("media-paused");
      assert.equal(frame().items[0]?.covered, true);
    }
  }
});

test("a transparent handoff keeps the outgoing app visible and only preserves existing coverage", () => {
  const { frame, host, first, second, tree } = fixture();
  first.keepLoaded = true;
  frame();
  first.keepLoaded = false;
  host.activeId = 2;
  host.revealUnderlay = { incoming: second, outgoingId: 3, outgoingIds: [3] };
  second.view.setBackgroundColor("#00000000");
  tree.addChildView(second.view);
  assert.deepEqual(frame().items.map(item => item.visible), [true, true, true]);
  host.presentedId = 2;
  host.revealUnderlay = undefined;
  second.view.setBackgroundColor("#faf7ef");
  assert.deepEqual(frame().items.map(item => item.visible), [false, true, false]);
  host.activeId = 1;
  host.revealUnderlay = { incoming: first, outgoingId: 2, outgoingIds: [2] };
  first.view.setBackgroundColor("#00000000");
  tree.addChildView(first.view);
  assert.deepEqual(frame().items.map(item => item.visible), [true, true, false]);
});

class ElementStub {
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  inert = false;
  remove() { assert.fail("A retained guest must never be removed"); }
  setAttribute() {}
  toggleAttribute(name: string, value: boolean) { if (name === "inert") this.inert = value; }
  addEventListener() {}
}

test("shell restores the exact guest on keyboard frames, instant presses, refusals and superseded presses", t => {
  const guests: ElementStub[] = [];
  let apply!: (frame: SurfaceFrame) => void;
  let select!: (id: number | null) => boolean;
  const bridge = {
    onFrame(fn: typeof apply) { apply = fn; },
    onSelect(fn: typeof select) { select = fn; },
  };
  const env = {
    window: { breadboardDesktop: { surfaces: bridge }, addEventListener() {} },
    document: { documentElement: new ElementStub(), createElement: () => new ElementStub(),
      body: { append: (guest: ElementStub) => guests.push(guest) } },
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  assert.ok(installSurfaces(new ElementStub() as unknown as HTMLElement));
  const { frame, host, first, tree } = fixture();
  const start = frame();
  apply({ ...start, items: [], pool: { app: 3, web: 0 } });
  apply(start);
  const target = guests[0]!;
  const input = (guest: ElementStub) => [guest.style.visibility, guest.style.pointerEvents, guest.inert];
  const hidden = ["hidden", "none", true], shown = ["visible", "auto", false];
  assert.deepEqual(input(target), hidden);
  assert.ok(select(1));
  assert.deepEqual(input(target), shown);
  assert.equal(target.style.background, "transparent");
  assert.deepEqual(input(guests[2]!), shown, "retain the outgoing page under the preview");
  assert.ok(select(2));
  assert.deepEqual(input(target), hidden);
  assert.deepEqual(input(guests[1]!), shown);
  select(null);
  assert.deepEqual(input(guests[1]!), hidden);
  // A resize pending on a covered guest must go through the ordinary reveal.
  host.window.getContentSize = () => [831, 600];
  for (const tab of host.tabs) tab.view.setBounds({ ...tab.view.bounds, width: 831 });
  apply(frame());
  assert.equal(target.style.width, "800px");
  assert.equal(select(1), false);
  assert.deepEqual(input(target), hidden);
  host.activeId = host.presentedId = 1; // Keyboard selection without a shell preview.
  tree.addChildView(first.view);
  apply(frame());
  assert.equal(guests[0], target);
  assert.deepEqual(input(target), shown);
  assert.equal(target.style.background, "#faf7ef");
  assert.equal(target.style.width, "831px");
  assert.equal(target.style.display, undefined);
  assert.deepEqual(input(guests[2]!), hidden);
});
