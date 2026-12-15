import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("the Hermes launcher passes the bundled computer-use driver unless overridden", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "breadboard-hermes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "scripts"));
  for (const file of ["start-hermes.mjs", "load-root-env.mjs", "service-probe.mjs"]) {
    copyFileSync(new URL(file, import.meta.url), path.join(root, "scripts", file));
  }
  mkdirSync(path.join(root, "dashboard", "scripts"), { recursive: true });
  for (const relative of ["scripts/checkout-layout.json", "dashboard/scripts/runtime-v2-paths.mjs"]) {
    copyFileSync(new URL("../" + relative, import.meta.url), path.join(root, relative));
  }
  // The actual launcher spawns a stand-in runtime that reports its driver
  // selection without starting a service or touching the desktop.
  mkdirSync(path.join(root, "hermes-agent"));
  writeFileSync(
    path.join(root, "hermes-agent", "breadboard_runtime.py"),
    'process.stdout.write(process.env.HERMES_CUA_DRIVER_CMD || "");',
  );
  const driver = path.join(
    root, "desktop", "resources", "bin", "cua-driver",
    process.platform === "win32" ? "cua-driver.exe" : "cua-driver",
  );
  function launch(override) {
    return execFileSync(process.execPath, ["scripts/start-hermes.mjs"], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      env: {
        HERMES_CUA_DRIVER_CMD: override,
        HERMES_DASHBOARD_SESSION_TOKEN: "test",
        HERMES_PORT: "0",
        HERMES_PYTHON: process.execPath,
      },
    });
  }
  assert.equal(launch(), "");
  mkdirSync(path.dirname(driver), { recursive: true });
  writeFileSync(driver, "");
  assert.equal(launch(), driver);
  assert.equal(launch("custom-driver"), "custom-driver");
});
