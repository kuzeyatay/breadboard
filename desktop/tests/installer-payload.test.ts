import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

test("Windows setup preserves extra files and refuses an incomplete payload", {
  skip: process.platform !== "win32",
}, (t) => {
  const desktop = path.resolve(__dirname, "../..");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard setup "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const helper = path.join(root, "install-payload.ps1");
  const sevenZip = path.join(root, "7za.exe");
  fs.copyFileSync(path.join(desktop, "assets/install-payload.ps1"), helper);
  fs.copyFileSync(path.join(desktop, "node_modules/7zip-bin/win/x64/7za.exe"), sevenZip);

  const fixture = path.join(root, "source");
  fs.mkdirSync(path.join(fixture, "resources"), { recursive: true });
  const source = path.join(fixture, "resources/app.asar");
  fs.writeFileSync(source, "new");
  fs.chmodSync(source, 0o444);
  const nested = path.join("resources", ...Array<string>(7).fill("a-long-runtime-package-directory"), "index.js");
  fs.mkdirSync(path.dirname(path.join(fixture, nested)), { recursive: true });
  fs.writeFileSync(path.join(fixture, nested), "module");
  const archive = path.join(root, "app.7z");
  const pack = spawnSync(sevenZip, ["a", archive, "resources"], { cwd: fixture, encoding: "utf8" });
  assert.equal(pack.status, 0, pack.stderr);

  const target = path.join(root, "installed");
  fs.mkdirSync(target);
  const install = () => spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", helper, "-InstallDir", target, "-Archive", archive,
  ], { encoding: "utf8" });
  const fresh = install();
  assert.equal(fresh.status, 0, fresh.stderr);
  const app = path.join(target, "resources/app.asar");
  assert.equal(fs.readFileSync(app, "utf8"), "new");
  assert.equal(fs.statSync(app).mode & 0o222, 0, "fresh installs preserve read-only files");

  const extra = path.join(target, "resources/extra");
  fs.writeFileSync(extra, "keep");
  fs.chmodSync(app, 0o666);
  fs.writeFileSync(app, "old");
  const retry = install();
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(fs.readFileSync(app, "utf8"), "new");
  assert.equal(fs.statSync(app).mode & 0o222, 0, "reinstalls restore the packaged attributes");
  assert.equal(fs.readFileSync(extra, "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(target, nested), "utf8"), "module");

  fs.truncateSync(archive, 24);
  const damaged = install();
  assert.ok(damaged.status !== null && damaged.status !== 0);
  assert.equal(fs.readFileSync(app, "utf8"), "new");
  assert.deepEqual(fs.readdirSync(target), ["resources"]);
});
