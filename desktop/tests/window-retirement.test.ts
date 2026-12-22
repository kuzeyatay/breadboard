import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import type { BrowserWindow } from "electron";
import { detachWindowViews, retireWindow, windowViewsDetached } from "../src/main/window-retirement";

function fixture() {
  const events: string[] = [];
  const children = ["page", "shell", "overlay"];
  let destroyed = false;
  const window = {
    isDestroyed: () => destroyed,
    hide: () => { events.push("hide"); },
    contentView: {
      children,
      removeChildView(child: string) {
        assert.ok(!destroyed);
        events.push("remove " + child);
        children.splice(children.indexOf(child), 1);
      },
    },
    destroy() {
      assert.ok(!destroyed);
      events.push("destroy");
      destroyed = true;
    },
  };
  return { window: window as unknown as BrowserWindow, events, children };
}

test("Windows retirement detaches native views once before destroying the parent on the next turn",
  { skip: process.platform !== "win32" }, async () => {
    const old = fixture();
    const replacement = fixture();
    retireWindow(old.window);
    retireWindow(old.window);
    assert.deepEqual(old.events, ["hide", "remove overlay", "remove shell", "remove page"]);
    assert.deepEqual(old.children, []);
    assert.equal(old.window.isDestroyed(), false);
    await nextTurn();
    assert.equal(old.window.isDestroyed(), true);
    assert.deepEqual(replacement.events, []);
  });

test("the view tree is closed before hide can synchronously trigger another layout", () => {
  const retiring = fixture();
  const other = fixture();
  let detachedDuringHide = false;
  retiring.window.hide = () => { detachedDuringHide = windowViewsDetached(retiring.window); };
  detachWindowViews(retiring.window);
  assert.equal(detachedDuringHide, true);
  assert.equal(windowViewsDetached(retiring.window), true);
  assert.equal(windowViewsDetached(other.window), false);
  assert.deepEqual(retiring.children, []);
});

test("a popup can finish closing during hide or before the deferred destroy", async () => {
  const closed = fixture();
  closed.window.hide = () => closed.window.destroy();
  detachWindowViews(closed.window);
  assert.deepEqual(closed.events, ["destroy"]);
  const retiring = fixture();
  retireWindow(retiring.window);
  if (!retiring.window.isDestroyed()) retiring.window.destroy();
  await nextTurn();
  assert.equal(retiring.events.filter(event => event === "destroy").length, 1);
});

test("losing the native content view during shutdown does not strand a window",
  { skip: process.platform !== "win32" }, async t => {
    const closing = fixture();
    const warning = t.mock.method(console, "warn", () => {});
    Object.defineProperty(closing.window, "contentView", {
      get() { throw new Error("Object has been destroyed"); },
    });
    retireWindow(closing.window);
    await nextTurn();
    assert.equal(warning.mock.callCount(), 1);
    assert.deepEqual(closing.events, ["hide", "destroy"]);
  });
