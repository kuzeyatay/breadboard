import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptsViewState, boundedProbe, evictionScore, exclusiveRendererKiB, readViewState, sparePressure } from "../src/main/tab-lifecycle";
import { saveTab } from "../src/main/tab-session";
import { allowBackgroundFrames, setIdleThrottling } from "../src/main/first-paint";

const origin = "http://127.0.0.1:3210";
const state = { version: 1, revision: "user:doc_14", panel: "notes", page: 17, zoom: 1.75, offset: -3.2,
  thread: "thread-7", anchor: "a1", focus: "search" } as const;

test("view records are bounded, versioned and never include arbitrary renderer data", () => {
  assert.deepEqual(readViewState({ ...state, text: "private", secret: "unknown" }), state);
  for (const invalid of [{ version: 2 }, { revision: "" }, { revision: "x".repeat(193) }, { panel: "#foo" },
    { anchor: [] }, { zoom: 0 }, { offset: Infinity }, { page: .5 }, { thread: "https://example.test" }]) {
    assert.equal(readViewState({ ...state, ...invalid }), undefined);
  }
  for (const url of ["/settings", "/profile/", "/gardens/a?chat=t", "/gardens/b/pdf/c"]) {
    assert.ok(acceptsViewState(url, origin));
    const tab = { title: "Test", anchored: false, url: origin + url, viewState: state };
    assert.deepEqual(saveTab(tab, origin)?.viewState, state);
    assert.equal(saveTab({ ...tab, browser: {} }, origin)?.viewState, undefined);
  }
  for (const url of ["https://example.com/settings", "/auth/login", "/garden/a", "/gardens/b", "/browser",
    "//other/settings", "http://user@127.0.0.1:3210/profile", "javascript:void(0)"]) {
    assert.equal(acceptsViewState(url, origin), false);
  }
});

test("shared or missing PIDs do not inflate reclaim estimates", () => {
  const metrics = [0, 3, 5, 6].map(pid => ({ pid, memory: { privateBytes: pid + 100 } }));
  assert.deepEqual([...exclusiveRendererKiB([0, 3, 3, 5, 7], metrics)], [[5, 105]]);
  const score = (age: number, size: number, activations: number, restoreMs: number) =>
    evictionScore({ backgroundSince: 2e6 - age, returns: { activations, restoreMs } }, 2e6, size);
  const preferred = score(900000, 100000, 1, 200);
  assert.ok(preferred > score(900000, 50000, 1, 200));
  assert.ok(preferred > score(900000, 100000, 4, 200));
  assert.ok(preferred > score(300000, 100000, 1, 200));
  assert.ok(preferred > score(900000, 100000, 1, 1000));
});

test("spares stay trimmed until commit recovers beyond the hysteresis margin", () => {
  assert.equal(sparePressure("normal", 8192), "normal");
  assert.equal(sparePressure("normal", 8191), "small");
  assert.equal(sparePressure("small", 4095), "empty");
  assert.equal(sparePressure("empty", 4351), "empty");
  assert.equal(sparePressure("empty", 4352), "small");
  assert.equal(sparePressure("small", 8447), "small");
  assert.equal(sparePressure("small", 8448), "normal");
  assert.equal(sparePressure("normal", null), "normal");
});

test("a failed renderer probe never authorizes discard", async () => {
  assert.equal(await boundedProbe(Promise.reject(new Error("destroyed"))), undefined);
  assert.equal(await boundedProbe(new Promise(resolve => setTimeout(() => resolve(true), 20)), 2), undefined);
});

test("native throttling errors cannot break frame checks or leave an old lease attached", () => {
  let throwing = true;
  let restores = 0;
  const target = {
    isDestroyed: () => false,
    executeJavaScript: async () => true,
    getBackgroundThrottling() {
      if (throwing) throw new Error("widget going away");
      return true;
    },
    setBackgroundThrottling(value: boolean) {
      if (throwing) throw new Error("widget already replaced");
      if (value) restores++;
    },
  };
  assert.equal(setIdleThrottling(target, true), undefined);
  assert.doesNotThrow(allowBackgroundFrames(target));
  throwing = false;
  const finish = allowBackgroundFrames(target);
  throwing = true;
  assert.doesNotThrow(finish);
  throwing = false;
  allowBackgroundFrames(target)();
  assert.equal(restores, 1);
});

test("minimize and restore leave in-flight presentation leases and guest widgets alone", () => {
  let throttled = false;
  const target = { isDestroyed: () => false, getBackgroundThrottling: () => throttled,
    setBackgroundThrottling: (value: boolean) => { throttled = value; } } as Parameters<typeof allowBackgroundFrames>[0];
  const finishA = allowBackgroundFrames(target);
  const finishB = allowBackgroundFrames(target);
  assert.equal(setIdleThrottling(target, true), false);
  finishA();
  assert.equal(throttled, false);
  finishB();
  assert.equal(throttled, true);
  const finishC = allowBackgroundFrames(target);
  assert.equal(setIdleThrottling(target, false), true);
  finishC();
  assert.equal(throttled, false);
  assert.equal(setIdleThrottling({ ...target, getType: () => "webview" }, true), undefined);
  assert.equal(throttled, false);
});
