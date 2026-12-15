// Windows, from the repository root in PowerShell
//   $env:BREADBOARD_QA_RESIDENCY_SHELL = node qa/electron/build-residency-shell.mjs
//   if ($LASTEXITCODE -ne 0) { throw "Shell build failed" }
// Use the same value and --skip-desktop-build for both residency arms.
// The standalone dashboard, Rust runtime and installed dependencies are reused.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertWindowsCommitHeadroom } from "../../desktop/scripts/commit-preflight.mjs";

const script = fileURLToPath(import.meta.url);
const workspace = path.resolve(path.dirname(script), "../..");

function runNode(cwd, args) {
  // Keep stdout machine-readable for PowerShell. No shell command parsing.
  const result = spawnSync(process.execPath, args, { cwd, windowsHide: true, stdio: ["ignore", 2, 2] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${args[0]} failed (${result.signal ?? result.status})`);
}

function freshDirectory(parent, prefix) {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  const created = fs.lstatSync(dir, { bigint: true });
  function verify() {
    const current = fs.lstatSync(dir, { bigint: true });
    if (path.dirname(dir) !== parent || !path.basename(dir).startsWith(prefix) ||
        !current.isDirectory() || current.isSymbolicLink() || created.dev !== current.dev ||
        created.ino !== current.ino || path.relative(dir, fs.realpathSync.native(dir)) !== "") {
      throw Error(`Build directory changed during compilation: ${dir}`);
    }
  }
  return { dir, verify, remove() {
    verify();
    fs.rmSync(dir, { recursive: true, maxRetries: 3, retryDelay: 100 });
  } };
}

function copy(source, destination) {
  fs.cpSync(source, destination, {
    recursive: true, force: false, errorOnExist: true,
    filter(file) {
      const info = fs.lstatSync(file);
      if (!info.isFile() && !info.isDirectory()) throw Error(`Expected a physical build input: ${file}`);
      return true;
    },
  });
}

function stageStaticInputs(desktop, stage) {
  // The unmodified bundlers resolve ../dashboard from their parent directory.
  // Keep the stage at the same depth as desktop and copy only their inputs.
  for (const relative of [
    "src", "assets/adblocker", "tsconfig.json", "scripts/copy-static.mjs",
    "scripts/build-code-dock.mjs", "scripts/build-adblocker.mjs",
  ]) copy(path.join(desktop, relative), path.join(stage, relative));

  const packages = new Set([
    "@ghostery/adblocker", "@ghostery/adblocker-content", "@ghostery/adblocker-extended-selectors",
    "http_ece", "ws", "jsonc-parser",
  ]);
  for (const name of packages) {
    const source = path.join(desktop, "node_modules", name);
    copy(source, path.join(stage, "node_modules", name));
    const manifest = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      if (!/^(?:@[a-z0-9_-]+\/)?[a-z0-9_-][a-z0-9_.-]*$/i.test(dependency)) throw Error("Invalid build dependency name");
      // Private dependencies already traveled with this package.
      if (!fs.existsSync(path.join(source, "node_modules", dependency))) packages.add(dependency);
    }
  }
}

export function buildShell(repository, run = runNode) {
  const root = fs.realpathSync.native(repository);
  const desktop = path.join(root, "desktop");
  if (path.relative(desktop, fs.realpathSync.native(desktop)) !== "") throw Error("Expected a physical desktop directory");
  const stage = freshDirectory(root, ".tmp-residency-build-");
  try {
    const dist = path.join(stage.dir, "dist");
    run(desktop, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--outDir", dist]);
    stage.verify();
    stageStaticInputs(desktop, stage.dir);
    run(stage.dir, ["scripts/copy-static.mjs"]);
    stage.verify();
    for (const relative of [
      "main/main.js", "main/tab-manager.js", "main/unified-surfaces.js", "main/runtime-process.js",
      "preload/preload.js", "window-shell/index.js", "window-shell/shell.css", "startup/index.html",
      "main/adblocker.bin", "native/windows-input.exe", "native/windows-visible-region.exe",
    ]) {
      const file = fs.lstatSync(path.join(dist, relative));
      if (!file.isFile() || !file.size) throw Error(`Incomplete shell output: ${relative}`);
    }

    // Keep main/ exactly as deep as desktop/dist/main so path-resolver can
    // locate the real runtime. Publish package.json last, after copying.
    const output = freshDirectory(desktop, ".tmp-qa-shell-");
    try {
      copy(dist, output.dir);
      output.verify();
      const { name, version, description, author, license } =
        JSON.parse(fs.readFileSync(path.join(desktop, "package.json"), "utf8"));
      fs.writeFileSync(path.join(output.dir, "package.json"),
        JSON.stringify({ name, version, description, author, license, main: "main/main.js" }) + "\n", { flag: "wx" });
      return path.basename(output.dir);
    } catch (error) {
      output.remove();
      throw error;
    }
  } finally {
    stage.remove();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  if (process.platform !== "win32") throw Error("Residency shell builds require Windows.");
  if (process.argv.length !== 2) throw Error("This script always builds into a fresh local QA directory.");
  assertWindowsCommitHeadroom({ operation: "Isolated Electron residency shell", estimateMb: 2048 });
  console.log(buildShell(workspace));
}
