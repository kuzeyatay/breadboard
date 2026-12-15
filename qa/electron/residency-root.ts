import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, win32 } from "node:path";

// Only the opt-in residency spec accepts a staged program. Its Playwright
// harness, commit preflight and Git provenance still come from this checkout.
export function residencyRoot(env: NodeJS.ProcessEnv, profileRoot: string): string | undefined {
  const value = env.BREADBOARD_QA_RESIDENCY_ROOT;
  if (value === undefined) return undefined;
  if (env.BREADBOARD_QA_PACKAGED_EXE || env.ELECTRON_OVERRIDE_DIST_PATH ||
      env.BREADBOARD_QA_DASHBOARD_MODE !== "standalone") {
    throw Error("A residency stage requires an unpackaged standalone QA run with local Electron");
  }
  if (!/^D:[\\/]breadboard-scratch[\\/]mem-[A-Za-z0-9]{6}$/i.test(value)) {
    throw Error("Expected an explicit mem-XXXXXX directory under the residency scratch root");
  }
  const root = win32.normalize(value);
  for (const [parent, child] of [[profileRoot, root], [root, profileRoot]] as const) {
    const rel = win32.relative(parent, child);
    if (!rel || (!win32.isAbsolute(rel) && !rel.startsWith("..\\") && rel !== "..")) {
      throw Error("QA profiles must stay separate from the staged program");
    }
  }
  validateResidencyStage(root, env.BREADBOARD_QA_RESIDENCY_SHELL);
  return root;
}

export function residencyBuildFiles(shell: string | undefined, staged: boolean): string[] {
  return [
    ...["main/tab-manager.js", "preload/preload.js", "main/runtime-process.js",
      "main/unified-surfaces.js", "window-shell/index.js"].map(file => "desktop/" + (shell || "dist") + "/" + file),
    "desktop/resources/bin/breadboard-runtime.exe",
    // Missing service assets can let the tabs work while background requests
    // fail and entire workers disappear from the memory totals.
    ...(staged ? ["qa/autonomous/scenarios.json", "desktop/build-resources/bin/runtime-supervisor.exe",
      "desktop/build-resources/bin/cua-driver/runtime-artifact.json",
      "agency-agents/divisions.json", "hermes-config/system/chat-core.md",
      "scripts/start-voicebox.mjs", "voicebox/backend/main.py",
      "desktop/build-resources/runtime-v2/manifests/services.json",
      "desktop/build-resources/runtime-v2/manifests/workers.json", "dashboard/.next-desktop/standalone/server.js"] : []),
    "dashboard/.next-desktop/breadboard-build-manifest.json", "dashboard/.next-desktop/BUILD_ID",
  ];
}

// Write .qa-residency-stage once in the new directory, with the single line
// "breadboard-residency-v1 mem-XXXXXX" using its actual basename. Both arms
// reuse the same binaries and have separate fresh user profiles.
export function validateResidencyStage(root: string, shell?: string): void {
  if (shell && !/^\.tmp-qa-shell-[a-zA-Z0-9]{6}$/.test(shell)) {
    throw Error("Invalid staged residency shell");
  }
  const seen = new Set<string>();
  const check = (file: string, directory = false) => {
    const full = join(root, file);
    if (seen.has(full)) return full;
    if (file !== ".." && file !== ".") check(dirname(file), true);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() ||
        !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size > 0) ||
        relative(full, realpathSync.native(full)) !== "") {
      throw Error(`Missing or indirect residency stage input ${file}`);
    }
    seen.add(full);
    return full;
  };
  check("..", true);
  check(".", true);
  if (readFileSync(check(".qa-residency-stage"), "utf8").trimEnd() !==
      "breadboard-residency-v1 " + basename(root)) {
    throw Error("Residency stage marker does not match the selected directory");
  }
  const desktop = "desktop/" + (shell || "dist");
  const electron = "desktop/node_modules/electron";
  const standalone = "dashboard/.next-desktop/standalone";
  for (const file of [
    ...residencyBuildFiles(shell, true),
    "desktop/package.json", desktop + "/main/main.js",
    electron + "/dist/electron.exe", electron + "/index.js",
    "desktop/build-resources/runtimes/node/node.exe", "desktop/build-resources/runtimes/python/python.exe",
    "chatmock/breadboard_runtime.py", "dashboard/scripts/runtime-v2-dashboard.mjs",
  ]) check(file);
  for (const dir of ["dashboard/public/quartz-runtime", "dashboard/node_modules", standalone + "/node_modules"]) {
    check(dir, true);
  }
  for (const dir of [".qa-results", ".qa-results/runs", "hermes-agent", "quartz", "dashboard/db"]) {
    if (lstatSync(join(root, dir), { throwIfNoEntry: false })) check(dir, true);
  }
  const main = (dir: string) => JSON.parse(readFileSync(check(dir + "/package.json"), "utf8")).main;
  if (main(shell ? desktop : "desktop") !== (shell ? "main/main.js" : "dist/main/main.js") ||
      main(electron) !== "index.js" || readFileSync(check(electron + "/path.txt"), "utf8") !== "electron.exe") {
    throw Error("Unexpected staged desktop or Electron entry point");
  }
  for (const file of [
    ".git", "Data", "user-data", "database", "dashboard/database", "dashboard/db/brain.db",
    ...[".", "dashboard", standalone, "chatmock", "hermes-agent"].flatMap(dir =>
      [".env", ".env.local", ".env.production", ".env.production.local", ".env.development",
        ".env.development.local"].map(file => join(dir, file))),
  ]) {
    if (lstatSync(join(root, file), { throwIfNoEntry: false })) throw Error("Residency stage contains checkout or profile data");
  }
}
