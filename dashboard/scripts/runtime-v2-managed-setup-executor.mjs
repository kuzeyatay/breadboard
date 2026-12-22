import { componentPath } from "./runtime-v2-paths.mjs";
import { runtimePathWithin as pathWithin, sameRuntimePath, runtimeProcessPath } from "./runtime-v2-paths.mjs";
import { BULK_READY_MARKER, clearManagedPayloadReady, managedPayloadReady, managedPayloadRoot, managedPayloadTarget, markManagedPayloadReady, markStagedManagedPayloadReady, packagedGoogleImagesRoot, runtimeBulkDataRoot } from "./runtime-v2-bulk-paths.mjs";
import { spawn } from "node:child_process";
import { resolveHostExecutable, withHostPath } from "./host-path.mjs";
import { renameRuntimeFileSync } from "./runtime-v2-atomic-file.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { addProfile, claudeRoot, isProfileId, preferProfile, profileDir, profileRows, profileStore, rememberProfile, servingProfile } from "./claude-profiles.mjs";

export const MANAGED_SETUP_OPERATIONS = Object.freeze({
  "audio-analyzer": Object.freeze(["check", "download", "install"]),
  "bolt-slides": Object.freeze(["install-dependencies", "remove"]),
  cad: Object.freeze(["install", "remove"]),
  "career-ops": Object.freeze(["install", "browsers", "scaffold", "remove"]),
  "claude-code": Object.freeze(["status", "profiles", "login", "activate", "logout", "refresh-usage", "install", "remove"]),
  acestep: Object.freeze(["install", "remove"]),
  codex: Object.freeze(["install", "remove"]),
  colpali: Object.freeze(["install", "remove"]),
  comfyui: Object.freeze(["install"]),
  "deep-tutor": Object.freeze(["install", "reinstall", "remove"]),
  "deer-flow": Object.freeze(["install", "reinstall", "remove"]),
  "google-images": Object.freeze(["check", "install"]),
  humanizer: Object.freeze(["install", "remove"]),
  hyperframes: Object.freeze(["install-cli", "remove"]),
  legal: Object.freeze(["install", "reinstall", "remove"]),
  matraix: Object.freeze(["install-runtime", "remove"]),
  "money-printer": Object.freeze(["install", "reinstall", "remove"]),
  openmontage: Object.freeze(["install-dependencies", "install-remotion", "remove"]),
  openexecutive: Object.freeze(["install", "reinstall", "remove"]),
  openscience: Object.freeze(["install", "remove"]),
  openwork: Object.freeze(["prepare-server", "remove"]),
  resource2skill: Object.freeze(["install-runtime", "install-web", "install-blender", "remove"]),
  swarmholler: Object.freeze(["install", "remove"]),
  "resource2skill-frames": Object.freeze(["install", "remove"]),
  shorts: Object.freeze(["install", "reinstall", "remove"]),
  "stock-analyst": Object.freeze(["install", "reinstall", "remove"]),
  subsai: Object.freeze(["build-subtitles", "remove-subtitles"]),
  tradingagents: Object.freeze(["install", "reinstall", "remove"]),
  "vibe-trading": Object.freeze(["install", "reinstall", "remove"]),
  "vlm-ocr": Object.freeze(["install", "remove"]),
  voicebox: Object.freeze(["install", "remove"]),
  wardrobe: Object.freeze(["install", "remove"]),
});

export const MANAGED_SETUP_EXCLUSIVE_OPERATIONS = Object.freeze([
  "deep-tutor", "deer-flow", "legal", "money-printer", "openexecutive", "shorts", "stock-analyst", "tradingagents", "vibe-trading",
  "bolt-slides", "career-ops", "hyperframes", "matraix", "acestep", "openmontage", "openscience", "openwork", "resource2skill", "swarmholler", "wardrobe",
]);

export const AUDIO_ANALYZER_VERSION = "v1.0.0";
export const GOOGLE_IMAGES_BUILD_ENTRY = path.join("src", "index.js");

const AUDIO_RELEASE_BASE =
  `https://github.com/JuzzyDee/audio-analyzer-rs/releases/download/${AUDIO_ANALYZER_VERSION}`;
const AUDIO_ASSETS = Object.freeze({
  "win32-x64": Object.freeze({
    file: "audio-analyzer-x86_64-pc-windows-msvc.zip",
    sha256: "591b503019f87f3abe99e9a1f6b97791052814006131e26ae6e3678a38a428bb",
  }),
  "darwin-arm64": Object.freeze({
    file: "audio-analyzer-aarch64-apple-darwin.tar.gz",
    sha256: "da30a7d12d8c775026cf646d0dbf31b8c3bcb42864fd8685ecad8cd75e791395",
  }),
  "darwin-x64": Object.freeze({
    file: "audio-analyzer-x86_64-apple-darwin.tar.gz",
    sha256: "d53b2d2f15f4be2ca738c71922b7b6bd2d70c090a6b72a565c76358574960ad2",
  }),
  "linux-x64": Object.freeze({
    file: "audio-analyzer-x86_64-unknown-linux-gnu.tar.gz",
    sha256: "0ab8b0954dfa30cdd29b05302715b3a90cf4051c971b85683fc8e528fcce0b8c",
  }),
});

const MAX_COMMAND_LOG_BYTES = 32 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const INSTALL_TIMEOUT_MS = 40 * 60_000;
const VENV_TIMEOUT_MS = 5 * 60_000;
const VERIFY_TIMEOUT_MS = 6 * 60_000;
const AUDIO_BUILD_TIMEOUT_MS = 45 * 60_000;
const AUDIO_PROBE_TIMEOUT_MS = 60_000;
const GOOGLE_INSTALL_TIMEOUT_MS = 20 * 60_000;
const NPM_TOOL_INSTALL_TIMEOUT_MS = 20 * 60_000;
const LARGE_PYTHON_INSTALL_TIMEOUT_MS = 45 * 60_000;
const CLAUDE_ACCOUNT_TIMEOUT_MS = 20_000;

function fail(message, status = 500, code = "setup_failed") {
  throw Object.assign(new Error(message), { status, code });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function directPath(candidate, kind, label) {
  const resolved = path.resolve(candidate);
  const metadata = fs.lstatSync(resolved, { throwIfNoEntry: false });
  if (!metadata || metadata.isSymbolicLink() || !metadata[kind]()) {
    fail(`${label} is unavailable.`, 404, "setup_source_unavailable");
  }
  const canonical = fs.realpathSync.native(resolved);
  // Rust canonicalize adds the Windows extended-length namespace, while Node's
  // realpath may omit it. Compare in the same namespace so a real directory is
  // accepted without relaxing the check for redirected parents or junctions.
  const same = process.platform === "win32"
    ? path.toNamespacedPath(canonical).toLowerCase() === path.toNamespacedPath(resolved).toLowerCase()
    : canonical === resolved;
  if (!same) fail(`${label} must be a direct path.`, 400, "setup_path_indirect");
  return canonical;
}

function ensureDirectDirectory(directory, label) {
  const metadata = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!metadata) {
    fs.mkdirSync(directory);
    return;
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    fail(`${label} must be a direct directory.`, 400, "setup_path_indirect");
  }
}

function inheritedToolEnvironment(env) {
  const allowed = [
    "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC",
    "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH",
    "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "ProgramW6432",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "CARGO_HOME", "RUSTUP_HOME", "UV_CACHE_DIR",
    "PIP_CACHE_DIR", "npm_config_cache", "UV_PYTHON_INSTALL_DIR",
  ];
  const result = {};
  for (const name of allowed) {
    if (typeof env[name] === "string" && env[name]) result[name] = env[name];
  }
  result.NO_COLOR = "1";
  result.FORCE_COLOR = "0";
  result.CI = "1";
  result.npm_config_audit = "false";
  result.npm_config_fund = "false";
  result.npm_config_update_notifier = "false";
  result.PIP_DISABLE_PIP_VERSION_CHECK = "1";
  result.PYTHONDONTWRITEBYTECODE = "1";
  result.PYTHONIOENCODING = "utf-8";
  result.PYTHONUTF8 = "1";
  return result;
}

export function managedUvLinkMode(env, destination, platform = process.platform) {
  const cache = env.UV_CACHE_DIR?.trim();
  if (platform !== "win32" || !cache || !path.win32.isAbsolute(cache) || !path.win32.isAbsolute(destination)) return "copy";
  const volume = value => path.win32.parse(path.win32.resolve(value)).root.replace("\\\\?\\", "").toLowerCase();
  const cacheVolume = volume(cache);
  // Both the cache and target have already passed the managed-path checks.
  // Use uv's Windows default on the same local volume; cross-drive installs
  // remain copies. This avoids duplicating large wheels on the external disk.
  return /^[a-z]:\\$/u.test(cacheVolume) && cacheVolume === volume(destination) ? "hardlink" : "copy";
}

function appendTail(current, chunk, maximum = MAX_COMMAND_LOG_BYTES) {
  const value = `${current}${String(chunk)}`;
  return Buffer.byteLength(value, "utf8") <= maximum
    ? value
    : Buffer.from(value, "utf8").subarray(-maximum).toString("utf8");
}

export function runManagedSetupCommand(command, args, options) {
  const {
    cwd,
    signal,
    timeoutMs,
    env,
    platform = process.platform,
    spawnImpl = spawn,
    onOutput,
  } = options;
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  // Native workers have a sealed PATH and a bundled Node/npm installation.
  // Resolve the fixed npm recipes through that installation, including the
  // callers that still name npm.cmd, instead of requiring a user PATH shim.
  const npm = /^(?:npm|npm\.cmd)$/u.test(command) ? managedNpmLauncher() : null;
  const executable = runtimeProcessPath(npm?.command ?? command, platform);
  // Node entrypoints (Vite, package-manager CLIs) also receive canonical
  // absolute paths as arguments. Its module loader cannot consume \\?\D:\...
  // there, even after the executable and working directory are normalized.
  const commandArgs = (npm ? [...npm.baseArgs, ...args] : args)
    .map(value => runtimeProcessPath(value, platform));
  // Playwright passes this validated cache path to its Node filesystem helpers.
  // They reject native extended-drive paths even when the CLI path is ordinary.
  const commandEnv = { ...env };
  if (typeof commandEnv.PLAYWRIGHT_BROWSERS_PATH === "string") {
    commandEnv.PLAYWRIGHT_BROWSERS_PATH = runtimeProcessPath(commandEnv.PLAYWRIGHT_BROWSERS_PATH, platform);
  }
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let stdoutIncomplete = false;
    let stderrIncomplete = false;
    let childError;
    let stdout = "";
    let stderr = "";
    const shell = platform === "win32" && /\.(?:cmd|bat)$/iu.test(executable);
    const child = spawnImpl(executable, commandArgs, {
      cwd: runtimeProcessPath(cwd, platform),
      env: commandEnv,
      detached: false,
      windowsHide: true,
      windowsVerbatimArguments: false,
      shell,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on?.("error", () => { stdoutIncomplete = true; });
    child.stderr?.on?.("error", () => { stderrIncomplete = true; });
    child.stdout?.on?.("data", (chunk) => {
      stdout = appendTail(stdout, chunk);
      onOutput?.(String(chunk), "stdout");
    });
    child.stderr?.on?.("data", (chunk) => {
      stderr = appendTail(stderr, chunk);
      onOutput?.(String(chunk), "stderr");
    });
    let forceTimer;
    let rootExited = false;
    child.once("exit", () => { rootExited = true; });
    const terminate = () => {
      if (forceTimer) return;
      // Some installers handle SIGTERM or leave their output pipes with a
      // descendant. Wait for the direct child to be reaped even after timeout.
      forceTimer = setTimeout(() => {
        if (!rootExited) {
          try { child.kill("SIGKILL"); } catch { /* The supervisor retains tree ownership. */ }
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 1_000);
      forceTimer.unref?.();
      try {
        if (!rootExited) child.kill();
      } catch {
        // The Rust job owns the complete tree and applies the forced bound.
      }
    };
    const abort = () => terminate();
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timer.unref?.();
    child.on("error", error => { childError ??= error; });
    child.once("close", (code, exitSignal) => {
      clearTimeout(timer);
      clearTimeout(forceTimer);
      signal.removeEventListener("abort", abort);
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      } else if (childError) {
        reject(childError);
      } else {
        if (stderrIncomplete) stderr = appendTail(stderr, "\nThe setup command's diagnostic stream closed early.");
        if (stdoutIncomplete) stderr = appendTail(stderr, "\nThe setup command's output was incomplete.");
        if (timedOut) stderr = appendTail(stderr, "\nThe setup command exceeded its time limit.");
        // Several installers use stdout as a verification receipt. A truncated
        // receipt or a timed-out child that handled SIGTERM cannot certify setup.
        const successful = code === 0;
        const resultCode = successful && (timedOut || stdoutIncomplete) ? null : code;
        resolve({ code: resultCode, signal: exitSignal, timedOut, stdout, stderr });
      }
    });
    if (signal.aborted) abort();
  });
}

function commandTail(result, lines = 25) {
  return `${result.stdout}\n${result.stderr}`
    .replace(/\x1b\[[0-9;]*m/gu, "")
    .trim()
    .split(/\r?\n/u)
    .filter(Boolean)
    .slice(-lines)
    .join("\n")
    .slice(-MAX_COMMAND_LOG_BYTES);
}

function resolveOnPath(executable, env, platform = process.platform) {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const directories = (env[pathKey] ?? "").split(path.delimiter).filter(Boolean);
  const extensions = platform === "win32"
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${executable}${extension}`);
      const metadata = fs.statSync(candidate, { throwIfNoEntry: false });
      if (metadata?.isFile()) return candidate;
    }
  }
  return null;
}

function candidateRoot(appRoot, env, envName, directory, markers) {
  const configured = typeof env[envName] === "string" && env[envName].trim()
    ? path.resolve(env[envName].trim())
    : null;
  const candidates = configured ? [configured] : [componentPath(appRoot, directory)];
  for (const candidate of candidates) {
    try {
      const root = directPath(candidate, "isDirectory", `${directory} setup root`);
      if (markers.every((marker) => fs.existsSync(path.join(root, ...marker)))) return root;
    } catch {
      // Report one stable missing-clone result below.
    }
  }
  fail(`${directory} was not found in this Breadboard installation.`, 404, "setup_clone_missing");
}

function pythonInVenv(venv, platform = process.platform) {
  const candidate = platform === "win32"
    ? path.join(venv, "Scripts", "python.exe")
    : path.join(venv, "bin", "python");
  return fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() ? candidate : null;
}

function fixedClaudeCommand(context) {
  const executable = context.platform === "win32" ? "claude.exe" : "claude";
  const homes = [...new Set([context.env.USERPROFILE?.trim(), context.env.HOME?.trim()].filter(Boolean))];
  const appData = context.env.APPDATA?.trim();
  const localAppData = context.env.LOCALAPPDATA?.trim();
  const configured = context.env.CLAUDE_CLI_PATH?.trim();
  let managed = null;
  if (context.dataRoot && context.platform === "win32") {
    try {
      managed = path.join(managedPayloadRoot(context.dataRoot, "runtime-v2/toolchains/claude-code", context.env), executable);
    } catch {
      // An unavailable optional storage location doesn't invalidate a user install.
    }
  }
  const candidates = [
    configured ? path.resolve(configured) : null,
    // The Claude Code that Optional components installs. Most people have no
    // other copy, and without this Accounts said Claude Code was not installed.
    managed,
    ...homes.map(home => path.resolve(home, ".local", "bin", executable)),
    ...(context.platform === "win32" ? [] : homes.map(home => path.resolve(home, ".claude", "local", "claude"))),
    appData && context.platform === "win32"
      ? path.join(path.resolve(appData), "SPB_Data", ".local", "bin", executable)
      : null,
    localAppData && context.platform === "win32"
      ? path.join(path.resolve(localAppData), "Programs", "claude", executable)
      : null,
    appData && context.platform === "win32"
      ? path.join(path.resolve(appData), "npm", "claude.cmd")
      : null,
    context.platform === "darwin" ? "/opt/homebrew/bin/claude" : null,
    context.platform !== "win32" ? "/usr/local/bin/claude" : null,
    resolveOnPath("claude", context.env, context.platform),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const canonical = fs.realpathSync.native(candidate);
      if (fs.statSync(canonical).isFile()) return canonical;
    } catch {
      // Try the next fixed, trusted location.
    }
  }
  return null;
}

function claudeAccountEnvironment(env) {
  const allowed = [
    "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC",
    "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH",
    "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "LANG", "LC_ALL",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
    "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_GIT_BASH_PATH",
  ];
  const result = {};
  for (const name of allowed) {
    if (typeof env[name] === "string" && env[name]) result[name] = env[name];
  }
  result.NO_COLOR = "1";
  result.FORCE_COLOR = "0";
  result.CI = "1";
  return result;
}

function boundedClaudeText(value) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 1_024) : null;
}

function claudeStatusResult(value) {
  const payload = isRecord(value) ? value : {};
  const loggedIn = payload.loggedIn === true;
  return {
    installed: true,
    loggedIn,
    authMethod: boundedClaudeText(payload.authMethod),
    email: boundedClaudeText(payload.email),
    subscriptionType: boundedClaudeText(payload.subscriptionType),
    error: loggedIn ? null : "Claude Code is not signed in.",
  };
}

async function claudeAccountOperation(action, context, profile) {
  const command = fixedClaudeCommand(context);
  if (!command) {
    const message = "Claude Code is not installed.";
    if (action === "status" || action === "profiles") {
      return {
        ok: true,
        message,
        detail: JSON.stringify({
          installed: false,
          loggedIn: false,
          authMethod: null,
          email: null,
          subscriptionType: null,
          error: message,
        }),
      };
    }
    return { ok: false, message, detail: "" };
  }
  const root = claudeRoot(context.env);
  const envFor = id => ({
    ...claudeAccountEnvironment(context.env),
    ...(id === "default" && !context.env.CLAUDE_CONFIG_DIR ? {} : { CLAUDE_CONFIG_DIR: profileDir(root, id) }),
  });
  const invoke = (id, args, timeoutMs = CLAUDE_ACCOUNT_TIMEOUT_MS) => runManagedSetupCommand(command, args, {
    cwd: context.dataRoot, env: envFor(id), signal: context.signal, timeoutMs,
    spawnImpl: context.spawnImpl, platform: context.platform,
  });
  const statusFor = async id => {
    const result = await invoke(id, ["auth", "status", "--json"]);
    const status = JSON.parse(result.stdout);
    if (typeof status?.loggedIn !== "boolean") throw new Error("Claude Code returned an invalid account status.");
    return claudeStatusResult(status);
  };
  if (action === "login") {
    await addProfile(root, async id => {
      const result = await invoke(id, ["auth", "login", "--claudeai"], 8 * 60_000);
      if (result.code !== 0) throw new Error("Claude sign-in did not finish. Try adding the account again.");
    }, statusFor);
    return { ok: true, message: "Claude account connected.", detail: "" };
  }
  if (action === "profiles") {
    const status = await statusFor("default");
    const hasStore = fs.existsSync(profileStore(root));
    if (hasStore) {
      rememberProfile(root, "default", status);
      // Re-read every pooled folder, not only the default one: a sign-out or a
      // `/login` to another subscription inside a folder must show up here
      // before Settings offers it as a separate account to switch to.
      const others = profileRows(root).filter(row => row.id !== "default");
      await Promise.all(others.map(async row => {
        try { rememberProfile(root, row.id, await statusFor(row.id)); } catch { /* Keep the last known state. */ }
      }));
    }
    const rows = profileRows(root).filter(row => row.id !== "default" || status.loggedIn)
      .map(row => row.id === "default" ? { ...row, email: status.email } : row);
    return { ok: true, message: "Claude accounts checked.", detail: JSON.stringify({
      ...status, loggedIn: rows.length > 0, accounts: rows,
    }) };
  }
  const id = profile ?? (action === "refresh-usage" ? servingProfile(root) : "default");
  if (!id || (id !== "default" && !profileRows(root).some(row => row.id === id))) {
    throw new Error("That Claude account is unavailable.");
  }
  if (action === "activate") {
    preferProfile(root, id);
    return { ok: true, message: "Preferred Claude account updated.", detail: "" };
  }
  if (action === "refresh-usage") {
    // Let the official CLI renew OAuth and start the session. Safe mode keeps
    // OAuth available while omitting project instructions, hooks and plugins;
    // bare mode disables OAuth. This is one tiny call with no tools or history.
    const result = await runManagedSetupCommand(command, [
      "--print", "--model", "haiku", "--safe-mode",
      "--tools", "", "--strict-mcp-config", "--no-session-persistence",
      "--max-turns", "1", "--max-budget-usd", "0.01",
      "--system-prompt", "Reply OK.", "--output-format", "json", "Reply OK.",
    ], {
      cwd: context.dataRoot,
      env: {
        ...envFor(id),
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8",
        MAX_THINKING_TOKENS: "0",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      signal: context.signal,
      timeoutMs: CLAUDE_ACCOUNT_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
    let payload;
    try { payload = JSON.parse(result.stdout); } catch { /* Return a bounded failure. */ }
    const ok = result.code === 0 && payload?.type === "result" && payload.is_error === false
      && payload.subtype === "success";
    return {
      ok,
      message: ok ? "Claude’s usage session is ready." : "Claude’s usage session could not be refreshed.",
      detail: "",
    };
  }
  const result = await runManagedSetupCommand(
    command,
    action === "status" ? ["auth", "status", "--json"] : ["auth", "logout"],
    {
      cwd: context.dataRoot,
      env: envFor(id),
      signal: context.signal,
      timeoutMs: CLAUDE_ACCOUNT_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    },
  );
  if (action === "logout") {
    if (result.code === 0) rememberProfile(root, id, { loggedIn: false });
    return result.code === 0
      ? { ok: true, message: "Claude Code is signed out.", detail: "" }
      : { ok: false, message: "Claude Code could not sign out.", detail: "" };
  }
  try {
    return {
      ok: true,
      message: "Claude Code account status checked.",
      detail: JSON.stringify(claudeStatusResult(JSON.parse(result.stdout))),
    };
  } catch {
    return {
      ok: true,
      message: "Claude Code did not return a valid account status.",
      detail: JSON.stringify({
        installed: true,
        loggedIn: false,
        authMethod: null,
        email: null,
        subscriptionType: null,
        error: "Claude Code is not signed in.",
      }),
    };
  }
}

function serviceStateRoot(dataRoot, serviceId) {
  const runtimeRoot = path.resolve(dataRoot, "runtime-v2");
  const servicesRoot = path.join(runtimeRoot, "services");
  const serviceRoot = path.join(servicesRoot, serviceId);
  if (!pathWithin(servicesRoot, serviceRoot) || path.dirname(serviceRoot) !== servicesRoot) {
    fail("The managed Python environment path is invalid.", 400, "setup_path_invalid");
  }
  ensureDirectDirectory(runtimeRoot, "The Runtime V2 state root");
  ensureDirectDirectory(servicesRoot, "The Runtime V2 services root");
  ensureDirectDirectory(serviceRoot, `The ${serviceId} service state root`);
  return serviceRoot;
}

function serviceEnvironment(dataRoot, serviceId) {
  return path.join(serviceStateRoot(dataRoot, serviceId), ".venv");
}

function removeEnvironment(dataRoot, serviceId) {
  const target = serviceEnvironment(dataRoot, serviceId);
  const metadata = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!metadata) return false;
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    fail("The managed Python environment is not a direct directory.", 400, "setup_path_indirect");
  }
  fs.rmSync(target, { recursive: true, force: true });
  return true;
}

async function createPythonEnvironment({
  root,
  venv,
  env,
  signal,
  spawnImpl,
  pythonVersion = "3.12",
  requireUv = false,
}) {
  const uv = resolveOnPath("uv", env);
  let uvFailure = null;
  if (uv) {
    const result = await runManagedSetupCommand(
      uv,
      ["venv", "--python", pythonVersion, venv],
      {
        cwd: root,
        env: { ...inheritedToolEnvironment(env), UV_LINK_MODE: managedUvLinkMode(env, venv) },
        signal,
        timeoutMs: VENV_TIMEOUT_MS,
        spawnImpl,
      },
    );
    if (result.code === 0 && pythonInVenv(venv)) return pythonInVenv(venv);
    uvFailure = result;
  }
  if (requireUv) {
    if (uvFailure) {
      return {
        ok: false,
        message: uvFailure.timedOut
          ? "Creating the Python environment did not finish in time."
          : "The Python environment could not be created.",
        detail: commandTail(uvFailure),
      };
    }
    fail(
      "This environment needs uv to select a compatible Python. Install uv, then try again.",
      409,
      "setup_uv_missing",
    );
  }
  const python = resolveOnPath("python", env) ?? resolveOnPath("python3", env);
  if (!python) {
    fail(
      "No supported Python or uv installation was found on this machine.",
      409,
      "setup_python_missing",
    );
  }
  const result = await runManagedSetupCommand(
    python,
    ["-m", "venv", venv],
    {
      cwd: root,
      env: inheritedToolEnvironment(env),
      signal,
      timeoutMs: VENV_TIMEOUT_MS,
      spawnImpl,
    },
  );
  if (result.code !== 0 || !pythonInVenv(venv)) {
    return {
      ok: false,
      message: "The Python environment could not be created.",
      detail: commandTail(result),
    };
  }
  return pythonInVenv(venv);
}

async function installPythonRequirements({
  root,
  python,
  requirementArgs,
  verifyArgs,
  verifyCwd = root,
  verifyEnv = {},
  verifyNeedle = "ok",
  env,
  signal,
  spawnImpl,
  label,
}) {
  const uv = resolveOnPath("uv", env);
  const toolEnv = inheritedToolEnvironment(env);
  const steps = Array.isArray(requirementArgs[0]) ? requirementArgs : [requirementArgs];
  for (const step of steps) {
    const result = uv
      ? await runManagedSetupCommand(
          uv,
          ["pip", "install", "--python", python, ...step],
          {
            cwd: root,
            env: { ...toolEnv, UV_LINK_MODE: managedUvLinkMode(env, python) },
            signal,
            timeoutMs: INSTALL_TIMEOUT_MS,
            spawnImpl,
          },
        )
      : await runManagedSetupCommand(
          python,
          ["-m", "pip", "install", ...step],
          {
            cwd: root,
            env: toolEnv,
            signal,
            timeoutMs: INSTALL_TIMEOUT_MS,
            spawnImpl,
          },
        );
    if (result.code !== 0) {
      return {
        ok: false,
        message: result.timedOut
          ? "The install did not finish in time."
          : `${label} dependencies could not be installed.`,
        detail: commandTail(result),
      };
    }
  }
  const verify = await runManagedSetupCommand(python, verifyArgs, {
    cwd: verifyCwd,
    env: { ...toolEnv, ...verifyEnv },
    signal,
    timeoutMs: VERIFY_TIMEOUT_MS,
    spawnImpl,
  });
  if (verify.code !== 0 || !verify.stdout.includes(verifyNeedle)) {
    return {
      ok: false,
      message: `The install finished but ${label} still does not start.`,
      detail: commandTail(verify),
    };
  }
  return null;
}

async function deerFlowSetup(action, context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "DEER_FLOW_ROOT",
    "deer-flow",
    [["backend", "app", "gateway", "app.py"], ["backend", "pyproject.toml"]],
  );
  const backend = path.join(root, "backend");
  const venv = serviceEnvironment(context.bulkRoot, "deer-flow");
  if (action === "remove") {
    return {
      ok: true,
      message: removeEnvironment(context.dataRoot, "deer-flow")
        ? "Environment removed."
        : "There was no environment to remove.",
      detail: "",
    };
  }
  if (action === "reinstall" && !pythonInVenv(venv)) {
    fail("There is no environment to repair yet. Build it first.", 409, "setup_not_installed");
  }
  const uv = resolveOnPath("uv", context.env);
  if (!uv) {
    fail(
      "DeerFlow's backend is a uv workspace, so building it needs uv. Install uv, then try again.",
      409,
      "setup_uv_missing",
    );
  }
  const result = await runManagedSetupCommand(uv, ["sync", "--frozen", "--all-packages"], {
    cwd: backend,
    env: {
      ...inheritedToolEnvironment(context.env),
      UV_LINK_MODE: managedUvLinkMode(context.env, venv, context.platform),
      UV_PROJECT_ENVIRONMENT: venv,
    },
    signal: context.signal,
    timeoutMs: INSTALL_TIMEOUT_MS,
    spawnImpl: context.spawnImpl,
  });
  const python = pythonInVenv(venv);
  if (result.code !== 0 || !python) {
    return {
      ok: false,
      message: result.timedOut
        ? "The install did not finish in time."
        : "The DeerFlow environment could not be built.",
      detail: commandTail(result),
    };
  }
  const verify = await runManagedSetupCommand(
    python,
    ["-c", "import app.gateway.app, uvicorn; print('ok')"],
    {
      cwd: backend,
      env: { ...inheritedToolEnvironment(context.env), PYTHONPATH: backend },
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
    },
  );
  if (verify.code !== 0 || !verify.stdout.includes("ok")) {
    return {
      ok: false,
      message: "The install finished but the DeerFlow Gateway still does not import.",
      detail: commandTail(verify),
    };
  }
  return { ok: true, message: "DeerFlow is installed and ready.", detail: "" };
}

async function vibeTradingSetup(action, context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "VIBE_TRADING_ROOT",
    "Vibe-Trading",
    [["pyproject.toml"], ["agent", "api_server.py"], ["agent", "src", "agent", "loop.py"]],
  );
  const venv = serviceEnvironment(context.bulkRoot, "vibe-trading");
  if (action === "remove") {
    return {
      ok: true,
      message: removeEnvironment(context.dataRoot, "vibe-trading")
        ? "Environment removed."
        : "There was no environment to remove.",
      detail: "",
    };
  }
  if (action === "reinstall" && !pythonInVenv(venv)) {
    fail("There is no environment to repair yet. Build it first.", 409, "setup_not_installed");
  }
  let python = pythonInVenv(venv);
  if (!python) {
    const created = await createPythonEnvironment({
      root,
      venv,
      env: context.env,
      signal: context.signal,
      spawnImpl: context.spawnImpl,
      pythonVersion: "3.11",
      requireUv: true,
    });
    if (isRecord(created)) return created;
    python = created;
  }
  const agentDirectory = path.join(root, "agent");
  const failed = await installPythonRequirements({
    root,
    python,
    requirementArgs: [
      ["--require-hashes", "-r", "requirements-lock.txt"],
      ["--no-build-isolation", "--no-deps", root],
    ],
    verifyArgs: ["-c", "import api_server, uvicorn; print('ok')"],
    verifyCwd: agentDirectory,
    env: context.env,
    signal: context.signal,
    spawnImpl: context.spawnImpl,
    label: "Vibe Trading",
  });
  return failed ?? { ok: true, message: "Vibe Trading is installed and ready.", detail: "" };
}

async function stockAnalystSetup(action, context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "STOCK_ANALYST_ROOT",
    "daily_stock_analysis",
    [["main.py"], ["server.py"], ["api", "app.py"], ["api", "v1", "endpoints", "agent.py"]],
  );
  const venv = serviceEnvironment(context.bulkRoot, "stock-analyst");
  if (action === "remove") {
    return {
      ok: true,
      message: removeEnvironment(context.dataRoot, "stock-analyst")
        ? "Environment removed."
        : "There was no environment to remove.",
      detail: "",
    };
  }
  if (action === "reinstall" && !pythonInVenv(venv)) {
    fail("There is no environment to repair yet. Build it first.", 409, "setup_not_installed");
  }
  let python = pythonInVenv(venv);
  if (!python) {
    const created = await createPythonEnvironment({
      root,
      venv,
      env: context.env,
      signal: context.signal,
      spawnImpl: context.spawnImpl,
    });
    if (isRecord(created)) return created;
    python = created;
  }
  const state = path.join(context.dataRoot, "runtime-v2", "stock-analyst");
  fs.mkdirSync(path.join(state, "data"), { recursive: true });
  fs.mkdirSync(path.join(state, "logs"), { recursive: true });
  const failed = await installPythonRequirements({
    root,
    python,
    requirementArgs: ["--require-hashes", "-r", "requirements.lock"],
    verifyArgs: ["-c", "import uvicorn, api.app; print('ok')"],
    verifyEnv: {
      ENV_FILE: path.join(state, "probe.env"),
      DATABASE_PATH: path.join(state, "data", "stock_analysis.db"),
      LOG_DIR: path.join(state, "logs"),
    },
    env: context.env,
    signal: context.signal,
    spawnImpl: context.spawnImpl,
    label: "Stock Analyst",
  });
  return failed ?? { ok: true, message: "Stock Analyst is installed and ready.", detail: "" };
}

const LEGAL_RUNTIME_PACKAGES = Object.freeze([
  "openai",
  "pdfplumber",
  "markitdown",
  "openpyxl",
  "pandas",
  "python-docx",
  "python-pptx",
  "docxtpl",
  "lxml",
  "defusedxml",
  "diff-match-patch",
  "pypandoc-binary",
]);

const PYTHON_CLONE_SETUPS = Object.freeze({
  "deep-tutor": Object.freeze({
    envName: "DEEP_TUTOR_ROOT",
    directory: "DeepTutor",
    markers: Object.freeze([
      Object.freeze(["deeptutor", "app", "facade.py"]),
      Object.freeze(["deeptutor_cli", "main.py"]),
      Object.freeze(["pyproject.toml"]),
    ]),
    pythonVersion: "3.12",
    requireUv: true,
    requirementArgs: (root) => [root, "mcp>=1.26.0,<2.0.0"],
    verifyArgs: Object.freeze([
      "-c",
      "import importlib.util as u; from deeptutor.app import DeepTutorApp; print('ok mcp' if u.find_spec('mcp') else 'ok')",
    ]),
    verifyNeedle: "ok mcp",
    installFailure: "The tutor could not be installed.",
    verifyFailure: "The install finished but the tutor or its MCP client still does not import.",
    success: "Deep Tutor is installed and ready.",
  }),
  legal: Object.freeze({
    envName: "HARVEY_LABS_ROOT",
    directory: "harvey-labs",
    markers: Object.freeze([
      Object.freeze(["harness", "agent_loop.py"]),
      Object.freeze(["harness", "tools.py"]),
      Object.freeze(["harness", "system_prompt.md"]),
      Object.freeze(["sandbox", "sandbox.py"]),
    ]),
    pythonVersion: "3.13",
    requireUv: false,
    requirementArgs: () => [...LEGAL_RUNTIME_PACKAGES],
    verifyArgs: Object.freeze([
      "-c",
      [
        "from harness.agent_loop import run_agent",
        "from harness.tools import get_all_tool_definitions",
        "import docx, pptx, openpyxl, pdfplumber, markitdown",
        "print('ok')",
      ].join("\n"),
    ]),
    verifyNeedle: "ok",
    sourceOnPath: true,
    installFailure: "The harness libraries could not be installed.",
    verifyFailure: "The install finished but the harness still does not import.",
    success: "The Legal Agent is installed and ready.",
  }),
  openexecutive: Object.freeze({
    envName: "OPENEXECUTIVE_ROOT",
    directory: "OpenExecutive",
    markers: Object.freeze([
      Object.freeze(["packages", "core", "pyproject.toml"]),
      Object.freeze(["packages", "core", "uv.lock"]),
      Object.freeze([
        "packages",
        "core",
        "openexecutive",
        "orchestrator",
        "executive.py",
      ]),
    ]),
    pythonVersion: "3.12",
    requireUv: true,
    requirementArgs: (root) => [path.join(root, "packages", "core")],
    verifyArgs: Object.freeze([
      "-c",
      "import openexecutive; from openexecutive.orchestrator.executive import Executive; print('ok')",
    ]),
    verifyNeedle: "ok",
    installFailure: "Open Executive could not be installed.",
    verifyFailure: "The install finished but Open Executive still does not import.",
    success: "Open Executive is installed and ready.",
  }),
  shorts: Object.freeze({
    envName: "SHORTS_ROOT",
    directory: "AI-Youtube-Shorts-Generator",
    markers: Object.freeze([
      Object.freeze(["shorts_generator", "pipeline.py"]),
      Object.freeze(["shorts_generator", "local", "clipper.py"]),
      Object.freeze(["main.py"]),
      Object.freeze(["requirements-local.txt"]),
    ]),
    pythonVersion: "3.12",
    requireUv: false,
    // Existing managed clones may predate the source requirements fix.
    // Keep the actual installer compatible with released faster-whisper too.
    requirementArgs: (root) => ["-r", path.join(root, "requirements-local.txt"), "av>=11,<19", "opencv-python>=4.8.0,<5"],
    verifyArgs: Object.freeze([
      "-c",
      "import shorts_generator, yt_dlp, faster_whisper, cv2, openai; assert hasattr(cv2, 'CascadeClassifier'), 'OpenCV 4 face detection is required'; print('ok')",
    ]),
    verifyNeedle: "ok",
    sourceOnPath: true,
    installFailure: "The dependencies could not be installed.",
    verifyFailure: "The install finished but the dependencies still do not import.",
    success:
      "Shorts is ready. The first run also downloads a Whisper model, which takes a few minutes more.",
  }),
  tradingagents: Object.freeze({
    envName: "TRADINGAGENTS_ROOT",
    directory: "tradingagents",
    markers: Object.freeze([
      Object.freeze(["tradingagents", "graph", "trading_graph.py"]),
      Object.freeze(["tradingagents", "default_config.py"]),
      Object.freeze(["pyproject.toml"]),
    ]),
    pythonVersion: "3.12",
    requireUv: false,
    requirementArgs: (root) => [root],
    verifyArgs: Object.freeze(["-c", "import tradingagents; print('ok')"]),
    verifyNeedle: "ok",
    installFailure: "The framework could not be installed.",
    verifyFailure: "The install finished but the package still does not import.",
    success: "TradingAgents is installed and ready.",
  }),
});

async function managedPythonCloneSetup(operation, action, context) {
  const spec = PYTHON_CLONE_SETUPS[operation];
  if (!spec) fail("The managed Python setup is unavailable.");
  const root = candidateRoot(
    context.appRoot,
    context.env,
    spec.envName,
    spec.directory,
    spec.markers,
  );
  const venv = serviceEnvironment(context.bulkRoot, operation);
  if (action === "remove") {
    return {
      ok: true,
      message: removeEnvironment(context.dataRoot, operation)
        ? "Environment removed."
        : "There was no environment to remove.",
      detail: "",
    };
  }
  if (action === "reinstall" && !pythonInVenv(venv)) {
    fail("There is no environment to repair yet. Build it first.", 409, "setup_not_installed");
  }

  let python = pythonInVenv(venv);
  const uv = resolveOnPath("uv", context.env, context.platform);
  if (spec.uvSync && uv) {
    const result = await runManagedSetupCommand(
      uv,
      ["sync", "--frozen", "--python", spec.pythonVersion],
      {
        cwd: root,
        env: {
          ...inheritedToolEnvironment(context.env),
          UV_LINK_MODE: managedUvLinkMode(context.env, venv, context.platform),
          UV_PROJECT_ENVIRONMENT: venv,
        },
        signal: context.signal,
        timeoutMs: INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    python = pythonInVenv(venv);
    if (result.code !== 0 || !python) {
      return {
        ok: false,
        message: result.timedOut
          ? "The install did not finish in time."
          : "uv could not install the project's pinned dependencies.",
        detail: commandTail(result),
      };
    }
  } else {
    if (!python) {
      const created = await createPythonEnvironment({
        root,
        venv,
        env: context.env,
        signal: context.signal,
        spawnImpl: context.spawnImpl,
        pythonVersion: spec.pythonVersion,
        requireUv: spec.requireUv,
      });
      if (isRecord(created)) return created;
      python = created;
    }
    const failed = await installPythonRequirements({
      root,
      python,
      requirementArgs: spec.requirementArgs(root),
      verifyArgs: spec.verifyArgs,
      verifyEnv: spec.sourceOnPath ? { PYTHONPATH: root } : {},
      verifyNeedle: spec.verifyNeedle,
      env: context.env,
      signal: context.signal,
      spawnImpl: context.spawnImpl,
      label: operation,
    });
    if (failed) {
      if (failed.message.includes("dependencies could not be installed")) {
        failed.message = spec.installFailure;
      } else if (failed.message.includes("still does not start")) {
        failed.message = spec.verifyFailure;
      }
      return failed;
    }
    return { ok: true, message: spec.success, detail: "" };
  }

  const verify = await runManagedSetupCommand(python, spec.verifyArgs, {
    cwd: root,
    env: {
      ...inheritedToolEnvironment(context.env),
      ...(spec.sourceOnPath ? { PYTHONPATH: root } : {}),
    },
    signal: context.signal,
    timeoutMs: VERIFY_TIMEOUT_MS,
    spawnImpl: context.spawnImpl,
    platform: context.platform,
  });
  if (verify.code !== 0 || !verify.stdout.includes(spec.verifyNeedle)) {
    return { ok: false, message: spec.verifyFailure, detail: commandTail(verify) };
  }
  return { ok: true, message: spec.success, detail: "" };
}

const MONEY_PRINTER_RUNTIME_MARKERS = Object.freeze([
  Object.freeze(["app", "asgi.py"]),
  Object.freeze(["app", "services", "task.py"]),
  Object.freeze(["config.example.toml"]),
  Object.freeze(["requirements.txt"]),
  Object.freeze(["pyproject.toml"]),
  Object.freeze(["uv.lock"]),
]);

function moneyPrinterSource(context) {
  return candidateRoot(
    context.appRoot,
    {},
    "MONEY_PRINTER_ROOT",
    "MoneyPrinterTurbo",
    MONEY_PRINTER_RUNTIME_MARKERS,
  );
}

function moneyPrinterRuntimeRoot(context) {
  const destination = path.join(
    context.dataRoot,
    "runtime-v2",
    "toolchains",
    "money-printer",
  );
  if (!pathWithin(context.dataRoot, destination)) {
    fail("The MoneyPrinter runtime escaped Runtime data.");
  }
  return destination;
}

function verifyMoneyPrinterRuntime(root) {
  const runtime = directPath(root, "isDirectory", "The MoneyPrinter runtime");
  for (const marker of MONEY_PRINTER_RUNTIME_MARKERS) {
    directPath(
      path.join(runtime, ...marker),
      "isFile",
      `The MoneyPrinter ${marker.join("/")} source`,
    );
  }
  return runtime;
}

function ensureMoneyPrinterRuntime(context) {
  const destination = moneyPrinterRuntimeRoot(context);
  restoreInterruptedInstall(destination);
  if (fs.lstatSync(destination, { throwIfNoEntry: false })) {
    return verifyMoneyPrinterRuntime(destination);
  }
  const source = moneyPrinterSource(context);
  const staging = path.join(
    path.dirname(destination),
    `.money-printer-stage-${crypto.randomUUID()}`,
  );
  if (!pathWithin(context.dataRoot, staging)) {
    fail("The MoneyPrinter staging root escaped Runtime data.");
  }
  fs.mkdirSync(path.dirname(staging), { recursive: true });
  try {
    copyFilteredDirectTree(
      source,
      staging,
      {
        bytes: 0,
        files: 0,
        maximumBytes: 512 * 1024 * 1024,
        maximumFiles: 40_000,
      },
      new Set([".git", ".venv", ".runtime", "__pycache__", "node_modules", "storage", "config.toml"]),
      "The MoneyPrinter runtime source",
    );
    const config = path.join(source, "config.toml");
    if (fs.lstatSync(config, { throwIfNoEntry: false })) {
      copyDirectTree(
        config,
        path.join(staging, "config.toml"),
        { bytes: 0, files: 0, maximumBytes: 2 * 1024 * 1024, maximumFiles: 1 },
        "The MoneyPrinter user config",
      );
    }
    const storage = path.join(source, "storage");
    if (fs.lstatSync(storage, { throwIfNoEntry: false })) {
      copyDirectTree(
        storage,
        path.join(staging, "storage"),
        { bytes: 0, files: 0, maximumBytes: 20 * 1024 * 1024 * 1024, maximumFiles: 100_000 },
        "The MoneyPrinter user storage",
      );
    }
    verifyMoneyPrinterRuntime(staging);
    replaceDirectDirectory(staging, destination, "The MoneyPrinter runtime");
    return verifyMoneyPrinterRuntime(destination);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function moneyPrinterSetup(action, context) {
  const venv = serviceEnvironment(context.bulkRoot, "money-printer");
  if (action === "remove") {
    return {
      ok: true,
      message: removeEnvironment(context.dataRoot, "money-printer")
        ? "Environment removed."
        : "There was no environment to remove.",
      detail: "",
    };
  }
  if (action === "reinstall" && !pythonInVenv(venv, context.platform)) {
    fail("There is no environment to repair yet. Build it first.", 409, "setup_not_installed");
  }
  const root = ensureMoneyPrinterRuntime(context);
  // This clone holds user config and generated media, so keep it in place.
  // Repair must nevertheless pick up the bundled dependency fixes; otherwise
  // uv --frozen silently reinstalls the obsolete speech protocol forever.
  const source = moneyPrinterSource(context);
  const manifests = ["requirements.txt", "pyproject.toml", "uv.lock"].map(name => {
    const from = directPath(path.join(source, name), "isFile", "The bundled MoneyPrinter manifest");
    const to = directPath(path.join(root, name), "isFile", "The managed MoneyPrinter manifest");
    if (fs.statSync(from).size > 4 * 1024 * 1024) fail("The MoneyPrinter dependency manifest is too large.");
    return { to, before: fs.readFileSync(to), after: fs.readFileSync(from) };
  }).filter(file => !file.before.equals(file.after));
  const changed = [];
  try {
    for (const file of manifests) {
      changed.push(file);
      fs.writeFileSync(file.to, file.after);
    }
  } catch (error) {
    for (const file of changed.reverse()) fs.writeFileSync(file.to, file.before);
    throw error;
  }
  let python = pythonInVenv(venv, context.platform);
  const uv = resolveOnPath("uv", context.env, context.platform);
  if (uv) {
    const installed = await runManagedSetupCommand(
      uv,
      ["sync", "--frozen", "--python", "3.12"],
      {
        cwd: root,
        env: {
          ...inheritedToolEnvironment(context.env),
          UV_LINK_MODE: managedUvLinkMode(context.env, venv, context.platform),
          UV_PROJECT_ENVIRONMENT: venv,
        },
        signal: context.signal,
        timeoutMs: LARGE_PYTHON_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    python = pythonInVenv(venv, context.platform);
    if (installed.code !== 0 || !python) {
      return {
        ok: false,
        message: installed.timedOut
          ? "The install did not finish in time."
          : "uv could not install MoneyPrinter's pinned dependencies.",
        detail: commandTail(installed),
      };
    }
  } else {
    if (!python) {
      const created = await createPythonEnvironment({
        root,
        venv,
        env: context.env,
        signal: context.signal,
        spawnImpl: context.spawnImpl,
        pythonVersion: "3.12",
      });
      if (isRecord(created)) return created;
      python = created;
    }
    const failed = await installPythonRequirements({
      root,
      python,
      requirementArgs: ["-r", path.join(root, "requirements.txt")],
      verifyArgs: ["-c", "import app.asgi, uvicorn; print('ok')"],
      verifyEnv: { PYTHONPATH: root },
      env: context.env,
      signal: context.signal,
      spawnImpl: context.spawnImpl,
      label: "MoneyPrinter",
    });
    if (failed) return failed;
    return { ok: true, message: "MoneyPrinter is installed and ready.", detail: "" };
  }
  const verify = await runManagedSetupCommand(
    python,
    ["-c", "import app.asgi, uvicorn; print('ok')"],
    {
      cwd: root,
      env: { ...inheritedToolEnvironment(context.env), PYTHONPATH: root },
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    },
  );
  return verify.code === 0 && verify.stdout.includes("ok")
    ? { ok: true, message: "MoneyPrinter is installed and ready.", detail: "" }
    : {
        ok: false,
        message: "The install finished but the API server still does not import.",
        detail: commandTail(verify),
      };
}

async function matraixSetup(context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "MATRAIX_ROOT",
    "MatrAIx-Persona-8B",
    [
      ["environment", "runtime", "harbor"],
      ["src", "matraix", "cli.py"],
      ["pyproject.toml"],
      ["packages", "playground", "pyproject.toml"],
    ],
  );
  const bridge = directPath(
    path.join(context.appRoot, "scripts", "matraix-bridge.py"),
    "isFile",
    "The MatrAIx bridge",
  );
  if (!resolveOnPath("uv", context.env, context.platform)) {
    fail(
      "uv is required to build MatrAIx's environment (it pins Python 3.12). Install uv, then try again.",
      409,
      "setup_uv_missing",
    );
  }
  const venv = serviceEnvironment(context.bulkRoot, "matraix");
  let python = pythonInVenv(venv, context.platform);
  if (!python) {
    const created = await createPythonEnvironment({
      root,
      venv,
      env: context.env,
      signal: context.signal,
      spawnImpl: context.spawnImpl,
      pythonVersion: "3.12",
      requireUv: true,
    });
    if (isRecord(created)) return created;
    python = created;
  }
  const failed = await installPythonRequirements({
    root,
    python,
    requirementArgs: [root, path.join(root, "packages", "playground")],
    verifyArgs: [bridge, "--root", root, "--check"],
    verifyNeedle: "check.ok",
    env: context.env,
    signal: context.signal,
    spawnImpl: context.spawnImpl,
    label: "MatrAIx",
  });
  if (failed) {
    if (failed.message.includes("dependencies could not be installed")) {
      failed.message = "MatrAIx's environment could not be installed.";
    }
    return failed;
  }
  return { ok: true, message: "MatrAIx is ready.", detail: "" };
}

async function subsaiSetup(action, context) {
  if (action === "remove-subtitles") return removeManagedEnvironments(context, "subsai");
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "SUBSAI_ROOT",
    "subsai",
    [
      ["src", "subsai", "cli.py"],
      ["src", "subsai", "configs.py"],
      ["pyproject.toml"],
    ],
  );
  const uv = resolveOnPath("uv", context.env, context.platform);
  if (!uv) {
    fail(
      "uv was not found, and it is what builds this environment. Install uv and try again.",
      409,
      "setup_uv_missing",
    );
  }
  const venv = serviceEnvironment(context.bulkRoot, "subsai");
  let python = pythonInVenv(venv, context.platform);
  if (!python) {
    const created = await createPythonEnvironment({
      root,
      venv,
      env: context.env,
      signal: context.signal,
      spawnImpl: context.spawnImpl,
      pythonVersion: "3.11",
      requireUv: true,
    });
    if (isRecord(created)) return created;
    python = created;
  }
  const toolEnvironment = {
    ...inheritedToolEnvironment(context.env),
    UV_LINK_MODE: managedUvLinkMode(context.env, venv, context.platform),
  };
  const dependencies = await runManagedSetupCommand(
    uv,
    [
      "pip", "install",
      "--python", python,
      "--index-strategy", "unsafe-best-match",
      "--extra-index-url", "https://download.pytorch.org/whl/cpu",
      "torch==2.2.0",
      "numpy<2",
      "faster-whisper",
      "pysubs2~=1.6.0",
      "ffsubsync~=0.4.24",
      "dl_translate==0.3.0",
      "ffmpeg-python>=0.2.0",
      "tqdm",
    ],
    {
      cwd: root,
      env: toolEnvironment,
      signal: context.signal,
      timeoutMs: LARGE_PYTHON_INSTALL_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    },
  );
  if (dependencies.code !== 0) {
    return {
      ok: false,
      message: dependencies.timedOut
        ? "The subtitle install did not finish in time."
        : "The subtitle engine could not be installed.",
      detail: commandTail(dependencies),
    };
  }
  const ownPackage = await runManagedSetupCommand(
    uv,
    ["pip", "install", "--python", python, "--no-deps", root],
    {
      cwd: root,
      env: toolEnvironment,
      signal: context.signal,
      timeoutMs: INSTALL_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    },
  );
  if (ownPackage.code !== 0) {
    return {
      ok: false,
      message: "subsai itself could not be installed into the environment.",
      detail: commandTail(ownPackage),
    };
  }
  const verified = await runManagedSetupCommand(
    python,
    ["-c", "import subsai, faster_whisper, torch; print('ok')"],
    {
      cwd: root,
      env: inheritedToolEnvironment(context.env),
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    },
  );
  if (verified.code !== 0 || !verified.stdout.includes("ok")) {
    return {
      ok: false,
      message: "The subtitle install finished but its runtime still does not import.",
      detail: commandTail(verified),
    };
  }
  fs.writeFileSync(
    path.join(venv, "breadboard-models.json"),
    `${JSON.stringify(["guillaumekln/faster-whisper"], null, 2)}\n`,
    { flag: "w", mode: 0o600 },
  );
  return {
    ok: true,
    message: "Subtitles are ready. The first run also downloads the speech model.",
    detail: "",
  };
}

async function boltSlidesSetup(context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "BOLT_SLIDES_ROOT",
    "bolt-slides",
    [
      ["package.json"],
      ["package-lock.json"],
      ["index.html"],
      ["src", "deck", "Deck.tsx"],
      ["src", "styles", "tokens.css"],
    ],
  );
  const destination = path.join(
    context.bulkRoot,
    "runtime-v2",
    "toolchains",
    "bolt-slides",
  );
  const staging = path.join(
    context.bulkRoot,
    "runtime-v2",
    "toolchains",
    `.bolt-slides-stage-${crypto.randomUUID()}`,
  );
  if (!pathWithin(context.bulkRoot, destination) || !pathWithin(context.bulkRoot, staging)) {
    fail("The Bolt Slides toolchain escaped Runtime data.");
  }
  fs.mkdirSync(path.dirname(staging), { recursive: true });
  fs.mkdirSync(staging);
  try {
    const state = { bytes: 0, files: 0, maximumBytes: 2 * 1024 * 1024, maximumFiles: 2 };
    for (const name of ["package.json", "package-lock.json"]) {
      copyDirectTree(
        path.join(root, name),
        path.join(staging, name),
        state,
        "The Bolt Slides package closure",
      );
    }
    const npm = context.platform === "win32" ? "npm.cmd" : "npm";
    const installed = await runManagedSetupCommand(
      npm,
      ["ci", "--no-audit", "--no-fund", "--loglevel", "error"],
      {
        cwd: staging,
        env: inheritedToolEnvironment(context.env),
        signal: context.signal,
        timeoutMs: NPM_TOOL_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    const requiredPackages = [
      "vite",
      "react",
      "react-dom",
      "framer-motion",
      "@vitejs/plugin-react",
    ];
    const missing = requiredPackages.filter((name) => {
      const manifest = path.join(staging, "node_modules", ...name.split("/"), "package.json");
      const metadata = fs.lstatSync(manifest, { throwIfNoEntry: false });
      return !metadata?.isFile() || metadata.isSymbolicLink();
    });
    const vite = path.join(staging, "node_modules", "vite", "bin", "vite.js");
    if (installed.code !== 0 || missing.length || !fs.statSync(vite, { throwIfNoEntry: false })?.isFile()) {
      return {
        ok: false,
        message: "Bolt Slides' dependencies could not be installed.",
        detail: missing.length ? `Missing: ${missing.join(", ")}` : commandTail(installed),
      };
    }
    const verified = await runManagedSetupCommand(process.execPath, [vite, "--version"], {
      cwd: staging,
      env: inheritedToolEnvironment(context.env),
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
    if (verified.code !== 0) {
      return {
        ok: false,
        message: "Bolt Slides' dependencies were installed but Vite did not start.",
        detail: commandTail(verified),
      };
    }
    replaceDirectDirectory(staging, destination, "The Bolt Slides toolchain");
    return { ok: true, message: "Bolt Slides is ready.", detail: "" };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function wardrobeSetup(context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "WARDROBE_ROOT",
    "wardrobe",
    [
      ["package.json"],
      ["package-lock.json"],
      ["index.html"],
      ["vite.config.mjs"],
      ["scripts", "import-job-api.mjs"],
      ["src"],
      ["public"],
    ],
  );
  const toolchainsRoot = path.join(context.bulkRoot, "runtime-v2", "toolchains");
  const destination = path.join(toolchainsRoot, "wardrobe");
  const staging = path.join(toolchainsRoot, `.wardrobe-stage-${crypto.randomUUID()}`);
  if (!pathWithin(context.bulkRoot, destination) || !pathWithin(context.bulkRoot, staging)) {
    fail("The Wardrobe runtime escaped Runtime data.");
  }
  fs.mkdirSync(toolchainsRoot, { recursive: true });
  fs.mkdirSync(staging);
  try {
    const state = { bytes: 0, files: 0, maximumBytes: 128 * 1024 * 1024, maximumFiles: 20_000 };
    for (const relative of [
      "package.json",
      "package-lock.json",
      "index.html",
      "vite.config.mjs",
      "scripts",
      "src",
      "public",
    ]) {
      copyDirectTree(
        path.join(root, relative),
        path.join(staging, relative),
        state,
        "The Wardrobe runtime source",
      );
    }
    const npm = context.platform === "win32" ? "npm.cmd" : "npm";
    const installed = await runManagedSetupCommand(
      npm,
      ["ci", "--no-audit", "--no-fund", "--loglevel", "error"],
      {
        cwd: staging,
        env: inheritedToolEnvironment(context.env),
        signal: context.signal,
        timeoutMs: NPM_TOOL_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    const vite = path.join(staging, "node_modules", "vite", "bin", "vite.js");
    const sharp = path.join(staging, "node_modules", "sharp", "package.json");
    if (
      installed.code !== 0 ||
      !fs.statSync(vite, { throwIfNoEntry: false })?.isFile() ||
      !fs.statSync(sharp, { throwIfNoEntry: false })?.isFile()
    ) {
      return {
        ok: false,
        message: "Wardrobe could not be installed.",
        detail: commandTail(installed),
      };
    }
    const verified = await runManagedSetupCommand(process.execPath, [vite, "--version"], {
      cwd: staging,
      env: inheritedToolEnvironment(context.env),
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
    if (verified.code !== 0) {
      return {
        ok: false,
        message: "Wardrobe was installed but Vite did not start.",
        detail: commandTail(verified),
      };
    }
    replaceDirectDirectory(staging, destination, "The Wardrobe runtime");
    return { ok: true, message: "Wardrobe's dependencies are installed.", detail: "" };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

const CAREER_OPS_SCAFFOLD = Object.freeze([
  Object.freeze({ target: "config/profile.yml", template: "config/profile.example.yml" }),
  Object.freeze({ target: "modes/_profile.md", template: "modes/_profile.template.md" }),
  Object.freeze({ target: "modes/_custom.md", template: "modes/_custom.template.md" }),
  Object.freeze({ target: "modes/_brief.md", template: "modes/_brief.template.md" }),
  Object.freeze({ target: "cv.md", template: "examples/cv-example.md" }),
  Object.freeze({ target: "portals.yml", template: "templates/portals.example.yml" }),
]);

const CAREER_OPS_DURABLE_PATHS = Object.freeze([
  "config/profile.yml",
  "modes/_profile.md",
  "modes/_custom.md",
  "modes/_brief.md",
  "cv.md",
  "portals.yml",
  "data",
  "reports",
  "output",
]);

function careerOpsSource(context) {
  return candidateRoot(
    context.appRoot,
    context.env,
    "CAREER_OPS_ROOT",
    "career-ops",
    [
      ["doctor.mjs"],
      ["package.json"],
      ["package-lock.json"],
      ["modes"],
      [".agents", "skills", "career-ops", "SKILL.md"],
    ],
  );
}

function careerOpsRuntimeRoot(context) {
  const destination = path.join(
    context.dataRoot,
    "runtime-v2",
    "toolchains",
    "career-ops",
  );
  if (!pathWithin(context.dataRoot, destination)) {
    fail("The Career Ops runtime escaped Runtime data.");
  }
  return destination;
}

function copyCareerOpsSource(source, staging) {
  const state = {
    bytes: 0,
    files: 0,
    maximumBytes: 256 * 1024 * 1024,
    maximumFiles: 30_000,
  };
  copyFilteredDirectTree(
    source,
    staging,
    state,
    new Set([".git", "node_modules", ".runtime"]),
    "The Career Ops source",
  );
}

function overlayCareerOpsState(existing, staging) {
  const metadata = fs.lstatSync(existing, { throwIfNoEntry: false });
  if (!metadata) return;
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    fail("The Career Ops runtime is indirect.");
  }
  const state = {
    bytes: 0,
    files: 0,
    maximumBytes: 512 * 1024 * 1024,
    maximumFiles: 50_000,
  };
  for (const relative of CAREER_OPS_DURABLE_PATHS) {
    const source = path.join(existing, ...relative.split("/"));
    const sourceMetadata = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!sourceMetadata) continue;
    const destination = path.join(staging, ...relative.split("/"));
    fs.rmSync(destination, { recursive: true, force: true });
    copyDirectTree(source, destination, state, "Career Ops user state");
  }
}

function stageCareerOpsRuntime(context) {
  const source = careerOpsSource(context);
  const destination = careerOpsRuntimeRoot(context);
  const staging = path.join(
    path.dirname(destination),
    `.career-ops-stage-${crypto.randomUUID()}`,
  );
  if (!pathWithin(context.dataRoot, staging)) {
    fail("The Career Ops staging root escaped Runtime data.");
  }
  fs.mkdirSync(path.dirname(staging), { recursive: true });
  copyCareerOpsSource(source, staging);
  overlayCareerOpsState(destination, staging);
  return { destination, staging };
}

async function careerOpsSetup(action, context) {
  const destination = careerOpsRuntimeRoot(context);
  restoreInterruptedInstall(destination);
  if (action === "browsers") {
    const runtime = directPath(destination, "isDirectory", "The Career Ops runtime");
    const playwright = directPath(
      path.join(runtime, "node_modules", "playwright", "cli.js"),
      "isFile",
      "The Career Ops Playwright launcher",
    );
    const browserRoot = path.join(
      context.bulkRoot,
      "runtime-v2",
      "toolchains",
      "career-ops-browsers",
    );
    if (!pathWithin(context.bulkRoot, browserRoot)) {
      fail("The Career Ops browser cache escaped Runtime data.");
    }
    fs.mkdirSync(browserRoot, { recursive: true });
    const installed = await runManagedSetupCommand(
      process.execPath,
      [playwright, "install", "chromium"],
      {
        cwd: runtime,
        env: {
          ...inheritedToolEnvironment(context.env),
          PLAYWRIGHT_BROWSERS_PATH: browserRoot,
        },
        signal: context.signal,
        timeoutMs: NPM_TOOL_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    const browserReady = installed.code === 0 && fs.readdirSync(browserRoot)
      .some((name) => name.toLowerCase().startsWith("chromium"));
    return browserReady
      ? {
          ok: true,
          message: "The scanning browser is installed. Portal scans and URL extraction work now.",
          detail: "",
        }
      : {
          ok: false,
          message: "The browser install did not finish. The output below says why.",
          detail: commandTail(installed),
        };
  }

  if (action === "scaffold") {
    if (!fs.existsSync(destination)) {
      const staged = stageCareerOpsRuntime(context);
      try {
        replaceDirectDirectory(staged.staging, staged.destination, "The Career Ops runtime");
      } finally {
        fs.rmSync(staged.staging, { recursive: true, force: true });
      }
    }
    const runtime = directPath(destination, "isDirectory", "The Career Ops runtime");
    const created = [];
    const skipped = [];
    for (const entry of CAREER_OPS_SCAFFOLD) {
      const target = path.join(runtime, ...entry.target.split("/"));
      const template = directPath(
        path.join(runtime, ...entry.template.split("/")),
        "isFile",
        `The ${entry.target} template`,
      );
      if (!pathWithin(runtime, target)) fail("A Career Ops scaffold path escaped its runtime.");
      if (fs.existsSync(target)) {
        skipped.push(entry.target);
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(template, target, fs.constants.COPYFILE_EXCL);
      created.push(entry.target);
    }
    return {
      ok: true,
      message: created.length
        ? `Created ${created.join(", ")}. They are starting points — replace the example CV and profile with the user's own.`
        : "Every candidate file already exists; nothing was overwritten.",
      detail: skipped.length ? `Left alone: ${skipped.join(", ")}` : "",
    };
  }

  const staged = stageCareerOpsRuntime(context);
  try {
    const npm = context.platform === "win32" ? "npm.cmd" : "npm";
    const installed = await runManagedSetupCommand(
      npm,
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel", "error"],
      {
        cwd: staged.staging,
        env: inheritedToolEnvironment(context.env),
        signal: context.signal,
        timeoutMs: NPM_TOOL_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    const yaml = path.join(staged.staging, "node_modules", "js-yaml", "package.json");
    if (installed.code !== 0 || !fs.statSync(yaml, { throwIfNoEntry: false })?.isFile()) {
      return {
        ok: false,
        message: "The dependency install did not finish. The output below says why.",
        detail: commandTail(installed),
      };
    }
    replaceDirectDirectory(staged.staging, staged.destination, "The Career Ops runtime");
    return { ok: true, message: "career-ops's dependencies are installed.", detail: "" };
  } finally {
    fs.rmSync(staged.staging, { recursive: true, force: true });
  }
}

const OPENMONTAGE_RUNTIME_MARKERS = Object.freeze([
  Object.freeze(["AGENT_GUIDE.md"]),
  Object.freeze(["requirements.txt"]),
  Object.freeze(["tools", "tool_registry.py"]),
  Object.freeze(["remotion-composer", "package.json"]),
  Object.freeze(["remotion-composer", "package-lock.json"]),
]);

function openMontageSource(context) {
  return candidateRoot(
    context.appRoot,
    {},
    "OPENMONTAGE_ROOT",
    "OpenMontage",
    OPENMONTAGE_RUNTIME_MARKERS,
  );
}

function openMontageRuntimeRoot(context) {
  const destination = path.join(
    context.bulkRoot,
    "runtime-v2",
    "toolchains",
    "openmontage",
  );
  if (!pathWithin(context.bulkRoot, destination)) {
    fail("The OpenMontage runtime escaped Runtime data.");
  }
  return destination;
}

function verifyOpenMontageRuntime(root) {
  const runtime = directPath(root, "isDirectory", "The OpenMontage runtime");
  for (const marker of OPENMONTAGE_RUNTIME_MARKERS) {
    directPath(
      path.join(runtime, ...marker),
      "isFile",
      `The OpenMontage ${marker.join("/")} source`,
    );
  }
  return runtime;
}

function ensureOpenMontageRuntime(context) {
  const destination = openMontageRuntimeRoot(context);
  const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (existing) {
    const root = verifyOpenMontageRuntime(destination);
    const source = openMontageSource(context);
    // Refresh only these bundled instructions and command-launch repair during exclusive setup.
    // User projects, settings and the installed renderer stay in place.
    const updates = [
      "pipeline_defs/direct-animation.yaml",
      "skills/pipelines/direct-animation/idea-director.md",
      "skills/pipelines/direct-animation/compose-director.md",
      "tools/base_tool.py",
    ].map(relative => {
      const parts = relative.split("/");
      const from = directPath(path.join(source, ...parts), "isFile", "The bundled direct-animation source");
      if (fs.statSync(from).size > 128 * 1024) fail("The direct-animation source is too large.");
      let parent = root;
      for (const part of parts.slice(0, -1)) {
        parent = path.join(parent, part);
        ensureDirectDirectory(parent, "The managed direct-animation directory");
      }
      const to = path.join(root, ...parts);
      const exists = fs.lstatSync(to, { throwIfNoEntry: false });
      if (exists) directPath(to, "isFile", "The managed direct-animation source");
      return {to, before: exists ? fs.readFileSync(to) : null, after: fs.readFileSync(from)};
    }).filter(file => !file.before?.equals(file.after));
    const changed = [];
    try {
      for (const file of updates) { changed.push(file); fs.writeFileSync(file.to, file.after); }
    } catch (error) {
      for (const file of changed.reverse()) {
        if (file.before) fs.writeFileSync(file.to, file.before);
        else fs.rmSync(file.to, {force: true});
      }
      throw error;
    }
    return root;
  }

  const source = openMontageSource(context);
  const staging = path.join(
    path.dirname(destination),
    `.openmontage-stage-${crypto.randomUUID()}`,
  );
  if (!pathWithin(context.bulkRoot, staging)) {
    fail("The OpenMontage staging root escaped Runtime data.");
  }
  fs.mkdirSync(path.dirname(staging), { recursive: true });
  try {
    copyFilteredDirectTree(
      source,
      staging,
      {
        bytes: 0,
        files: 0,
        maximumBytes: 512 * 1024 * 1024,
        maximumFiles: 40_000,
      },
      new Set([".git", ".venv", ".runtime", ".cache", "__pycache__", "node_modules", "projects"]),
      "The OpenMontage runtime source",
    );
    verifyOpenMontageRuntime(staging);
    replaceDirectDirectory(staging, destination, "The OpenMontage runtime");
    return verifyOpenMontageRuntime(destination);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function openMontageSetup(action, context) {
  const root = ensureOpenMontageRuntime(context);
  if (action === "install-remotion") {
    const composer = directPath(
      path.join(root, "remotion-composer"),
      "isDirectory",
      "The OpenMontage Remotion source",
    );
    const npm = context.platform === "win32" ? "npm.cmd" : "npm";
    const installed = await runManagedSetupCommand(
      npm,
      ["ci", "--no-audit", "--no-fund", "--loglevel", "error"],
      {
        cwd: composer,
        env: inheritedToolEnvironment(context.env),
        signal: context.signal,
        timeoutMs: NPM_TOOL_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    const remotion = fs.lstatSync(
      path.join(composer, "node_modules", "remotion", "package.json"),
      { throwIfNoEntry: false },
    );
    if (installed.code !== 0 || !remotion?.isFile() || remotion.isSymbolicLink()) {
      return {
        ok: false,
        message: "Remotion could not be installed.",
        detail: commandTail(installed),
      };
    }
    return { ok: true, message: "Installed the Remotion composition runtime.", detail: "" };
  }

  const venv = serviceEnvironment(context.bulkRoot, "openmontage");
  let python = pythonInVenv(venv, context.platform);
  if (!python) {
    const created = await createPythonEnvironment({
      root,
      venv,
      env: context.env,
      signal: context.signal,
      spawnImpl: context.spawnImpl,
    });
    if (isRecord(created)) return created;
    python = created;
  }
  const failed = await installPythonRequirements({
    root,
    python,
    requirementArgs: ["-r", path.join(root, "requirements.txt")],
    verifyArgs: [
      "-c",
      "import yaml, pydantic, jsonschema, dotenv, PIL, numpy, requests; print('ok')",
    ],
    env: context.env,
    signal: context.signal,
    spawnImpl: context.spawnImpl,
    label: "OpenMontage",
  });
  if (failed) return failed;
  fs.writeFileSync(
    path.join(venv, "breadboard-runtime.json"),
    `${JSON.stringify({ ready: true }, null, 2)}\n`,
    { flag: "w", mode: 0o600 },
  );
  return { ok: true, message: "Installed OpenMontage's Python dependencies.", detail: "" };
}

async function createResource2SkillEnvironment(context, root, venv) {
  const uv = resolveOnPath("uv", context.env, context.platform);
  let result;
  if (uv) {
    result = await runManagedSetupCommand(uv, ["venv", "--python", "3.11", venv], {
      cwd: root,
      env: { ...inheritedToolEnvironment(context.env), UV_LINK_MODE: managedUvLinkMode(context.env, venv, context.platform) },
      signal: context.signal,
      timeoutMs: VENV_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
  } else if (context.platform === "win32") {
    const launcher = resolveOnPath("py", context.env, context.platform);
    if (!launcher) {
      fail("Python 3.11 is required. Install it or install uv, then retry.", 409, "setup_python_missing");
    }
    result = await runManagedSetupCommand(
      launcher,
      ["-3.11", "-m", "venv", venv],
      {
        cwd: root,
        env: inheritedToolEnvironment(context.env),
        signal: context.signal,
        timeoutMs: VENV_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
  } else {
    const launcher = resolveOnPath("python3.11", context.env, context.platform);
    if (!launcher) {
      fail("Python 3.11 is required. Install it or install uv, then retry.", 409, "setup_python_missing");
    }
    result = await runManagedSetupCommand(launcher, ["-m", "venv", venv], {
      cwd: root,
      env: inheritedToolEnvironment(context.env),
      signal: context.signal,
      timeoutMs: VENV_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
  }
  const python = pythonInVenv(venv, context.platform);
  if (result.code !== 0 || !python) {
    return {
      ok: false,
      message: "The Resource2Skill Python 3.11 environment could not be created.",
      detail: commandTail(result),
    };
  }
  return python;
}

async function resource2SkillSetup(action, context) {
  const root = candidateRoot(
    context.appRoot,
    {},
    "RESOURCE2SKILL_ROOT",
    "Resource2Skill",
    [["cli.py"], ["core", "agent_executor.py"], ["requirements.txt"]],
  );
  const bridge = directPath(
    path.join(context.appRoot, "scripts", "resource2skill-bridge.py"),
    "isFile",
    "The Resource2Skill bridge",
  );
  const venv = serviceEnvironment(context.bulkRoot, "resource2skill");
  const browserRoot = path.join(
    context.bulkRoot,
    "runtime-v2",
    "services",
    "resource2skill",
    "browsers",
  );
  if (!pathWithin(context.bulkRoot, browserRoot)) {
    fail("The Resource2Skill browser cache escaped Runtime data.");
  }
  let python = pythonInVenv(venv, context.platform);
  if (!python) {
    const created = await createResource2SkillEnvironment(context, root, venv);
    if (isRecord(created)) return created;
    python = created;
  }
  const uv = resolveOnPath("uv", context.env, context.platform);
  const toolEnvironment = {
    ...inheritedToolEnvironment(context.env),
    UV_LINK_MODE: managedUvLinkMode(context.env, venv, context.platform),
  };
  const install = async (args) => uv
    ? runManagedSetupCommand(uv, ["pip", "install", "--python", python, ...args], {
        cwd: root,
        env: toolEnvironment,
        signal: context.signal,
        timeoutMs: INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      })
    : runManagedSetupCommand(python, ["-m", "pip", "install", ...args], {
        cwd: root,
        env: toolEnvironment,
        signal: context.signal,
        timeoutMs: INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      });
  const requirements = await install(["-r", path.join(root, "requirements.txt")]);
  if (requirements.code !== 0) {
    return {
      ok: false,
      message: "Resource2Skill dependencies could not be installed.",
      detail: commandTail(requirements),
    };
  }
  if (action === "install-blender") {
    const blender = await install(["bpy"]);
    if (blender.code !== 0) {
      return { ok: false, message: "Blender support could not be installed.", detail: commandTail(blender) };
    }
    const blenderProbe = await runManagedSetupCommand(python, ["-c", "import bpy; print('ok')"], {
      cwd: root,
      env: toolEnvironment,
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
    if (blenderProbe.code !== 0 || !blenderProbe.stdout.includes("ok")) {
      return { ok: false, message: "Blender support was installed but does not import.", detail: commandTail(blenderProbe) };
    }
    fs.writeFileSync(path.join(venv, "breadboard-blender.json"), '{"ready":true}\n', {
      flag: "w",
      mode: 0o600,
    });
  }
  if (action === "install-web") {
    fs.mkdirSync(browserRoot, { recursive: true });
    const web = await runManagedSetupCommand(
      python,
      ["-m", "playwright", "install", "chromium"],
      {
        cwd: root,
        env: { ...toolEnvironment, PLAYWRIGHT_BROWSERS_PATH: browserRoot },
        signal: context.signal,
        timeoutMs: NPM_TOOL_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    if (
      web.code !== 0 ||
      !fs.readdirSync(browserRoot).some((name) => name.toLowerCase().startsWith("chromium"))
    ) {
      return { ok: false, message: "Web support could not install Chromium.", detail: commandTail(web) };
    }
  }
  const workspace = path.join(venv, ".check");
  fs.mkdirSync(workspace, { recursive: true });
  const checked = await runManagedSetupCommand(
    python,
    [
      bridge,
      "--check",
      "--root", root,
      "--workspace", workspace,
      "--domain", "web",
      "--task", "check",
    ],
    {
      cwd: root,
      env: {
        ...toolEnvironment,
        PLAYWRIGHT_BROWSERS_PATH: browserRoot,
      },
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    },
  );
  if (checked.code !== 0 || !checked.stdout.includes("check.completed")) {
    return {
      ok: false,
      message: "Resource2Skill was installed but its bridge did not start.",
      detail: commandTail(checked),
    };
  }
  const versionMatch = /"python"\s*:\s*"(3\.11\.[^"]*)"/u.exec(checked.stdout);
  const version = versionMatch?.[1] ?? "3.11";
  fs.writeFileSync(
    path.join(venv, "breadboard-runtime.json"),
    `${JSON.stringify({ ready: true, version }, null, 2)}\n`,
    { flag: "w", mode: 0o600 },
  );
  return { ok: true, message: "Resource2Skill is ready.", detail: "" };
}

function audioNames(platform = process.platform) {
  const extension = platform === "win32" ? ".exe" : "";
  return [`mcp-server${extension}`, `cli${extension}`];
}

function audioPlan(context) {
  const binDirectory = path.join(context.dataRoot, "runtime-v2", "audio-analyzer", "bin");
  if (!pathWithin(context.dataRoot, binDirectory)) fail("The audio install root escaped Runtime data.");
  const configuredRoot = context.env.AUDIO_ANALYZER_ROOT?.trim();
  const cloneRoot = configuredRoot
    ? path.resolve(configuredRoot)
    : componentPath(context.appRoot, "audio-analyzer-rs");
  return {
    binDirectory,
    cloneRoot,
    binaries: audioNames(context.platform),
  };
}

function audioInitializeResponse(line) {
  let response;
  try { response = JSON.parse(line); } catch { return false; }
  const result = response?.result;
  return response?.jsonrpc === "2.0" && response.id === 1 && !response.error &&
    typeof result?.protocolVersion === "string" && isRecord(result.capabilities?.tools) &&
    typeof result.serverInfo?.name === "string" && typeof result.serverInfo.version === "string";
}

async function probeAudio(plan, context) {
  const server = path.join(plan.binDirectory, plan.binaries[0]);
  const metadata = fs.lstatSync(server, { throwIfNoEntry: false });
  if (!metadata?.isFile() || metadata.isSymbolicLink() || metadata.size < 1) return false;
  const request = `${JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "breadboard-runtime-setup", version: "1" },
    },
  })}\n`;
  context.signal.throwIfAborted();
  return await new Promise((resolve, reject) => {
    let settled = false;
    let stopping = false;
    let ready = false;
    let stdout = "";
    let received = 0;
    const child = context.spawnImpl(server, [], {
      cwd: plan.binDirectory,
      env: inheritedToolEnvironment(context.env),
      detached: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const done = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      context.signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(value);
    };
    const terminate = () => {
      if (stopping) return;
      stopping = true;
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    };
    const abort = () => {
      terminate();
      done(false, context.signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => { terminate(); done(false); }, AUDIO_PROBE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", chunk => {
      if (stopping) return;
      received += Buffer.byteLength(chunk);
      if (received > 64 * 1024) { terminate(); return; }
      const lines = (stdout + chunk).split("\n");
      stdout = lines.pop();
      if (lines.some(audioInitializeResponse)) {
        ready = true;
        terminate();
      }
    });
    child.stdout?.on("error", terminate);
    child.stdin?.on("error", terminate);
    child.once("error", () => done(false));
    child.once("close", () => done(ready || (!stopping && audioInitializeResponse(stdout))));
    context.signal.addEventListener("abort", abort, {once:true});
    if (context.signal.aborted) abort();
    else child.stdin?.end(request);
  });
}

function readZip(buffer) {
  const files = new Map();
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) fail("The audio release archive has no zip directory.");
  const count = buffer.readUInt16LE(end + 10);
  let cursor = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      fail("The audio release zip directory is corrupt.");
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.includes("..") || path.isAbsolute(name) || name.includes("\\")) continue;
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      fail("The audio release zip header is corrupt.");
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const endOfData = start + compressedSize;
    if (endOfData > buffer.length) fail("The audio release zip is truncated.");
    const raw = buffer.subarray(start, endOfData);
    if (method === 0) files.set(path.posix.basename(name), Buffer.from(raw));
    else if (method === 8) files.set(path.posix.basename(name), zlib.inflateRawSync(raw));
    else fail(`Unsupported audio zip compression method ${method}.`);
  }
  return files;
}

function readTarGz(buffer) {
  const tar = zlib.gunzipSync(buffer, { maxOutputLength: MAX_DOWNLOAD_BYTES });
  const files = new Map();
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const name = tar.toString("utf8", offset, offset + 100).replace(/\0.*$/u, "");
    if (!name) break;
    const size = Number.parseInt(
      tar.toString("utf8", offset + 124, offset + 136).replace(/\0.*$/u, "").trim() || "0",
      8,
    );
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_DOWNLOAD_BYTES) {
      fail("The audio release tar contains an invalid member.");
    }
    const type = tar.toString("utf8", offset + 156, offset + 157);
    const start = offset + 512;
    if ((type === "0" || type === "\0") && !name.includes("..") && !path.isAbsolute(name)) {
      files.set(path.posix.basename(name), Buffer.from(tar.subarray(start, start + size)));
    }
    offset = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

function rejectSetupDownload(response, message, code) {
  void response.body?.cancel().catch(() => undefined);
  fail(message, 502, code);
}

async function boundedDownload(url, context) {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(10 * 60_000)]);
  const response = await context.fetchImpl(url, {
    redirect: "follow",
    signal,
  });
  if (!response.ok || !response.body) {
    rejectSetupDownload(response, `The audio release download failed with HTTP ${response.status}.`, "setup_download_failed");
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
    rejectSetupDownload(response, "The audio release download exceeded its bound.", "setup_download_too_large");
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of Readable.fromWeb(response.body, {signal})) {
    total += chunk.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) fail("The audio release download exceeded its bound.", 502, "setup_download_too_large");
    chunks.push(chunk);
  }
  signal.throwIfAborted();
  return Buffer.concat(chunks, total);
}

async function installAudioBinaries(plan, members, context) {
  const {binDirectory, binaries} = plan;
  const parent = path.dirname(binDirectory);
  fs.mkdirSync(parent, { recursive: true });
  directPath(parent, "isDirectory", "The audio install parent");
  const staging = fs.mkdtempSync(path.join(parent, ".audio-install-"));
  try {
    for (const name of binaries) {
      const contents = members.get(name);
      if (!contents?.length) fail(`The audio release did not contain ${name}.`);
      const target = path.join(staging, name);
      fs.writeFileSync(target, contents, { flag: "wx", mode: 0o755 });
      if (context.platform !== "win32") fs.chmodSync(target, 0o755);
    }
    // Verify the exact replacement while the previous pair is still usable.
    if (!(await probeAudio({...plan, binDirectory:staging}, context))) return false;
    context.signal.throwIfAborted();
    if (fs.lstatSync(binDirectory, {throwIfNoEntry:false})) {
      directPath(binDirectory, "isDirectory", "The audio install directory");
      for (const name of binaries) {
        const file = path.join(binDirectory, name);
        if (fs.lstatSync(file, {throwIfNoEntry:false})) directPath(file, "isFile", `The existing audio ${name}`);
      }
      await copyUnchangedInstallFiles(binDirectory, staging, context.signal);
    }
    context.signal.throwIfAborted();
    replaceDirectDirectory(staging, binDirectory, "The audio install directory");
    return true;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function downloadAudio(plan, context) {
  const asset = AUDIO_ASSETS[`${context.platform}-${context.arch}`];
  if (!asset) {
    fail(
      `No published audio-analyzer build exists for ${context.platform}-${context.arch}.`,
      409,
      "setup_platform_unsupported",
    );
  }
  const bytes = await boundedDownload(`${AUDIO_RELEASE_BASE}/${asset.file}`, context);
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  if (digest !== asset.sha256) {
    fail("The audio release checksum did not match; nothing was installed.", 502, "setup_checksum_mismatch");
  }
  const members = asset.file.endsWith(".zip") ? readZip(bytes) : readTarGz(bytes);
  return installAudioBinaries(plan, members, context);
}

async function buildAudio(plan, context) {
  const manifest = path.join(plan.cloneRoot, "Cargo.toml");
  if (!fs.statSync(manifest, { throwIfNoEntry: false })?.isFile()) return false;
  const cargo = resolveOnPath("cargo", context.env, context.platform);
  if (!cargo) return false;
  const cargoTarget = path.join(
    context.dataRoot,
    "runtime-v2",
    "toolchains",
    "audio-analyzer",
    "cargo-target",
  );
  if (!pathWithin(context.dataRoot, cargoTarget)) {
    fail("The audio build directory escaped Runtime data.");
  }
  fs.mkdirSync(cargoTarget, { recursive: true });
  const result = await runManagedSetupCommand(cargo, ["build", "--release", "--locked"], {
    cwd: directPath(plan.cloneRoot, "isDirectory", "The audio-analyzer source root"),
    env: { ...inheritedToolEnvironment(context.env), CARGO_TARGET_DIR: cargoTarget },
    signal: context.signal,
    timeoutMs: AUDIO_BUILD_TIMEOUT_MS,
    spawnImpl: context.spawnImpl,
    platform: context.platform,
  });
  if (result.code !== 0) return false;
  const members = new Map();
  for (const name of plan.binaries) {
    const built = path.join(cargoTarget, "release", name);
    const metadata = fs.lstatSync(built, { throwIfNoEntry: false });
    if (!metadata?.isFile() || metadata.isSymbolicLink() || metadata.size < 1) return false;
    members.set(name, fs.readFileSync(built));
  }
  return installAudioBinaries(plan, members, context);
}

async function audioSetup(action, context) {
  const plan = audioPlan(context);
  if (action !== "check") restoreInterruptedInstall(plan.binDirectory);
  const ready = await probeAudio(plan, context);
  if (action === "check") {
    return {
      ok: ready,
      message: ready
        ? `Audio analyzer ${AUDIO_ANALYZER_VERSION} is ready.`
        : "The audio analyzer is not installed or did not start.",
      detail: "",
    };
  }
  if (ready && action !== "download" && plan.binaries.every(name => {
    const file = fs.lstatSync(path.join(plan.binDirectory, name), {throwIfNoEntry:false});
    return file?.isFile() && file.size > 0;
  })) {
    return { ok: true, message: `Audio analyzer ${AUDIO_ANALYZER_VERSION} is ready.`, detail: "" };
  }
  const built = action === "download" ? false : await buildAudio(plan, context);
  if (!built && !(await downloadAudio(plan, context))) {
    return {
      ok: false,
      message: "The replacement audio analyzer could not start.",
      detail: "",
    };
  }
  return { ok: true, message: `Audio analyzer ${AUDIO_ANALYZER_VERSION} is ready.`, detail: "" };
}

function googleImagesSourceRoot(context) {
  const configured = context.env.BREADBOARD_GOOGLE_IMAGES_ROOT?.trim();
  const root = configured ? path.resolve(configured) : componentPath(context.appRoot, "mcp-google-images-search");
  const direct = directPath(root, "isDirectory", "The Google image-search clone");
  directPath(path.join(direct, "package.json"), "isFile", "The Google image-search manifest");
  directPath(path.join(direct, "package-lock.json"), "isFile", "The Google image-search lockfile");
  directPath(path.join(direct, "tsconfig.json"), "isFile", "The Google image-search TypeScript config");
  directPath(path.join(direct, "src"), "isDirectory", "The Google image-search source");
  return direct;
}

function copyDirectTree(source, destination, state, label = "The setup source") {
  const metadata = fs.lstatSync(source);
  if (metadata.isSymbolicLink()) fail(`${label} contains an indirect path.`);
  if (metadata.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      copyDirectTree(path.join(source, name), path.join(destination, name), state, label);
    }
    return;
  }
  if (!metadata.isFile()) fail(`${label} contains an unsupported entry.`);
  state.bytes += metadata.size;
  state.files += 1;
  if (
    state.bytes > (state.maximumBytes ?? 16 * 1024 * 1024) ||
    state.files > (state.maximumFiles ?? 2_000)
  ) {
    fail(`${label} closure exceeded its bound.`);
  }
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
}

function copyFilteredDirectTree(
  source,
  destination,
  state,
  excludedNames,
  label = "The setup source",
  excludedRoots,
) {
  const metadata = fs.lstatSync(source);
  if (metadata.isSymbolicLink()) fail(`${label} contains an indirect path.`);
  if (metadata.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      if (excludedNames.has(name) || excludedRoots?.has(name)) continue;
      copyFilteredDirectTree(
        path.join(source, name),
        path.join(destination, name),
        state,
        excludedNames,
        label,
      );
    }
    return;
  }
  if (!metadata.isFile()) fail(`${label} contains an unsupported entry.`);
  state.bytes += metadata.size;
  state.files += 1;
  if (
    state.bytes > (state.maximumBytes ?? 128 * 1024 * 1024) ||
    state.files > (state.maximumFiles ?? 20_000)
  ) {
    fail(`${label} closure exceeded its bound.`);
  }
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
}

function stageGoogleImagesSource(source, staging) {
  fs.mkdirSync(staging);
  const state = { bytes: 0, files: 0 };
  for (const relative of ["package.json", "package-lock.json", "tsconfig.json", "src"]) {
    copyDirectTree(
      path.join(source, relative),
      path.join(staging, relative),
      state,
    );
  }
}

// A fixed sibling lets the next installer find the old directory if the worker
// exits between the two renames. The empty version directory marks ownership
// with one atomic mkdir (there is no partially written journal to parse).
function restoreInterruptedInstall(destination) {
  const journal = path.join(path.dirname(destination), `.breadboard-swap-${path.basename(destination)}`);
  const owner = path.join(journal, "breadboard-directory-swap-v1");
  const previous = path.join(journal, "previous");
  const state = { journal, owner, previous };
  if (!fs.lstatSync(journal, { throwIfNoEntry: false })) return state;
  directPath(journal, "isDirectory", "The managed install recovery directory");
  const entries = fs.readdirSync(journal);
  if (entries.length === 0) return state; // Stopped immediately after mkdir.
  if (!entries.includes(path.basename(owner)) || entries.some(name => name !== "previous" && name !== path.basename(owner))) {
    fail("The managed install recovery directory contains unrecognized files.");
  }
  directPath(owner, "isDirectory", "The managed install recovery marker");
  if (fs.readdirSync(owner).length) fail("The managed install recovery marker is invalid.");
  if (entries.includes("previous")) {
    directPath(previous, "isDirectory", "The previous managed install");
    if (!fs.lstatSync(destination, { throwIfNoEntry: false })) renameRuntimeFileSync(previous, destination);
  }
  return state;
}

function clearInstallJournal({ journal, owner, previous }) {
  fs.rmSync(previous, { recursive: true, force: true });
  if (fs.existsSync(owner)) fs.rmdirSync(owner);
  if (fs.existsSync(journal)) fs.rmdirSync(journal);
}

function finishInstallJournal(recovery) {
  try {
    if (fs.existsSync(recovery.journal)) clearInstallJournal(recovery);
  } catch {
    // The verified install has already been published. A retry can clean up.
  }
}

// Merge user files and already verified siblings into the staged release.
// The staged version wins whenever a release supplies a replacement file.
async function copyUnchangedInstallFiles(target, staging, signal, excludedFile) {
  await fs.promises.cp(target, staging, {
    recursive: true, force: false, errorOnExist: false, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
    filter(from, to) {
      signal.throwIfAborted();
      if (from === excludedFile) return false;
      const staged = fs.lstatSync(to, {throwIfNoEntry:false});
      return !staged || (staged.isDirectory() && fs.lstatSync(from).isDirectory());
    },
  });
}

function replaceDirectDirectory(staging, destination, label = "The managed install") {
  const recovery = restoreInterruptedInstall(destination);
  const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
    fail(`${label} root is not a direct directory.`);
  }
  if (!existing) {
    renameRuntimeFileSync(staging, destination);
    return;
  }
  clearInstallJournal(recovery);
  fs.mkdirSync(recovery.journal);
  fs.mkdirSync(recovery.owner);
  renameRuntimeFileSync(destination, recovery.previous);
  try {
    renameRuntimeFileSync(staging, destination);
  } catch (error) {
    restoreInterruptedInstall(destination);
    throw error;
  }
  finishInstallJournal(recovery);
}

const COMFYUI_ACTIVE_PHASES = new Set([
  "preparing",
  "environment",
  "tooling",
  "acceleration",
  "dependencies",
  "verifying",
]);
// A freshly unpacked CPU installation imports Torch and the built-in nodes for
// the first time here. The overall setup job still owns its 55-minute deadline.
const COMFYUI_VERIFY_TIMEOUT_MS = 12 * 60_000;
const COMFYUI_SOURCE_EXCLUSIONS = new Set([
  ".ci",
  ".git",
  ".github",
  ".mypy_cache",
  ".pytest_cache",
  ".runtime",
  ".venv",
  "__pycache__",
  "node_modules",
]);
// These are mutable data or development fixtures at the source root. The
// nested comfy/ldm/models directory contains required Python implementations.
const COMFYUI_EXCLUDED_ROOTS = new Set([
  "input",
  "models",
  "output",
  "script_examples",
  "temp",
  "tests",
  "tests-unit",
  "user",
]);
const COMFYUI_REQUIRED_SOURCE = ["main.py", "requirements.txt", "folder_paths.py", "server.py", "comfy/ldm/models/autoencoder.py"];

function comfyUiSourceRoot(context) {
  // Never accept COMFYUI_ROOT here. Runtime supplies that variable for the
  // installed data-root copy, while setup authority is the fixed, reviewed
  // source staged with Breadboard.
  const root = directPath(
    componentPath(context.appRoot, "comfyui"),
    "isDirectory",
    "The staged ComfyUI source",
  );
  for (const relative of COMFYUI_REQUIRED_SOURCE) {
    directPath(path.join(root, relative), "isFile", `The ComfyUI ${relative} source`);
  }
  return root;
}

function prepareComfyUiDataRoot(context) {
  const root = path.join(context.dataRoot, "comfyui");
  if (!pathWithin(context.dataRoot, root)) {
    fail("The ComfyUI data root escaped Runtime data.", 400, "setup_path_invalid");
  }
  ensureDirectDirectory(root, "The ComfyUI data root");
  for (const name of ["custom_nodes", "input", "models", "output", "temp", "user"]) {
    ensureDirectDirectory(path.join(root, name), `The ComfyUI ${name} directory`);
  }
  return root;
}

function stageComfyUiSource(source, destination) {
  const parent = path.dirname(destination);
  ensureDirectDirectory(path.dirname(parent), "The Runtime V2 root");
  ensureDirectDirectory(parent, "The Runtime V2 toolchains root");
  const staging = path.join(parent, `.comfyui-stage-${crypto.randomUUID()}`);
  fs.mkdirSync(staging);
  try {
    copyFilteredDirectTree(
      source,
      staging,
      {
        bytes: 0,
        files: 0,
        maximumBytes: 256 * 1024 * 1024,
        maximumFiles: 50_000,
      },
      COMFYUI_SOURCE_EXCLUSIONS,
      "The ComfyUI source",
      COMFYUI_EXCLUDED_ROOTS,
    );
    for (const relative of COMFYUI_REQUIRED_SOURCE) {
      directPath(path.join(staging, relative), "isFile", `The staged ComfyUI ${relative}`);
    }
    replaceDirectDirectory(staging, destination, "The ComfyUI runtime");
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function createComfyUiStatusWriter(serviceRoot) {
  const statusPath = path.join(serviceRoot, "startup-status.json");
  const startedAt = new Date().toISOString();
  const state = {
    phase: "preparing",
    message: "Preparing the local image generator.",
    startedAt,
    updatedAt: startedAt,
    pid: process.pid,
    step: 0,
    totalSteps: 5,
    detail: null,
    progress: null,
  };
  let heartbeat = null;

  const persist = () => {
    state.updatedAt = new Date().toISOString();
    const existing = fs.lstatSync(statusPath, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
      fail("The ComfyUI setup status path is indirect.", 400, "setup_path_indirect");
    }
    const temporary = `${statusPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const payload = `${JSON.stringify(state)}\n`;
    try {
      fs.writeFileSync(temporary, payload, { flag: "wx", mode: 0o600 });
      renameRuntimeFileSync(temporary, statusPath);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  };
  const publishProgress = () => {
    try {
      persist();
    } catch {
      // The next heartbeat retries. Phase transitions still report persistent storage errors to the job.
    }
  };
  const write = (phase, message, extra = {}) => {
    Object.assign(state, {
      phase,
      message: String(message).slice(0, 8_000),
      ...extra,
    });
    persist();
    if (COMFYUI_ACTIVE_PHASES.has(phase)) {
      if (!heartbeat) {
        heartbeat = setInterval(publishProgress, 5_000);
        heartbeat.unref?.();
      }
    } else if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };
  const stop = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };
  return { state, publishProgress, write, stop };
}

function createComfyUiOutputObserver(status) {
  const buffers = { stdout: "", stderr: "" };
  let lastProgressWrite = 0;
  const describeArtifact = (filename) => {
    let decoded = filename;
    try {
      decoded = decodeURIComponent(filename);
    } catch {
      // Keep the bounded package filename when pip printed invalid escaping.
    }
    decoded = decoded.replace(/\.(?:whl|tar\.gz|zip)$/iu, "");
    const match = /^([A-Za-z0-9._]+?)-(\d[^-]*)/u.exec(decoded);
    return (match ? `${match[1]} ${match[2]}` : decoded).slice(0, 1_024);
  };
  const observeLine = (line) => {
    const progress = /^\s*Progress\s+(\d+)\s+of\s+(\d+)\s*$/u.exec(line);
    if (progress) {
      const receivedBytes = Number(progress[1]);
      const totalBytes = Number(progress[2]);
      if (Number.isSafeInteger(receivedBytes) && Number.isSafeInteger(totalBytes) && totalBytes > 0) {
        status.state.progress = {
          receivedBytes: Math.min(receivedBytes, totalBytes),
          totalBytes,
        };
        const now = Date.now();
        if (now - lastProgressWrite >= 1_000) {
          lastProgressWrite = now;
          status.publishProgress();
        }
      }
      return;
    }
    const downloading = /^\s*Downloading\s+(\S+)/u.exec(line);
    if (downloading) {
      status.state.detail = describeArtifact(downloading[1]);
      status.state.progress = null;
      status.publishProgress();
    } else if (/^\s*Installing collected packages:/u.test(line)) {
      status.state.detail = "Unpacking the downloaded packages";
      status.state.progress = null;
      status.publishProgress();
    }
  };
  return (chunk, stream) => {
    buffers[stream] = `${buffers[stream]}${chunk}`.slice(-16 * 1024);
    let newline = buffers[stream].indexOf("\n");
    while (newline >= 0) {
      observeLine(buffers[stream].slice(0, newline).replace(/\r$/u, ""));
      buffers[stream] = buffers[stream].slice(newline + 1);
      newline = buffers[stream].indexOf("\n");
    }
  };
}

async function comfyUiSetup(context) {
  const source = comfyUiSourceRoot(context);
  const runtime = managedPayloadTarget(context.dataRoot, "runtime-v2/toolchains/comfyui", context.env);
  const venv = serviceEnvironment(context.bulkRoot, "comfyui");
  const serviceRoot = serviceStateRoot(context.dataRoot, "comfyui");
  const status = createComfyUiStatusWriter(serviceRoot);
  const outputObserver = createComfyUiOutputObserver(status);
  const toolEnv = {
    ...inheritedToolEnvironment(context.env),
    PIP_NO_INPUT: "1",
    PYTHONNOUSERSITE: "1",
    // Torch's default cache calls getpass.getuser(), which requires a Unix
    // module when no account name is exported by the Windows service owner.
    TORCHINDUCTOR_CACHE_DIR: path.join(managedPayloadTarget(context.dataRoot, "runtime-v2/toolchains/cache", context.env), "comfyui-torchinductor"),
    UV_LINK_MODE: managedUvLinkMode(context.env, venv, context.platform),
  };
  const command = (executable, args, timeoutMs) => runManagedSetupCommand(
    executable,
    args,
    {
      cwd: runtime,
      env: toolEnv,
      signal: context.signal,
      timeoutMs,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
      onOutput: outputObserver,
    },
  );
  const failed = (message, result) => {
    const detail = commandTail(result);
    status.write("error", message, { detail: detail || null, progress: null });
    return { ok: false, message, detail };
  };
  const verify = async python => {
    // Exercise the same entry point and CPU policy as the managed service.
    // The upstream self-test stops before listening. Its temp cleanup and
    // database initialization run against a fresh directory on every probe.
    const scratch = fs.mkdtempSync(path.join(serviceRoot, ".verify-"));
    try {
      for (const name of ["custom_nodes", "input", "models", "output", "temp", "user"]) fs.mkdirSync(path.join(scratch, name));
      return await command(python, ["-s", path.join(runtime, "main.py"), "--cpu", "--quick-test-for-ci",
        "--disable-all-custom-nodes", "--disable-api-nodes", "--disable-auto-launch",
        "--database-url", "sqlite:///:memory:", "--base-directory", scratch], COMFYUI_VERIFY_TIMEOUT_MS);
    } finally { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  };

  try {
    status.write("preparing", "Preparing the local image generator.", {
      step: 0,
      totalSteps: 5,
      detail: null,
      progress: null,
    });
    const marker = path.join(venv, ".breadboard-comfyui-ready");
    if (fs.lstatSync(venv, { throwIfNoEntry: false })) directPath(venv, "isDirectory", "The ComfyUI environment");
    const previouslyReady = fs.lstatSync(marker, { throwIfNoEntry: false });
    if (previouslyReady) {
      directPath(marker, "isFile", "The ComfyUI readiness marker");
      fs.unlinkSync(marker);
    }
    stageComfyUiSource(source, runtime);
    prepareComfyUiDataRoot(context);

    let python = pythonInVenv(venv, context.platform);
    if (python) {
      status.write("verifying", "Checking the existing ComfyUI installation.", { step: 0, detail: null, progress: null });
      const ready = await verify(python);
      if (ready.timedOut) return failed("ComfyUI took too long to start. Retry to check the existing installation.", ready);
      if (ready.code === 0) {
        fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { flag: "wx", mode: 0o600 });
        status.write("installed", "ComfyUI is already installed.", {
          step: 5,
          totalSteps: 5,
          detail: null,
          progress: null,
        });
        return { ok: true, message: "ComfyUI is already installed.", detail: commandTail(ready) };
      }
    }

    const uv = resolveOnPath("uv", context.env, context.platform);
    if (!python) {
      const partial = fs.lstatSync(venv, { throwIfNoEntry: false });
      if (partial) {
        if (!partial.isDirectory() || partial.isSymbolicLink()) {
          fail("The ComfyUI environment is indirect.", 400, "setup_path_indirect");
        }
        fs.rmSync(venv, { recursive: true, force: true });
      }
      if (!uv) {
        fail(
          "uv is required to prepare ComfyUI. Install uv, then try again.",
          409,
          "setup_uv_missing",
        );
      }
      status.write("environment", "Preparing an isolated Python 3.12 environment for ComfyUI.", {
        step: 1,
        detail: null,
        progress: null,
      });
      const environment = await command(
        uv,
        ["venv", "--seed", "--python", "3.12", venv],
        VENV_TIMEOUT_MS,
      );
      python = pythonInVenv(venv, context.platform);
      if (environment.code !== 0 || !python) {
        return failed("The ComfyUI Python environment could not be created.", environment);
      }
    }

    const pip = (args, timeoutMs) => command(
      python,
      [
        "-s",
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--no-input",
        "--no-compile",
        "--progress-bar",
        "raw",
        ...args,
      ],
      timeoutMs,
    );

    status.write("tooling", "Updating the Python package installer.", {
      step: 2,
      detail: null,
      progress: null,
    });
    const tooling = await pip(["--upgrade", "pip"], VENV_TIMEOUT_MS);
    if (tooling.code !== 0) {
      return failed("The ComfyUI package installer could not be updated.", tooling);
    }

    status.write(
      "acceleration",
      "Installing PyTorch for the managed CPU image generator.",
      { step: 3, detail: null, progress: null },
    );
    const torchPackages = ["torch==2.11.0", "torchvision==0.26.0", "torchaudio==2.11.0"];
    const index = context.platform === "darwin" ? [] : ["--index-url", "https://download.pytorch.org/whl/cpu"];
    const torch = await pip([...torchPackages, ...index], LARGE_PYTHON_INSTALL_TIMEOUT_MS);
    if (torch.code !== 0) return failed("PyTorch could not be installed for ComfyUI.", torch);

    status.write("dependencies", "Installing the ComfyUI dependencies.", {
      step: 4,
      detail: null,
      progress: null,
    });
    // uv links cached wheel files into the venv and skips eager bytecode
    // compilation. Unpacking the documentation and frontend with pip can
    // consume the entire setup budget on Windows even after downloading.
    const requirements = [...torchPackages, "-r", path.join(runtime, "requirements.txt")];
    const dependencies = uv
      ? await command(uv, ["pip", "install", "--python", python, ...requirements], LARGE_PYTHON_INSTALL_TIMEOUT_MS)
      : await pip(requirements, LARGE_PYTHON_INSTALL_TIMEOUT_MS);
    if (dependencies.code !== 0) {
      return failed("The ComfyUI dependencies could not be installed.", dependencies);
    }
    status.write("verifying", "Starting ComfyUI to verify the installation.", { step: 5, detail: null, progress: null });
    const verification = await verify(python);
    if (verification.code !== 0) {
      return failed("ComfyUI was installed but its runtime verification failed.", verification);
    }
    fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { flag: "wx", mode: 0o600 });
    status.write("installed", "ComfyUI is installed and ready to start.", {
      step: 5,
      detail: null,
      progress: null,
    });
    return {
      ok: true,
      message: "ComfyUI is installed and ready to start.",
      detail: commandTail(verification),
    };
  } catch (error) {
    const interrupted = context.signal.aborted || error?.name === "AbortError";
    status.write(
      interrupted ? "interrupted" : "error",
      interrupted
        ? "Image generator setup was stopped before it finished."
        : `ComfyUI setup failed: ${error instanceof Error ? error.message : String(error)}`,
      { detail: null, progress: null },
    );
    throw error;
  } finally {
    status.stop();
  }
}

async function googleImagesSetup(action, context) {
  const relative = "runtime-v2/toolchains/google-images";
  if (action === "check") {
    const root = managedPayloadRoot(context.dataRoot, relative, context.env);
    const entry = path.join(root, GOOGLE_IMAGES_BUILD_ENTRY);
    const ready = fs.lstatSync(entry, { throwIfNoEntry: false })?.isFile() === true;
    return {
      ok: ready,
      message: ready ? "Google image search is ready." : "Google image search is not built yet.",
      detail: "",
    };
  }
  const source = googleImagesSourceRoot(context);
  const root = managedPayloadTarget(context.dataRoot, relative, context.env);
  restoreInterruptedInstall(root);
  const parent = path.dirname(root);
  fs.mkdirSync(parent, { recursive: true });
  const staging = path.join(parent, `.google-images-stage-${crypto.randomUUID()}`);
  try {
    stageGoogleImagesSource(source, staging);
    const npm = context.platform === "win32" ? "npm.cmd" : "npm";
    const toolEnv = inheritedToolEnvironment(context.env);
    const install = await runManagedSetupCommand(
      npm,
      ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
      {
        cwd: staging,
        env: toolEnv,
        signal: context.signal,
        timeoutMs: GOOGLE_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    if (install.code !== 0) {
      return {
        ok: false,
        message: "Google image-search dependencies could not be installed.",
        detail: commandTail(install),
      };
    }
    const build = await runManagedSetupCommand(npm, ["run", "build:tsc"], {
      cwd: staging,
      env: toolEnv,
      signal: context.signal,
      timeoutMs: GOOGLE_INSTALL_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
    const stagedEntry = path.join(staging, GOOGLE_IMAGES_BUILD_ENTRY);
    const stagedMetadata = fs.lstatSync(stagedEntry, { throwIfNoEntry: false });
    if (build.code !== 0 || !stagedMetadata?.isFile() || stagedMetadata.isSymbolicLink()) {
      return {
        ok: false,
        message: "Google image search could not be compiled.",
        detail: commandTail(build),
      };
    }
    markStagedManagedPayloadReady(staging, relative);
    replaceDirectDirectory(staging, root, "The Google image-search install");
    return { ok: true, message: "Google image search is ready.", detail: "" };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function readPinnedPackageVersion(root, relativeManifest, label) {
  const manifestPath = directPath(
    path.join(root, ...relativeManifest),
    "isFile",
    `${label} manifest`,
  );
  const metadata = fs.statSync(manifestPath);
  if (metadata.size < 2 || metadata.size > 128 * 1024) {
    fail(`${label} manifest exceeded its bound.`);
  }
  let value;
  try {
    value = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    fail(`${label} manifest is invalid.`);
  }
  const version = isRecord(value) && typeof value.version === "string"
    ? value.version.trim()
    : "";
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)) {
    fail(`${label} does not declare a pinned version.`, 409, "setup_version_unavailable");
  }
  return version;
}

export function managedNpmLauncher(nodeExecutable = process.execPath) {
  // A bare `npm.cmd` is wrong on Windows twice over: Runtime's locked-down PATH
  // cannot see it, and Node refuses to spawn a .cmd shim without a shell
  // (EINVAL). So prefer npm-cli.js beside this Node, then beside the user's
  // own Node, and run it as `node npm-cli.js` either way.
  const candidates = [nodeExecutable];
  if (nodeExecutable === process.execPath) {
    const hostNode = resolveHostExecutable("node");
    if (hostNode && !sameRuntimePath(hostNode, nodeExecutable)) candidates.push(hostNode);
  }
  for (const node of candidates) {
    const entry = path.join(path.dirname(node), "node_modules", "npm", "bin", "npm-cli.js");
    if (fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) {
      return {
        command: directPath(node, "isFile", "The managed Node runtime"),
        baseArgs: [directPath(entry, "isFile", "The managed npm entrypoint")],
      };
    }
  }
  return { command: process.platform === "win32" ? "npm.cmd" : "npm", baseArgs: [] };
}

async function installManagedNpmTool({
  context,
  packageName,
  version,
  destinationName,
  entrySegments,
  label,
  childEnvironment = {},
  reuseExisting = false,
  npmLauncher,
}) {
  const destination = path.join(context.bulkRoot, destinationName);
  if (!pathWithin(context.bulkRoot, destination)) fail(`${label} install root escaped Runtime data.`);
  const verifyExisting = async () => {
    const directory = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (!directory?.isDirectory() || directory.isSymbolicLink()) return false;
    directPath(destination, "isDirectory", `${label} install`);
    const entry = path.join(destination, ...entrySegments);
    const metadata = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (!metadata?.isFile() || metadata.isSymbolicLink()) return false;
    const probe = await runManagedSetupCommand(process.execPath, [entry, "--version"], {
      cwd: destination,
      env: { ...inheritedToolEnvironment(context.env), ...childEnvironment },
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
    return probe.code === 0;
  };
  const ready = () => ({ ok: true, message: `${label} is ready.`, detail: "" });
  if (reuseExisting && await verifyExisting()) return ready();
  const staging = path.join(
    context.bulkRoot,
    `.${destinationName}-stage-${crypto.randomUUID()}`,
  );
  fs.mkdirSync(staging);
  try {
    const npm = npmLauncher ?? { command: context.platform === "win32" ? "npm.cmd" : "npm", baseArgs: [] };
    const installed = await runManagedSetupCommand(
      npm.command,
      [
        ...npm.baseArgs,
        "install",
        `${packageName}@${version}`,
        "--prefix",
        staging,
        "--no-audit",
        "--no-fund",
        "--loglevel",
        "error",
      ],
      {
        cwd: staging,
        env: { ...inheritedToolEnvironment(context.env), ...childEnvironment },
        signal: context.signal,
        timeoutMs: NPM_TOOL_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    const entry = path.join(staging, ...entrySegments);
    const metadata = fs.lstatSync(entry, { throwIfNoEntry: false });
    if (installed.code !== 0 || !metadata?.isFile() || metadata.isSymbolicLink()) {
      return {
        ok: false,
        message: `${label} could not be installed.`,
        detail: commandTail(installed),
      };
    }
    const verified = await runManagedSetupCommand(process.execPath, [entry, "--version"], {
      cwd: staging,
      env: { ...inheritedToolEnvironment(context.env), ...childEnvironment },
      signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      spawnImpl: context.spawnImpl,
      platform: context.platform,
    });
    if (verified.code !== 0) {
      return {
        ok: false,
        message: `${label} was installed but did not start.`,
        detail: commandTail(verified),
      };
    }
    context.signal.throwIfAborted();
    if (reuseExisting) {
      // Two first runs can finish installing at once. Publish atomically and
      // reuse the winner without replacing files its renderer may be reading.
      try {
        fs.renameSync(staging, destination);
      } catch (error) {
        if (await verifyExisting()) return ready();
        throw error;
      }
    } else {
      replaceDirectDirectory(staging, destination, `${label} install`);
    }
    return { ok: true, message: `${label} ${version} is installed.`, detail: "" };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function hyperframesSetup(context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "HYPERFRAMES_ROOT",
    "hyperframes",
    [["skills", "hyperframes", "SKILL.md"], ["packages", "cli", "package.json"]],
  );
  const version = readPinnedPackageVersion(
    root,
    ["packages", "cli", "package.json"],
    "HyperFrames CLI",
  );
  const result = await installManagedNpmTool({
    context,
    packageName: "hyperframes",
    version,
    destinationName: "hyperframes-cli",
    entrySegments: ["node_modules", "hyperframes", "bin", "hyperframes.mjs"],
    label: "HyperFrames CLI",
    reuseExisting: true,
    npmLauncher: managedNpmLauncher(),
    childEnvironment: {
      ELECTRON_RUN_AS_NODE: "1",
      HYPERFRAMES_NO_TELEMETRY: "1",
      HYPERFRAMES_NO_UPDATE_CHECK: "1",
      HYPERFRAMES_SKIP_SKILLS: "1",
      DO_NOT_TRACK: "1",
    },
  });
  return result;
}

/** Resolve once in durable tool storage, then pin the browser in each private run home. */
export async function prepareHyperframesBrowser(launcher, options) {
  const dataRoot = directPath(options.dataRoot, "isDirectory", "The Runtime data root");
  const browserHome = managedPayloadTarget(dataRoot, "hyperframes-browser", options.env);
  fs.mkdirSync(browserHome, { recursive: true });
  directPath(browserHome, "isDirectory", "HyperFrames browser home");
  const env = {
    ...inheritedToolEnvironment(options.env),
    HOME: browserHome,
    USERPROFILE: browserHome,
    ELECTRON_RUN_AS_NODE: "1",
    HYPERFRAMES_NO_TELEMETRY: "1",
    HYPERFRAMES_NO_UPDATE_CHECK: "1",
    HYPERFRAMES_SKIP_SKILLS: "1",
    DO_NOT_TRACK: "1",
  };
  const run = (args) => runManagedSetupCommand(launcher.command, [...launcher.baseArgs, "browser", ...args], {
    cwd: browserHome,
    env,
    signal: options.signal,
    timeoutMs: 5 * 60_000,
    spawnImpl: options.spawnImpl ?? spawn,
    platform: options.platform ?? process.platform,
  });
  const ensured = await run(["ensure"]);
  if (ensured.code !== 0) {
    throw new Error(`HyperFrames could not prepare its rendering browser. ${commandTail(ensured)}`);
  }
  const resolved = await run(["path"]);
  options.signal.throwIfAborted();
  if (resolved.code !== 0) throw new Error("HyperFrames could not resolve its rendering browser.");
  const browser = resolved.stdout.trim();
  if (!path.isAbsolute(browser)) throw new Error("HyperFrames returned an invalid browser path.");
  const executable = directPath(browser, "isFile", "The HyperFrames rendering browser");
  if (!pathWithin(browserHome, executable)) throw new Error("The HyperFrames rendering browser escaped its managed cache.");
  markManagedPayloadReady(dataRoot, "hyperframes-browser", options.env);
  return executable;
}

async function ensureOpenscienceWorkspace(context) {
  const workspace = path.join(context.dataRoot, "openscience-workspace");
  if (!pathWithin(context.dataRoot, workspace)) fail("The OpenScience workspace escaped Runtime data.");
  fs.mkdirSync(workspace, { recursive: true });
  directPath(workspace, "isDirectory", "The OpenScience workspace");
  const manifest = path.join(workspace, "package.json");
  const existingManifest = fs.lstatSync(manifest, { throwIfNoEntry: false });
  if (existingManifest && (!existingManifest.isFile() || existingManifest.isSymbolicLink())) {
    fail("The OpenScience workspace manifest is indirect.");
  }
  if (!existingManifest) {
    fs.writeFileSync(
      manifest,
      `${JSON.stringify({
        name: "openscience-workspace",
        private: true,
        description:
          "Breadboard's OpenScience research workspace. This package root prevents package-manager traversal.",
      }, null, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
  }
  const gitRoot = path.join(workspace, ".git");
  const gitMetadata = fs.lstatSync(gitRoot, { throwIfNoEntry: false });
  if (gitMetadata) {
    if (!gitMetadata.isDirectory() || gitMetadata.isSymbolicLink()) {
      fail("The OpenScience workspace repository root is indirect.");
    }
    return null;
  }
  const git = resolveOnPath("git", context.env, context.platform);
  if (!git) {
    return {
      ok: false,
      message:
        "Git was not found, so the OpenScience workspace could not be isolated safely.",
      detail: "",
    };
  }
  const initialized = await runManagedSetupCommand(git, ["init"], {
    cwd: workspace,
    env: inheritedToolEnvironment(context.env),
    signal: context.signal,
    timeoutMs: 60_000,
    spawnImpl: context.spawnImpl,
    platform: context.platform,
  });
  if (initialized.code !== 0) {
    return {
      ok: false,
      message: "The OpenScience workspace could not be isolated safely.",
      detail: commandTail(initialized),
    };
  }
  const initializedMetadata = fs.lstatSync(gitRoot, { throwIfNoEntry: false });
  if (
    !initializedMetadata?.isDirectory() ||
    initializedMetadata.isSymbolicLink()
  ) {
    return {
      ok: false,
      message: "Git did not create an isolated OpenScience workspace.",
      detail: "",
    };
  }
  return null;
}

async function openscienceSetup(context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "OPENSCIENCE_ROOT",
    "openscience",
    [["backend", "cli", "package.json"]],
  );
  const version = readPinnedPackageVersion(
    root,
    ["backend", "cli", "package.json"],
    "OpenScience CLI",
  );
  const result = await installManagedNpmTool({
    context,
    packageName: "@synsci/openscience",
    version,
    destinationName: "openscience-cli",
    entrySegments: ["node_modules", "@synsci", "openscience", "bin", "openscience"],
    label: "OpenScience",
    childEnvironment: { OPENSCIENCE_DISABLE_AUTOUPDATE: "1" },
  });
  if (!result.ok) return result;
  const workspaceFailure = await ensureOpenscienceWorkspace(context);
  if (workspaceFailure) return workspaceFailure;
  result.message = `Installed OpenScience ${version}.`;
  return result;
}

function openworkFingerprint(root) {
  const parts = [];
  const walk = (directory, prefix) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const absolute = path.join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(absolute, relative);
      else if (entry.isFile()) parts.push(`${relative}:${fs.statSync(absolute).size}`);
      else fail("The OpenWork source contains an indirect entry.");
    }
  };
  walk(path.join(root, "apps", "server", "src"), "src");
  for (const file of ["apps/server/package.json", "constants.json"]) {
    parts.push(`${file}:${fs.statSync(path.join(root, ...file.split("/"))).size}`);
  }
  return parts.join("|");
}

function writeOpenworkManifest(cloneRoot, staging) {
  const source = path.join(cloneRoot, "apps", "server", "package.json");
  const metadata = fs.statSync(source);
  if (!metadata.isFile() || metadata.size > 128 * 1024) {
    fail("The OpenWork server manifest is unavailable.");
  }
  const parsed = JSON.parse(fs.readFileSync(source, "utf8"));
  if (!isRecord(parsed) || (parsed.dependencies !== undefined && !isRecord(parsed.dependencies))) {
    fail("The OpenWork server manifest is invalid.");
  }
  const dependencies = {
    ...(parsed.dependencies ?? {}),
    "@openwork/paths": "file:../../packages/paths",
    "@openwork/types": "file:../../packages/types",
  };
  const output = { ...parsed, dependencies, private: true };
  delete output.devDependencies;
  delete output.scripts;
  fs.writeFileSync(
    path.join(staging, "apps", "server", "package.json"),
    `${JSON.stringify(output, null, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
  return typeof parsed.version === "string" ? parsed.version.slice(0, 128) : "";
}

async function openworkSetup(context) {
  const root = candidateRoot(
    context.appRoot,
    context.env,
    "OPENWORK_ROOT",
    "openwork",
    [
      ["apps", "server", "src", "cli.ts"],
      ["apps", "server", "package.json"],
      ["packages", "paths"],
      ["packages", "types"],
      ["constants.json"],
    ],
  );
  const configuredBun = context.env.OPENWORK_BUN_PATH?.trim() || context.env.BUN_PATH?.trim();
  const bunName = context.platform === "win32" ? "bun.exe" : "bun";
  const home = context.env.USERPROFILE?.trim() || context.env.HOME?.trim();
  const bunCandidates = [
    configuredBun ? path.resolve(configuredBun) : null,
    resolveOnPath("bun", context.env, context.platform),
    home ? path.join(path.resolve(home), ".bun", "bin", bunName) : null,
  ];
  const bun = bunCandidates.find((candidate) => {
    if (!candidate) return false;
    const metadata = fs.lstatSync(candidate, { throwIfNoEntry: false });
    return Boolean(metadata?.isFile() && !metadata.isSymbolicLink());
  });
  if (!bun) {
    return {
      ok: false,
      message:
        "Bun was not found. The OpenWork server uses bun:sqlite, so install Bun and try again.",
      detail: "",
    };
  }
  const bunProbe = await runManagedSetupCommand(bun, ["--version"], {
    cwd: root,
    env: inheritedToolEnvironment(context.env),
    signal: context.signal,
    timeoutMs: 30_000,
    spawnImpl: context.spawnImpl,
    platform: context.platform,
  });
  if (bunProbe.code !== 0) {
    return { ok: false, message: "Bun was found but did not start.", detail: commandTail(bunProbe) };
  }
  const destination = path.join(context.bulkRoot, "openwork-runtime");
  const staging = path.join(context.bulkRoot, `.openwork-stage-${crypto.randomUUID()}`);
  if (!pathWithin(context.bulkRoot, destination) || !pathWithin(context.bulkRoot, staging)) {
    fail("The OpenWork runtime escaped Runtime data.");
  }
  fs.mkdirSync(staging);
  try {
    const state = { bytes: 0, files: 0, maximumBytes: 128 * 1024 * 1024, maximumFiles: 20_000 };
    // Dependencies are freshly installed below. A pnpm checkout can contain
    // dependency junctions that are neither source nor safe to copy into data.
    const excludedNames = new Set(["node_modules", ".git"]);
    copyFilteredDirectTree(
      path.join(root, "apps", "server", "src"),
      path.join(staging, "apps", "server", "src"),
      state,
      excludedNames,
      "The OpenWork server source",
    );
    copyFilteredDirectTree(
      path.join(root, "packages", "paths"),
      path.join(staging, "packages", "paths"),
      state,
      excludedNames,
      "The OpenWork paths package",
    );
    copyFilteredDirectTree(
      path.join(root, "packages", "types"),
      path.join(staging, "packages", "types"),
      state,
      excludedNames,
      "The OpenWork types package",
    );
    copyDirectTree(
      path.join(root, "constants.json"),
      path.join(staging, "constants.json"),
      state,
      "The OpenWork constants",
    );
    const version = writeOpenworkManifest(root, staging);
    const npm = context.platform === "win32" ? "npm.cmd" : "npm";
    const server = path.join(staging, "apps", "server");
    const installed = await runManagedSetupCommand(
      npm,
      // Pack file: packages instead of creating Windows junctions to staging;
      // those absolute targets disappear when the finished runtime is moved.
      ["install", "--install-links", "--no-audit", "--no-fund", "--omit=dev", "--loglevel", "error"],
      {
        cwd: server,
        env: inheritedToolEnvironment(context.env),
        signal: context.signal,
        timeoutMs: NPM_TOOL_INSTALL_TIMEOUT_MS,
        spawnImpl: context.spawnImpl,
        platform: context.platform,
      },
    );
    const entry = path.join(server, "src", "cli.ts");
    const sdk = path.join(server, "node_modules", "@opencode-ai", "sdk");
    if (
      installed.code !== 0 ||
      !fs.statSync(entry, { throwIfNoEntry: false })?.isFile() ||
      !fs.statSync(sdk, { throwIfNoEntry: false })?.isDirectory()
    ) {
      return {
        ok: false,
        message: "The OpenWork server could not be prepared.",
        detail: commandTail(installed),
      };
    }
    fs.writeFileSync(
      path.join(staging, "breadboard-source.json"),
      `${JSON.stringify({
        fingerprint: openworkFingerprint(root),
        preparedAt: new Date().toISOString(),
      }, null, 2)}\n`,
      { flag: "wx", mode: 0o600 },
    );
    replaceDirectDirectory(staging, destination, "The OpenWork server runtime");
    return {
      ok: true,
      message: `OpenWork server${version ? ` ${version}` : ""} is ready.`,
      detail: commandTail(installed),
    };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function validateManagedSetupRequest(value) {
  if (
    !isRecord(value) ||
    (Object.keys(value).sort().join(",") !== "action,operation,protocolVersion" &&
      !(Object.keys(value).sort().join(",") === "action,operation,profile,protocolVersion" &&
        value.operation === "claude-code" && ["activate", "logout", "refresh-usage"].includes(value.action) &&
        isProfileId(value.profile))) ||
    value.protocolVersion !== 1 ||
    typeof value.operation !== "string" ||
    typeof value.action !== "string" ||
    !Object.hasOwn(MANAGED_SETUP_OPERATIONS, value.operation) ||
    !MANAGED_SETUP_OPERATIONS[value.operation].includes(value.action)
  ) {
    fail("The managed setup request is invalid.", 400, "setup_request_invalid");
  }
  return value;
}


// Optional components that ship as source and receipts only. Their payloads
// (two Python environments with torch, the OCR weights, the speech server)
// would push the NSIS installer past its 2 GiB packed limit, so installed
// Breadboard builds or downloads them here on the user's request, pinned to
// the same versions the development staging uses. verify-package fails the
// build when these pins drift from desktop/scripts.
export const OPTIONAL_PYTHON_SERVICES = Object.freeze({
  colpali: Object.freeze({
    directory: "colpali-service",
    pythonVersion: "3.13.13",
    smokeImports: "import colpali_engine, numpy, PIL, pydantic, torch, transformers, breadboard_colpali.server; from colpali_engine.models import ColIdefics3, ColIdefics3Processor",
    displayName: "visual document search (ColPali)",
  }),
  humanizer: Object.freeze({
    directory: "humanizer-service",
    pythonVersion: "3.13.13",
    smokeImports: "import pydantic, safetensors, sentencepiece, torch, transformers, breadboard_humanizer.server; from transformers import AutoConfig, AutoModel, AutoTokenizer, PreTrainedModel",
    displayName: "natural rewriting (Humanizer)",
  }),
  cad: Object.freeze({
    directory: "cad-service",
    pythonVersion: "3.12.10",
    smokeImports: "import cadquery, OCP, pydantic, breadboard_cad.server, breadboard_cad.cadquery_engine",
    // CadQuery's native graph can fault during interpreter teardown; the real
    // worker exits the same way after its result is written (prepare-runtimes).
    hardExitAfterSmoke: true,
    displayName: "parametric CAD (CadQuery)",
  }),
});

export const OPTIONAL_COMPONENT_DOWNLOADS = Object.freeze({
  "vlm-ocr": Object.freeze({
    payload: "runtime-v2/toolchains/vlm-ocr-models",
    displayName: "local OCR model (HunyuanOCR)",
    files: Object.freeze([
      Object.freeze({
        name: "HunyuanOCR-Q8_0.gguf",
        url: "https://huggingface.co/ggml-org/HunyuanOCR-GGUF/resolve/8e070c9ad79e4ca97a9b4daa2f1ce17e8759afb1/HunyuanOCR-Q8_0.gguf?download=true",
        size: 577_949_408,
        sha256: "CDAFC794CAFEAE377868D7A40A70E282A737E39ABE77C0D8B73614447B364A21",
      }),
      Object.freeze({
        name: "mmproj-HunyuanOCR-Q8_0.gguf",
        url: "https://huggingface.co/ggml-org/HunyuanOCR-GGUF/resolve/8e070c9ad79e4ca97a9b4daa2f1ce17e8759afb1/mmproj-HunyuanOCR-Q8_0.gguf?download=true",
        size: 732_938_240,
        sha256: "B77913164FF73D4C0DC4D994E236ED72BACBBE5C5DB1EC9B2828627B46C32804",
      }),
    ]),
  }),
  voicebox: Object.freeze({
    payload: "runtime-v2/toolchains/voicebox",
    displayName: "Voicebox speech server",
    files: Object.freeze([
      Object.freeze({
        name: "voicebox-server.exe",
        url: "https://github.com/kuzeyatay/breadboard/releases/download/prebuilt-binaries-2026-11-10/voicebox-server.exe",
        size: 674_908_785,
        sha256: "B5316B4EB910CE087867EFBACD1D1E2739B3BAC6DB3C8FFB16123D30EAA94578",
      }),
    ]),
  }),
  // The same pinned build desktop/scripts/prepare-app-resources.mjs stages
  // (desktop/runtime-v2/vendor/ruflo/runtime-artifact.json).
  "claude-code": Object.freeze({
    payload: "runtime-v2/toolchains/claude-code",
    displayName: "Claude Code",
    files: Object.freeze([
      Object.freeze({
        name: "claude.exe",
        url: "https://downloads.claude.ai/claude-code-releases/2.1.239/win32-x64/claude.exe",
        size: 337_672_352,
        sha256: "0BC1304C7847C317CC550007E7561F9BF270EAA68A0E85A3F381AFB18EE20A2B",
      }),
    ]),
  }),
  // The npm platform build of the Codex CLI the installer job used to stage
  // (desktop/scripts/codex-runtime-files.mjs lists the same five files).
  codex: Object.freeze({
    payload: "runtime-v2/toolchains/codex",
    displayName: "Codex coding agent",
    archive: Object.freeze({
      name: "codex-0.151.0-alpha.7.2-win32-x64.tgz",
      url: "https://registry.npmjs.org/@openai/codex/-/codex-0.151.0-alpha.7.2-win32-x64.tgz",
      size: 147_603_468,
      sha256: "72A08B7C8080DA8B9BC99056943FE664C7265C5C5651F0AE7882A3B0C628D691",
      gzip: true,
      members: Object.freeze({
        "package/vendor/x86_64-pc-windows-msvc/bin/codex.exe": "codex.exe",
        "package/vendor/x86_64-pc-windows-msvc/bin/codex-code-mode-host.exe": "codex-code-mode-host.exe",
        "package/vendor/x86_64-pc-windows-msvc/codex-resources/codex-command-runner.exe": "codex-command-runner.exe",
        "package/vendor/x86_64-pc-windows-msvc/codex-resources/codex-windows-sandbox-setup.exe": "codex-windows-sandbox-setup.exe",
        "package/vendor/x86_64-pc-windows-msvc/codex-path/rg.exe": "rg.exe",
      }),
    }),
    files: Object.freeze([
      Object.freeze({ name: "codex.exe", size: 313_790_256, sha256: "24A37127B8298B7BF96CA9B1D51A63C0685D561D1596F052BEC73F734ED524B5" }),
      Object.freeze({ name: "codex-code-mode-host.exe", size: 72_301_360, sha256: "8E878D00480F8024AB22747B45243D952D746002663DB2D9BE48195962AC4846" }),
      Object.freeze({ name: "codex-command-runner.exe", size: 8_196_912, sha256: "06076D247B122DE06BCDCBF5E34161BC37FCBB1FC91FC2F7E050B1B0A0C24C9E" }),
      Object.freeze({ name: "codex-windows-sandbox-setup.exe", size: 15_414_064, sha256: "C89BA976C911C4BB7582BBADFAFBA596EBA14FC78F91344492F3E6D11EF95037" }),
      Object.freeze({ name: "rg.exe", size: 4_218_880, sha256: "14231169855EC5205CF5A1B6F1DB358FF4AED4247C86B69CE8AAE647C77F6680" }),
    ]),
  }),
  // Resource2Skill's reference frames (every tracked skills_library/**/*.jpg at
  // the pinned source revision, 2088 files). The agent reads them only when
  // present, so the installer leaves them out; packed as one ustar archive.
  "resource2skill-frames": Object.freeze({
    payload: "runtime-v2/toolchains/resource2skill-frames",
    displayName: "Resource2Skill reference frames",
    archive: Object.freeze({
      name: "resource2skill-reference-frames.tar",
      url: "https://github.com/kuzeyatay/breadboard/releases/download/prebuilt-binaries-2026-11-10/resource2skill-reference-frames.tar",
      size: 219_166_720,
      sha256: "59BE126B52AD4B7BABAB0BA07F19EFC91AAD72A8FA6FC2ADDDB531E3E61CA410",
      gzip: false,
      prefix: "skills_library/",
      frameCount: 2088,
      frameTreeSha256: "0baf112b6c890083e05e2b75500730ebf68fafc0687dff56fa094688d0ac7ea9",
    }),
    files: Object.freeze([]),
  }),
});

const OPTIONAL_COMPONENT_DOWNLOAD_TIMEOUT_MS = 2 * 60 * 60_000;

function optionalComponentReadyMarker(venv, operation) {
  return path.join(venv, `.breadboard-${operation}-ready`);
}

/** Install one of the packaged Python services into the managed data root
 * exactly as prepare-runtimes.mjs assembles it for the installer: uv selects
 * the pinned interpreter, then installs the hashed pylock closure. The
 * service source stays in the application root; the venv is the only payload. */
async function optionalPythonServiceSetup(operation, action, context) {
  const spec = OPTIONAL_PYTHON_SERVICES[operation];
  if (!spec) fail("The optional component is unavailable.");
  if (action === "remove") return removeManagedEnvironments(context, operation);
  const root = directPath(componentPath(context.appRoot, spec.directory), "isDirectory", `${spec.displayName} source`);
  const lock = directPath(path.join(root, "pylock.packaged.toml"), "isFile", `${spec.displayName} lock`);
  const venv = serviceEnvironment(runtimeBulkDataRoot(context.dataRoot, context.env), operation);
  const marker = optionalComponentReadyMarker(venv, operation);
  const verifyArgs = ["-s", "-c", [
    spec.smokeImports,
    "print('ok')",
    ...(spec.hardExitAfterSmoke ? ["import os, sys; sys.stdout.flush(); sys.stderr.flush(); os._exit(0)"] : []),
  ].join("; ")];
  const env = { ...context.env };
  if (!env.UV_PYTHON_INSTALL_DIR?.trim()) {
    const cache = managedPayloadTarget(context.dataRoot, "runtime-v2/toolchains/cache", context.env);
    fs.mkdirSync(path.join(cache, "python"), { recursive: true });
    env.UV_PYTHON_INSTALL_DIR = path.join(cache, "python");
  }
  let python = pythonInVenv(venv, context.platform);
  if (python && fs.existsSync(marker)) {
    const ready = await runManagedSetupCommand(python, verifyArgs, {
      cwd: root, env: inheritedToolEnvironment(env), signal: context.signal,
      timeoutMs: VERIFY_TIMEOUT_MS, spawnImpl: context.spawnImpl, platform: context.platform,
    });
    if (ready.code === 0 && ready.stdout.includes("ok")) {
      return { ok: true, message: `${spec.displayName} is already installed.`, detail: "" };
    }
  }
  // An interrupted repair must not leave the old native install probe valid.
  fs.rmSync(marker, { force: true });
  if (!resolveOnPath("uv", env)) {
    fail("Installing this locked Python environment requires uv. Install uv, then try again.", 409, "setup_uv_missing");
  }
  if (!python) {
    const created = await createPythonEnvironment({
      root, venv, env, signal: context.signal, spawnImpl: context.spawnImpl,
      pythonVersion: spec.pythonVersion, requireUv: true,
    });
    if (isRecord(created)) return created;
    python = created;
  }
  const failed = await installPythonRequirements({
    root,
    python,
    requirementArgs: [
      "--preview-features", "pylock", "--requirements", lock, "--exact", "--require-hashes",
      "--no-build", "--no-config", "--no-sources", "--strict",
    ],
    verifyArgs,
    verifyCwd: root,
    env,
    signal: context.signal,
    spawnImpl: context.spawnImpl,
    label: spec.displayName,
  });
  if (failed) return failed;
  fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
  return { ok: true, message: `${spec.displayName} is installed and ready.`, detail: "" };
}

async function fileMatchesPin(filePath, pin, signal) {
  signal.throwIfAborted();
  const metadata = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!metadata?.isFile() || metadata.isSymbolicLink() || metadata.size !== pin.size) return false;
  return (await fileDigest(filePath, signal)).toUpperCase() === pin.sha256;
}

async function fileDigest(filePath, signal) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

// Older frame installs only have a timestamp. Discover their files once and
// upgrade the marker offline when the complete pinned tree is still present.
async function discoverFrameNames(root, archive, signal) {
  const pending = [archive.prefix.slice(0, -1)];
  const names = [];
  let directories = 0;
  while (pending.length) {
    signal.throwIfAborted();
    if (++directories > archive.frameCount * 8) return [];
    const relative = pending.pop();
    const dir = directPath(path.join(root, relative), "isDirectory", "The reference frame directory");
    for (const entry of await fs.promises.readdir(dir, {withFileTypes:true})) {
      const name = relative + "/" + entry.name;
      if (entry.isDirectory()) pending.push(name);
      else if (entry.isFile() && name.endsWith(".jpg")) names.push(name);
      if (names.length > archive.frameCount) return [];
    }
  }
  return names;
}

async function verifiedFrameNames(root, archive, marker, signal) {
  const metadata = fs.lstatSync(marker, {throwIfNoEntry:false});
  let names;
  try {
    if (metadata?.isFile() && metadata.size <= 1024 * 1024) {
      const saved = fs.readFileSync(marker, "utf8");
      if (saved.startsWith("[")) {
        try { names = JSON.parse(saved); } catch { /* Rediscover the old installation. */ }
      }
    }
    if (!Array.isArray(names)) names = await discoverFrameNames(root, archive, signal);
    if (names.length !== archive.frameCount) return null;
    const tree = crypto.createHash("sha256");
    const sorted = names.slice().sort();
    for (const name of sorted) {
      signal.throwIfAborted();
      if (typeof name !== "string" || !name.startsWith(archive.prefix) || !name.endsWith(".jpg") ||
          /[\\:\0]/u.test(name) || name.split("/").some(part => !part || part === "." || part === "..")) return null;
      const file = directPath(path.join(root, name), "isFile", "The installed reference frame");
      tree.update(name + "\0" + await fileDigest(file, signal) + "\n");
    }
    return tree.digest("hex") === archive.frameTreeSha256 ? sorted : null;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "setup_source_unavailable", "setup_path_indirect"].includes(error.code)) return null;
    throw error;
  }
}

/** Stream one pinned file to disk, hashing as it arrives; the part file only
 * takes the final name once size and SHA-256 match the pin. */
async function downloadPinnedFile(pin, target, context) {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(OPTIONAL_COMPONENT_DOWNLOAD_TIMEOUT_MS)]);
  const response = await context.fetchImpl(pin.url, {
    redirect: "follow",
    signal,
  });
  if (!response.ok || !response.body) {
    rejectSetupDownload(response, `The ${pin.name} download failed with HTTP ${response.status}.`, "setup_download_failed");
  }
  const part = `${target}.${crypto.randomUUID()}.part`;
  const hash = crypto.createHash("sha256");
  let total = 0;
  try {
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _encoding, callback) {
          total += chunk.length;
          if (total > pin.size) {
            callback(new Error(`The ${pin.name} download exceeded its pinned size.`));
            return;
          }
          hash.update(chunk);
          callback(null, chunk);
        },
      }),
      fs.createWriteStream(part, { flags: "wx" }),
      { signal },
    );
    signal.throwIfAborted();
    if (total !== pin.size || hash.digest("hex").toUpperCase() !== pin.sha256) {
      fail(`The ${pin.name} download did not match its pin; nothing was installed.`, 502, "setup_checksum_mismatch");
    }
    renameRuntimeFileSync(part, target);
  } finally {
    fs.rmSync(part, { force: true });
  }
}

/** Unpack the regular files of a ustar archive already verified against its
 * pin. `members` maps archive paths to file names under `target`; `prefix`
 * keeps every member below it at its own relative path. Reads the archive in
 * place, so a 300 MB executable never sits in memory. */
async function extractTar(archivePath, target, { members, prefix }, signal) {
  const fd = await fs.promises.open(archivePath, "r");
  const header = Buffer.alloc(512);
  const chunk = Buffer.alloc(1024 * 1024);
  const field = (start, length) => header.toString("utf8", start, start + length).replace(/\0.*$/su, "");
  let extracted = 0;
  try {
    for (let offset = 0; ; ) {
      signal.throwIfAborted();
      let headerBytes = 0;
      while (headerBytes < header.length) {
        const { bytesRead } = await fd.read(header, headerBytes, header.length - headerBytes, offset + headerBytes);
        if (!bytesRead) break;
        headerBytes += bytesRead;
      }
      if (!headerBytes) break;
      if (headerBytes !== header.length) fail(`The ${path.basename(archivePath)} archive header is truncated.`);
      const name = field(0, 100);
      if (!name) break;
      const size = Number.parseInt(field(124, 12).trim() || "0", 8);
      if (!Number.isSafeInteger(size) || size < 0) fail(`The ${path.basename(archivePath)} archive has an invalid member.`);
      const type = header.toString("utf8", 156, 157);
      if (type === "x" || type === "g" || type === "L" || type === "K") {
        fail(`The ${path.basename(archivePath)} archive uses extended headers; only ustar is accepted.`);
      }
      const ustarPrefix = field(257, 6).startsWith("ustar") ? field(345, 155) : "";
      const member = ustarPrefix ? `${ustarPrefix}/${name}` : name;
      let relative = null;
      if (members) relative = members[member] ?? null;
      else if (member.startsWith(prefix)) relative = member;
      const regular = type === "0" || type === "\0";
      if (regular && relative !== null) {
        if (relative.split("/").some((segment) => !segment || segment === "." || segment === "..") || path.isAbsolute(relative) || relative.includes("\\")) {
          fail(`The ${path.basename(archivePath)} archive member ${member} has an unsafe path.`);
        }
        const destination = path.join(target, ...relative.split("/"));
        if (!pathWithin(target, destination)) fail("The archive member escaped its install root.");
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        const out = await fs.promises.open(destination, "wx");
        try {
          for (let done = 0; done < size; ) {
            signal.throwIfAborted();
            const { bytesRead: read } = await fd.read(chunk, 0, Math.min(chunk.length, size - done), offset + 512 + done);
            if (read <= 0) fail(`The ${path.basename(archivePath)} archive is truncated.`);
            await out.writeFile(chunk.subarray(0, read));
            done += read;
          }
        } finally {
          await out.close();
        }
        extracted += 1;
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
  } finally {
    await fd.close();
  }
  if (extracted === 0) fail(`The ${path.basename(archivePath)} archive held none of the expected files.`);
  return extracted;
}

function isOptionalDownloadRequest({ operation, action }) {
  return Object.hasOwn(OPTIONAL_COMPONENT_DOWNLOADS, operation) && (action === "install" || action === "remove");
}

async function optionalDownloadSetup(operation, action, context) {
  const spec = OPTIONAL_COMPONENT_DOWNLOADS[operation];
  if (!spec) fail("The optional component is unavailable.");
  if (action === "remove") return removeManagedEnvironments(context, operation);
  return installPinnedComponent(operation, spec, context);
}

// A terminated worker can leave gigabytes of staged models. Only reclaim a
// directory bearing this installer's receipt after its process has exited.
async function reclaimStoppedDownloads(target, operation, signal) {
  const parent = path.dirname(target);
  const prefix = `.breadboard-${operation}-download-`;
  for (const entry of await fs.promises.readdir(parent, { withFileTypes: true })) {
    signal.throwIfAborted();
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const match = /^(\d+)-[A-Za-z0-9]{6}$/u.exec(entry.name.slice(prefix.length));
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) continue;
    try { process.kill(pid, 0); continue; } catch (error) { if (error.code !== "ESRCH") continue; }
    const scratch = path.join(parent, entry.name);
    const receipt = path.join(scratch, ".breadboard-download-owner");
    const expected = JSON.stringify({ version: 1, operation, pid, target: path.basename(target) });
    try {
      const metadata = await fs.promises.lstat(receipt);
      if (!metadata.isFile() || metadata.size !== Buffer.byteLength(expected)) continue;
      if (await fs.promises.readFile(receipt, "utf8") !== expected) continue;
      await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      if (!["ENOENT", "EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
    }
  }
}

export async function installPinnedComponent(operation, spec, context) {
  context.signal.throwIfAborted();
  const target = managedPayloadTarget(context.dataRoot, spec.payload, context.env);
  const recovery = restoreInterruptedInstall(target);
  fs.mkdirSync(target, { recursive: true });
  directPath(target, "isDirectory", `${spec.displayName} install root`);
  await reclaimStoppedDownloads(target, operation, context.signal);
  const matches = await Promise.all(spec.files.map(pin => fileMatchesPin(path.join(target, pin.name), pin, context.signal)));
  const marker = optionalComponentReadyMarker(target, operation);
  const hasMarker = fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile();
  const frameArchive = spec.archive?.frameTreeSha256 ? spec.archive : null;
  const frames = frameArchive ? await verifiedFrameNames(target, frameArchive, marker, context.signal) : null;
  if (matches.every(Boolean) && (spec.files.length > 0 || frames)) {
    context.signal.throwIfAborted();
    if (frames) {
      const contents = JSON.stringify(frames);
      if (!hasMarker || fs.statSync(marker).size !== Buffer.byteLength(contents) || fs.readFileSync(marker, "utf8") !== contents) {
        const temporary = marker + "." + crypto.randomUUID() + ".tmp";
        try {
          fs.writeFileSync(temporary, contents, {flag:"wx"});
          renameRuntimeFileSync(temporary, marker);
        } finally { fs.rmSync(temporary, {force:true}); }
      }
    } else if (spec.archive && !hasMarker) {
      fs.writeFileSync(marker, `${new Date().toISOString()}\n`, {flag:"wx"});
    }
    if (!managedPayloadReady(target, spec.payload)) markManagedPayloadReady(context.dataRoot, spec.payload, context.env);
    finishInstallJournal(recovery);
    return {ok: true, message: `${spec.displayName} is already installed.`, detail: ""};
  }
  const scratch = fs.mkdtempSync(path.join(path.dirname(target), `.breadboard-${operation}-download-${process.pid}-`));
  const payload = path.join(scratch, "payload");
  try {
    fs.writeFileSync(path.join(scratch, ".breadboard-download-owner"),
      JSON.stringify({ version: 1, operation, pid: process.pid, target: path.basename(target) }), { flag: "wx" });
    fs.mkdirSync(payload);
    if (spec.archive) {
      const archivePath = path.join(scratch, spec.archive.name);
      const tarPath = spec.archive.gzip ? `${archivePath}.tar` : archivePath;
      await downloadPinnedFile(spec.archive, archivePath, context);
      if (spec.archive.gzip) {
        await pipeline(fs.createReadStream(archivePath), zlib.createGunzip(), fs.createWriteStream(tarPath, { flags: "wx" }), {signal: context.signal});
      }
      await extractTar(tarPath, payload, spec.archive, context.signal);
      for (const pin of spec.files) {
        if (!(await fileMatchesPin(path.join(payload, pin.name), pin, context.signal))) {
          fail(`The ${spec.displayName} archive did not contain the pinned ${pin.name}.`, 502, "setup_checksum_mismatch");
        }
      }
      const stagedMarker = optionalComponentReadyMarker(payload, operation);
      const stagedFrames = frameArchive ? await verifiedFrameNames(payload, frameArchive, stagedMarker, context.signal) : null;
      if (frameArchive && !stagedFrames) fail("The reference frames did not match their pinned release.", 502, "setup_checksum_mismatch");
      fs.writeFileSync(stagedMarker, stagedFrames ? JSON.stringify(stagedFrames) : `${new Date().toISOString()}\n`, {flag:"wx"});
    } else {
      for (const [index, pin] of spec.files.entries()) {
        if (!matches[index]) await downloadPinnedFile(pin, path.join(payload, pin.name), context);
      }
    }
    await copyUnchangedInstallFiles(target, payload, context.signal, path.join(target, BULK_READY_MARKER));
    markStagedManagedPayloadReady(payload, spec.payload);
    context.signal.throwIfAborted();
    replaceDirectDirectory(payload, target, `The ${spec.displayName} install`);
    return {ok: true, message: `${spec.displayName} is installed and ready.`, detail: ""};
  } finally { await fs.promises.rm(scratch, {recursive:true,force:true,maxRetries:3}); }
}

const REMOVABLE_ENVIRONMENTS = new Set([
  "deep-tutor", "deer-flow", "legal", "money-printer", "openexecutive", "shorts", "stock-analyst", "tradingagents", "vibe-trading",
]);

export function managedSetupPayloads(operation, action) {
  if (operation === "subsai" && action === "build-subtitles") return ["runtime-v2/services/subsai/.venv"];
  if (REMOVABLE_ENVIRONMENTS.has(operation) || operation === "matraix" || Object.hasOwn(OPTIONAL_PYTHON_SERVICES, operation)) {
    return [`runtime-v2/services/${operation}/.venv`];
  }
  if (isOptionalDownloadRequest({ operation, action })) return [OPTIONAL_COMPONENT_DOWNLOADS[operation].payload];
  if (operation === "openmontage") return ["runtime-v2/toolchains/openmontage",
    ...(action === "install-dependencies" ? ["runtime-v2/services/openmontage/.venv"] : [])];
  if (operation === "resource2skill") return ["runtime-v2/services/resource2skill/.venv",
    ...(action === "install-web" ? ["runtime-v2/services/resource2skill/browsers"] : [])];
  if (operation === "career-ops") return action === "browsers" ? ["runtime-v2/toolchains/career-ops-browsers"] : [];
  if (operation === "acestep") return [".venv", "source", "uv-cache", "cache"].map(name => `runtime-v2/services/acestep/${name}`);
  return ({
    swarmholler: [SWARMHOLLER_PAYLOAD],
    comfyui: ["runtime-v2/toolchains/comfyui", "runtime-v2/services/comfyui/.venv"],
    "bolt-slides": ["runtime-v2/toolchains/bolt-slides"],
    wardrobe: ["runtime-v2/toolchains/wardrobe"],
    hyperframes: ["hyperframes-cli"], openscience: ["openscience-cli"], openwork: ["openwork-runtime"],
  })[operation] ?? [];
}

export function managedRemovalTargets(serviceId) {
  if (serviceId === "subsai") return [["runtime-v2/services/subsai/.venv"]];
  if (REMOVABLE_ENVIRONMENTS.has(serviceId) || serviceId === "matraix" || Object.hasOwn(OPTIONAL_PYTHON_SERVICES, serviceId)) return [[`runtime-v2/services/${serviceId}/.venv`]];
  if (Object.hasOwn(OPTIONAL_COMPONENT_DOWNLOADS, serviceId)) return [[OPTIONAL_COMPONENT_DOWNLOADS[serviceId].payload]];
  // Only dependency/model leaves are removable. Runtime sources may contain
  // generated work, so retain them along with all state and shared caches.
  return ({
    swarmholler: [[SWARMHOLLER_PAYLOAD]],
    "bolt-slides": [["runtime-v2/toolchains/bolt-slides", "node_modules"]],
    "career-ops": [["runtime-v2/toolchains/career-ops", "node_modules"], ["runtime-v2/toolchains/career-ops-browsers"]],
    hyperframes: [["hyperframes-cli", "node_modules"]],
    openscience: [["openscience-cli", "node_modules"]],
    openwork: [["openwork-runtime", "apps/server/node_modules"], ["openwork-runtime", "node_modules"], ["openwork-runtime", "packages/paths/node_modules"]],
    openmontage: [["runtime-v2/services/openmontage/.venv"], ["runtime-v2/toolchains/openmontage", "remotion-composer/node_modules"]],
    resource2skill: [["runtime-v2/services/resource2skill/.venv"], ["runtime-v2/services/resource2skill/browsers"]],
    wardrobe: [["runtime-v2/toolchains/wardrobe", "node_modules"]],
    acestep: [["runtime-v2/services/acestep/.venv"], ["runtime-v2/services/acestep/source", "checkpoints"]],
  })[serviceId] ?? null;
}

function removeManagedEnvironments(context, serviceId) {
  const leaves = managedRemovalTargets(serviceId);
  if (!leaves) fail("This environment cannot be removed by managed setup.", 400, "setup_operation_unknown");
  const environments = [context.env, { ...context.env, BREADBOARD_BULK_DATA_DIR: "" }];
  const targets = [];
  // Inspect both exact roots before touching either. Remove means remove the
  // selected agent's dependencies, including an older fallback that would
  // otherwise reactivate after the D: environment disappeared.
  for (const [relative, child] of leaves) for (const environment of environments) {
    const payload = managedPayloadTarget(context.dataRoot, relative, environment);
    const target = child ? path.join(payload, ...child.split("/")) : payload;
    if (!pathWithin(payload, target)) fail("The dependency removal escaped its managed payload.");
    if (targets.some(entry => sameRuntimePath(entry.target, target))) continue;
    const recovery = restoreInterruptedInstall(payload);
    const metadata = fs.lstatSync(target, { throwIfNoEntry: false });
    if (metadata?.isSymbolicLink()) fail("The managed dependency directory is redirected.", 400, "setup_path_indirect");
    if (metadata) directPath(target, "isDirectory", "The managed dependency directory");
    const marker = path.join(payload, ".breadboard-bulk-ready.json");
    if (fs.lstatSync(marker, { throwIfNoEntry: false })) directPath(marker, "isFile", "The managed dependency verification marker");
    targets.push({target, relative, environment, recovery, exists: Boolean(metadata)});
  }
  for (const entry of targets) {
    if (fs.existsSync(entry.recovery.journal)) clearInstallJournal(entry.recovery);
    clearManagedPayloadReady(context.dataRoot, entry.relative, entry.environment);
  }
  for (const entry of targets) if (entry.exists) fs.rmSync(entry.target, {recursive: true, force: false});
  return {ok: true, message: targets.some(entry => entry.exists) ? "Downloaded tools removed. Saved work and settings were kept." : "There were no managed tools to remove.", detail: "Shared download caches and runtime source files were kept."};
}

export async function executeManagedSetup(request, options) {
  const canonical = validateManagedSetupRequest(request);
  if (!options || typeof options !== "object") fail("Managed setup context is invalid.");
  const dataRoot = directPath(options.dataRoot, "isDirectory", "The Runtime data root");
  const appRoot = directPath(options.appRoot, "isDirectory", "The Breadboard application root");
  // Runtime V2 launches setup with a locked-down PATH that cannot see the
  // user's own uv, Python or Git (the same gap that broke the MCP installer's
  // Git clone). Widen the real environment the way the user's shell would;
  // bundled runtimes keep priority and an injected env (tests) is left exact.
  const environment = options.env ?? withHostPath(process.env);
  if (!(options.signal instanceof AbortSignal)) fail("Managed setup requires cancellation authority.");
  options.signal.throwIfAborted();
  if (canonical.operation === "google-images" && packagedGoogleImagesRoot(appRoot)) {
    return { ok: true, message: "The bundled Google image search is ready.", detail: "" };
  }
  const protectedEnvironment = MANAGED_SETUP_EXCLUSIVE_OPERATIONS.includes(canonical.operation);
  const usesBulkRoot = protectedEnvironment || canonical.operation === "comfyui" ||
    (canonical.operation === "subsai" && canonical.action === "build-subtitles") ||
    (canonical.operation === "google-images" && canonical.action === "install");
  const bulkRoot = usesBulkRoot ? runtimeBulkDataRoot(dataRoot, environment) : dataRoot;
  const context = {
    dataRoot,
    bulkRoot,
    appRoot,
    env: { ...environment },
    signal: options.signal,
    spawnImpl: options.spawnImpl ?? spawn,
    fetchImpl: options.fetchImpl ?? fetch,
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
  };
  if (protectedEnvironment
    && !["2", "3"].includes(context.env.BREADBOARD_MANAGED_SETUP_EXCLUSION)) {
    fail("Restart Breadboard to activate the updated Runtime before installing, repairing, or removing agent dependencies. Active jobs must finish first.", 409, "setup_runtime_update_required");
  }
  if (protectedEnvironment && canonical.action === "remove") {
    if (!REMOVABLE_ENVIRONMENTS.has(canonical.operation) && context.env.BREADBOARD_MANAGED_SETUP_EXCLUSION !== "3") {
      fail("Restart Breadboard after active jobs finish to activate removal for this agent.", 409, "setup_runtime_update_required");
    }
    return removeManagedEnvironments(context, canonical.operation);
  }
  const payloads = managedSetupPayloads(canonical.operation, canonical.action);
  const optionalDownload = isOptionalDownloadRequest(canonical) || canonical.operation === "swarmholler";
  if (!optionalDownload) for (const relative of payloads) {
    restoreInterruptedInstall(managedPayloadTarget(dataRoot, relative, context.env));
    clearManagedPayloadReady(dataRoot, relative, context.env);
  }
  if (usesBulkRoot && environment.BREADBOARD_BULK_DATA_DIR?.trim()) {
    const cache = managedPayloadTarget(dataRoot, "runtime-v2/toolchains/cache", context.env);
    fs.mkdirSync(cache, { recursive: true });
    directPath(cache, "isDirectory", "The managed dependency cache");
    for (const name of ["uv", "python", "pip", "npm"]) ensureDirectDirectory(path.join(cache, name), "The managed package cache");
    context.env.UV_CACHE_DIR = path.join(cache, "uv");
    context.env.UV_PYTHON_INSTALL_DIR = path.join(cache, "python");
    context.env.PIP_CACHE_DIR = path.join(cache, "pip");
    context.env.npm_config_cache = path.join(cache, "npm");
  }
  const result = await dispatchManagedSetup(canonical, context);
  if (result.ok && !optionalDownload) for (const relative of payloads) markManagedPayloadReady(dataRoot, relative, context.env);
  return result;
}

const SWARMHOLLER_PAYLOAD = "runtime-v2/toolchains/swarmholler";

async function installSwarmholler(context) {
  const target = managedPayloadTarget(context.dataRoot, SWARMHOLLER_PAYLOAD, context.env);
  restoreInterruptedInstall(target);
  if (managedPayloadReady(target, SWARMHOLLER_PAYLOAD)) {
    return { ok: true, message: "The offline book catalog is already installed.", detail: "" };
  }
  const uv = resolveOnPath("uv", context.env);
  if (!uv) fail("Install the Runtime uv toolchain before preparing book search.", 503, "setup_uv_missing");
  const script = directPath(path.join(context.appRoot, "dashboard", "scripts", "swarmholler-setup.py"), "isFile", "Book catalog importer");
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const disk = fs.statfsSync(parent);
  if (disk.bavail * disk.bsize < 6 * 1024 ** 3) {
    fail("Free at least 6 GiB on the large-file drive to build the book catalog.", 409, "setup_disk_space");
  }
  const staging = fs.mkdtempSync(path.join(parent, ".swarmholler-stage-"));
  try {
    const result = await runManagedSetupCommand(uv,
      ["run", "--no-project", "--python", "3.12", "--with", "duckdb==2.0.1", script, staging], {
        cwd: staging, env: inheritedToolEnvironment(context.env), signal: context.signal,
        timeoutMs: 50 * 60_000, spawnImpl: context.spawnImpl,
      });
    if (result.code !== 0) {
      return { ok: false, message: "Book catalog setup failed. Check your connection and free space, then retry.", detail: commandTail(result) };
    }
    context.signal.throwIfAborted();
    markStagedManagedPayloadReady(staging, SWARMHOLLER_PAYLOAD);
    replaceDirectDirectory(staging, target, "The offline book catalog");
    return { ok: true, message: "Downloaded and indexed the offline book catalog.", detail: "" };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function dispatchManagedSetup(canonical, context) {
  if (canonical.operation === "swarmholler") return installSwarmholler(context);
  if (canonical.operation === "audio-analyzer") return audioSetup(canonical.action, context);
  // First-use downloads; "claude-code" also carries the account operations.
  if (isOptionalDownloadRequest(canonical)) return optionalDownloadSetup(canonical.operation, canonical.action, context);
  if (canonical.operation === "claude-code") {
    return claudeAccountOperation(canonical.action, context, canonical.profile);
  }
  if (canonical.operation === "google-images") return googleImagesSetup(canonical.action, context);
  if (canonical.operation === "hyperframes") return hyperframesSetup(context);
  if (canonical.operation === "openscience") return openscienceSetup(context);
  if (canonical.operation === "openwork") return openworkSetup(context);
  if (canonical.operation === "bolt-slides") return boltSlidesSetup(context);
  if (canonical.operation === "wardrobe") return wardrobeSetup(context);
  if (canonical.operation === "career-ops") return careerOpsSetup(canonical.action, context);
  if (canonical.operation === "acestep") {
    const uv = resolveOnPath("uv", context.env);
    if (!uv) fail("Install the Runtime uv toolchain before preparing ACE-Step.",503,"setup_uv_missing");
    const script = directPath(path.join(context.appRoot,"dashboard","scripts","acestep-setup.py"),"isFile","ACE-Step setup entrypoint");
    const result = await runManagedSetupCommand(uv,["run","--no-project","--python","3.11",script,context.dataRoot,uv,context.bulkRoot],{cwd:context.dataRoot,env:inheritedToolEnvironment(context.env),signal:context.signal,timeoutMs:50*60_000,spawnImpl:context.spawnImpl});
    return {ok:result.code===0,message:result.code===0?"ACE-Step environment and turbo model prepared.":"ACE-Step setup failed.",detail:commandTail(result)};
  }
  if (canonical.operation === "comfyui") return comfyUiSetup(context);
  if (canonical.operation === "openmontage") return openMontageSetup(canonical.action, context);
  if (canonical.operation === "resource2skill") {
    return resource2SkillSetup(canonical.action, context);
  }
  if (canonical.operation === "matraix") return matraixSetup(context);
  if (canonical.operation === "subsai") return subsaiSetup(canonical.action, context);
  if (canonical.operation === "deer-flow") return deerFlowSetup(canonical.action, context);
  if (canonical.operation === "vibe-trading") return vibeTradingSetup(canonical.action, context);
  if (canonical.operation === "stock-analyst") return stockAnalystSetup(canonical.action, context);
  if (canonical.operation === "money-printer") return moneyPrinterSetup(canonical.action, context);
  if (Object.hasOwn(OPTIONAL_PYTHON_SERVICES, canonical.operation)) {
    return optionalPythonServiceSetup(canonical.operation, canonical.action, context);
  }
  if (Object.hasOwn(PYTHON_CLONE_SETUPS, canonical.operation)) {
    return managedPythonCloneSetup(canonical.operation, canonical.action, context);
  }
  fail("The managed setup operation is unavailable.", 400, "setup_operation_unknown");
}

export function managedSetupFailure(error) {
  return {
    ok: false,
    message: error instanceof Error ? error.message.slice(0, 8_000) : "Setup failed.",
    detail: "",
    error: {
      code: typeof error?.code === "string" ? error.code.slice(0, 128) : "setup_failed",
      status: Number.isSafeInteger(error?.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 500,
    },
  };
}
