import assert from "node:assert/strict";
import test from "node:test";
import { breadboardDiagnosticsControl } from "../src/lib/desktop-diagnostics.ts";

test("Settings offers local reports only when the desktop has a folder action", async t => {
  const saved = globalThis.window;
  t.after(() => {
    if (saved === undefined) delete globalThis.window;
    else globalThis.window = saved;
  });
  globalThis.window = {};
  assert.equal(breadboardDiagnosticsControl(), null);
  const desktop = { exportDiagnostics: async () => "diagnostics.zip" };
  window.breadboardDesktop = desktop;
  const olderShell = breadboardDiagnosticsControl();
  assert.equal(olderShell.openCrashReports, undefined);
  assert.equal(await olderShell.exportBundle(), "diagnostics.zip");
  desktop.openCrashReports = async function (...args) {
    assert.equal(this, desktop);
    assert.deepEqual(args, []);
    return true;
  };
  assert.equal(await breadboardDiagnosticsControl().openCrashReports(), true);
  desktop.openCrashReports = async () => false;
  assert.equal(await breadboardDiagnosticsControl().openCrashReports(), false);
});
