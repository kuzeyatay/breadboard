import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildShell } from "./build-residency-shell.mjs";

// Model the compiler and bundler with small local files. Never start the
// actual build, Electron, or a compiler in these tests.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "residency shell QA "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const desktop = path.join(root, "desktop");
  function write(dir, file, body = "fixture") {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  write(desktop, "package.json", JSON.stringify({ name: "test", version: "1.0", main: "dist/main/main.js", scripts: {} }));
  for (const file of [
    "src/main/main.ts", "assets/adblocker/upstream.json", "tsconfig.json",
    "scripts/copy-static.mjs", "scripts/build-code-dock.mjs", "scripts/build-adblocker.mjs",
    "dist/main/main.js", ".tmp-qa-shell-Abc123/main/main.js",
  ]) write(desktop, file);
  for (const name of ["@ghostery/adblocker", "@ghostery/adblocker-content",
    "@ghostery/adblocker-extended-selectors", "jsonc-parser", "http_ece", "ws", "nested"]) {
    write(desktop, "node_modules/" + name + "/package.json", JSON.stringify({
      dependencies: name === "ws" ? { nested: "1" } : {},
    }));
  }
  function run(cwd, args) {
    if (cwd === desktop) {
      assert.equal(args[3], "--outDir");
      assert.equal(path.dirname(path.dirname(args[4])), root);
      for (const file of ["main/main.js", "main/tab-manager.js", "main/unified-surfaces.js",
        "main/runtime-process.js", "preload/preload.js"]) write(args[4], file, "fresh");
    } else {
      assert.equal(path.dirname(cwd), root);
      assert.deepEqual(args, ["scripts/copy-static.mjs"]);
      assert(fs.existsSync(path.join(cwd, "node_modules/nested/package.json")));
      assert(fs.lstatSync(path.join(cwd, "src")).isDirectory());
      for (const file of ["window-shell/index.js", "window-shell/shell.css", "startup/index.html",
        "main/adblocker.bin", "native/windows-input.exe", "native/windows-visible-region.exe"]) write(cwd, "dist/" + file);
    }
  }
  const original = fs.readdirSync(desktop);
  function intact(added = []) {
    assert.deepEqual(fs.readdirSync(root), ["desktop"]);
    assert.deepEqual(fs.readdirSync(desktop).sort(), [...original, ...added].sort());
    for (const dir of ["dist", ".tmp-qa-shell-Abc123"])
      assert.equal(fs.readFileSync(path.join(desktop, dir, "main/main.js"), "utf8"), "fixture");
  }
  return { root, desktop, run, intact, write };
}

test("publishes a new loadable shell beside existing builds, even under a path with spaces", t => {
  const { root, desktop, run, intact } = fixture(t);
  const first = buildShell(root, run);
  const second = buildShell(root, run);
  assert.notEqual(first, second);
  for (const folder of [first, second]) {
    assert.match(folder, /^\.tmp-qa-shell-[a-zA-Z0-9]{6}$/);
    const packageFile = JSON.parse(fs.readFileSync(path.join(desktop, folder, "package.json"), "utf8"));
    assert.deepEqual(packageFile, { name: "test", version: "1.0", main: "main/main.js" });
    assert.equal(fs.readFileSync(path.join(desktop, folder, packageFile.main), "utf8"), "fresh");
  }
  intact([first, second]);
});

test("compiler, static, incomplete and publication failures clean up just their own stage", t => {
  const { root, desktop, run, intact, write } = fixture(t);
  for (const step of ["compile", "bundle", "incomplete", "publish"]) {
    assert.throws(() => buildShell(root, (cwd, args) => {
      if (step === "compile" || (step === "bundle" && cwd !== desktop)) throw Error(step);
      if (step === "incomplete" && cwd !== desktop) return;
      run(cwd, args);
      if (step === "publish" && cwd !== desktop) write(cwd, "dist/package.json");
    }), /compile|bundle|ENOENT|EEXIST/);
    intact();
  }
});

test("rejects escaping dependency names before copying from outside the stage", t => {
  const { root, desktop, run, intact, write } = fixture(t);
  write(desktop, "node_modules/ws/package.json", JSON.stringify({ dependencies: { "../../../outside": "*" } }));
  assert.throws(() => buildShell(root, run), /Invalid build dependency/);
  intact();
});
