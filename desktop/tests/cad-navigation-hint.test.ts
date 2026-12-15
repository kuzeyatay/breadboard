import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { installCadNavigationHint } from "../src/preload/preload";
import { runElectronFixture } from "./helpers/run-electron-fixture";

for (const onDemand of [false, true]) test(`CAD hint activation and teardown, on demand = ${onDemand}`, () => {
  const root = new EventTarget();
  const ticks = new Map<number, () => void>();
  let starts = 0;
  const window = Object.assign(new EventTarget(), {
    setInterval(callback: () => void, delay: number) {
      assert.equal(delay, 100);
      ticks.set(++starts, callback);
      return starts;
    },
    clearInterval(id: number) { ticks.delete(id); },
  });
  let canvas = false;
  const document = Object.assign(new EventTarget(), {
    title: "Test", documentElement: root, hidden: false, hasFocus: () => true,
    elementFromPoint: (x: number, y: number) => {
      assert.deepEqual([x, y], [4, 7]);
      return canvas ? { tagName: "CANVAS", closest: () => true } : null;
    },
  });
  const dispose = runInNewContext(`(${installCadNavigationHint.toString()})(${onDemand})`, { document, window });
  const move = (pointerType: string, type = "pointermove") =>
    document.dispatchEvent(Object.assign(new Event(type), { pointerType, clientX: 4, clientY: 7 }));
  move("touch");
  document.dispatchEvent(new Event("focusin"));
  assert.equal(starts, onDemand ? 0 : 1);
  move("mouse");
  move("mouse");
  assert.equal(starts, 1);
  assert.equal(document.title, "Test");
  canvas = true;
  ticks.get(1)!();
  assert.equal(document.title, "Breadboard CAD | Test");
  for (const [target, event] of [[window, "blur"], [root, "pointerleave"], [document, "visibilitychange"]] as const) {
    target.dispatchEvent(new Event(event));
    assert.equal(ticks.size, onDemand ? 0 : 1);
    assert.equal(document.title, "Test");
    move("pen", "pointerdown");
    assert.equal(ticks.size, 1);
    assert.equal(document.title, "Breadboard CAD | Test");
  }
  document.title = "Another page";
  dispose();
  move("mouse");
  assert.equal(ticks.size, 0);
  assert.equal(document.title, "Another page");
});

for (const rollback of [true, false]) test(`parked CAD timer and native canvas hints, rollback = ${rollback}`, { timeout: 25_000 }, async t => {
  const desktop = path.resolve(__dirname, "../..");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bb-cad-hint-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_TEST_CONTEXT;
  if (rollback) env.BREADBOARD_CAD_HINT_ON_DEMAND = "0";
  else delete env.BREADBOARD_CAD_HINT_ON_DEMAND;
  try {
    const result = await runElectronFixture(require("electron") as string, [
      path.join(desktop, "tests/fixtures/cad-navigation-hint.cjs"),
      path.resolve(__dirname, "../src/preload/preload.js"), scratch,
    ], desktop, env, 18_000, true);
    assert.equal(result.error, undefined, `${result.error?.message}\n${result.output}`);
    assert.equal(result.status, 0, result.output);
    t.diagnostic(result.output.split(/\r?\n/).find(line => line.includes("timer callbacks")) ?? "Timer checks passed");
  } finally {
    assert.equal(path.dirname(path.resolve(scratch)), path.resolve(os.tmpdir()));
    assert(path.basename(scratch).startsWith("bb-cad-hint-"));
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
