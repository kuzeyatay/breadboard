const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const desktop = path.resolve(__dirname, "..");
// A production-only install has no packager to patch.
if (fs.existsSync(path.join(desktop, "node_modules/app-builder-lib/package.json"))) {
  execFileSync(process.execPath, [require.resolve("patch-package/index.js"), "--error-on-fail"], {
    cwd: desktop,
    stdio: "inherit",
  });
}
