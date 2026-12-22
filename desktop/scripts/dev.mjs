#!/usr/bin/env node

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { devElectronBinary } from "./dev-electron-binary.mjs";
import { launchOutsideTree } from "./launch-outside-tree.mjs";
import { startLocalQwen } from "./local-qwen.mjs";
import { waitForCompleteStandaloneBuild } from "./standalone-build-ready.mjs";
import {
  loadDashboardEnv,
  loadRootEnv,
} from "../../scripts/load-root-env.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultRepoRoot = path.resolve(desktopRoot, "..");
export const leanDashboardArgument = "--breadboard-internal-lean-dashboard";

export function parseDesktopDevArguments(args = []) {
  if (!Array.isArray(args) || args.some((argument) => typeof argument !== "string")) {
    throw new TypeError("Desktop development arguments must be an array of strings.");
  }
  const leanSelections = args.filter((argument) => argument === leanDashboardArgument).length;
  if (leanSelections > 1) {
    throw new Error(`Desktop development received ${leanDashboardArgument} more than once.`);
  }
  return Object.freeze({
    dashboardMode: leanSelections === 1 ? "standalone" : "hot",
    electronArgs: Object.freeze(args.filter((argument) => argument !== leanDashboardArgument)),
  });
}

export function desktopDevEnvironment(env = process.env, dashboardMode = "hot") {
  if (dashboardMode !== "hot" && dashboardMode !== "standalone") {
    throw new Error(`Unknown desktop development dashboard mode: ${dashboardMode}`);
  }
  const electronEnv = {
    ...env,
    // This assignment intentionally happens after root/dashboard env loading.
    // Ambient configuration cannot silently turn the ordinary hot entrypoint
    // into the standalone compiler-free path; only dev-fast's private marker can.
    BREADBOARD_DESKTOP_DASHBOARD_MODE: dashboardMode,
  };
  delete electronEnv.ELECTRON_RUN_AS_NODE;
  return electronEnv;
}

export function desktopDevUserData(args, env = process.env, platform = process.platform) {
  const override = args.find(arg => arg.startsWith("--breadboard-user-data-dir="));
  if (override) return override.slice("--breadboard-user-data-dir=".length);
  const base = platform === "win32" ? env.APPDATA || path.join(os.homedir(), "AppData", "Roaming")
    : platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support")
    : env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "breadboard-desktop");
}

export async function runDesktopDev({
  repoRoot = defaultRepoRoot,
  env = process.env,
  electronArgs = process.argv.slice(2),
  dashboardMode = "hot",
} = {}) {
  const require = createRequire(import.meta.url);
  const electronEnv = desktopDevEnvironment(env, dashboardMode);
  const desktopRoot = path.join(repoRoot, "desktop");
  const electronBinary = require("electron");
  const { MemorySaver } = require(path.join(desktopRoot, "dist/main/memory-saver.js"));
  const args = new MemorySaver(desktopDevUserData(electronArgs, env), [".", "--breadboard-dev", ...electronArgs]).launchArgs();
  if (dashboardMode === "standalone") {
    // A build still copying static assets beside server.js would be served
    // with every stylesheet and script answering 404.
    await waitForCompleteStandaloneBuild(
      path.join(repoRoot, "dashboard", process.env.BREADBOARD_DASHBOARD_OUTPUT?.trim() || ".next-desktop", "standalone", "server.js"),
      { log: (line) => process.stderr.write(`[desktop] ${line}\n`) },
    );
  }
  // Windows: show up in Task Manager as its own "Breadboard" app with its icon,
  // not as "Electron" nested inside the terminal that launched it.
  if (process.platform === "win32" && env.BREADBOARD_DEV_PLAIN_ELECTRON !== "1") {
    const binary = await devElectronBinary(electronBinary, { desktopRoot });
    const launched = await launchOutsideTree(binary, args, {
      cwd: desktopRoot, env: electronEnv,
    });
    if (launched) {
      const stop = () => { try { process.kill(launched.pid); } catch { /* already gone */ } };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return await launched.exited;
    }
    process.stderr.write("[desktop] could not start Breadboard outside the terminal; starting it directly\n");
  }
  const electronChild = spawn(
    electronBinary,
    args,
    {
      cwd: path.join(repoRoot, "desktop"),
      env: electronEnv,
      stdio: "inherit",
      windowsHide: true,
      shell: false,
    },
  );

  const forwardSignal = (signal) => {
    if (electronChild.exitCode === null && electronChild.signalCode === null) {
      electronChild.kill(signal);
    }
  };
  process.once("SIGINT", () => forwardSignal("SIGINT"));
  process.once("SIGTERM", () => forwardSignal("SIGTERM"));

  const result = await new Promise((resolve) => {
    electronChild.once("error", (error) => {
      process.stderr.write(`[desktop] Electron could not start: ${error.message}\n`);
      resolve(1);
    });
    electronChild.once("exit", (code) => resolve(code ?? 1));
  });

  return result;
}

const invokedAsMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedAsMain) {
  loadRootEnv(defaultRepoRoot);
  loadDashboardEnv(defaultRepoRoot);
  const launch = parseDesktopDevArguments(process.argv.slice(2));
  const stopQwen = launch.electronArgs.some(arg => arg.startsWith("--breadboard-user-data-dir="))
    ? () => {} : startLocalQwen(defaultRepoRoot);
  try {
    process.exitCode = await runDesktopDev(launch);
  } finally {
    stopQwen();
  }
}
