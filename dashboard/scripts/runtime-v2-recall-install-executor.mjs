import { runtimePathWithin as pathWithin } from "./runtime-v2-paths.mjs";
import { renameRuntimeFileSync } from "./runtime-v2-atomic-file.mjs";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const RECALL_CLI_PACKAGE = "screenpipe";
export const RECALL_CLI_VERSION = "0.4.37";
export const RECALL_INSTALL_TIMEOUT_MS = 30 * 60_000;
export const RECALL_STATUS_HEARTBEAT_MS = 5_000;

const MAX_STATUS_BYTES = 8 * 1024;
const MAX_INSTALL_LOG_BYTES = 8 * 1024;
const PLATFORM_PACKAGES = new Map([
  ["darwin-arm64", "@screenpipe/cli-darwin-arm64"],
  ["darwin-x64", "@screenpipe/cli-darwin-x64"],
  ["linux-x64", "@screenpipe/cli-linux-x64"],
  ["win32-x64", "@screenpipe/cli-win32-x64"],
]);

function fail(message) {
  throw new Error(message);
}

function requireDirectDirectory(directory, label) {
  if (!fs.existsSync(directory)) return;
  const metadata = fs.lstatSync(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    fail(`${label} must be a direct directory.`);
  }
}

function inheritedInstallEnvironment(env) {
  const allowed = [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "SYSTEMROOT",
    "ComSpec",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
    "USERPROFILE",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "ProgramW6432",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
  ];
  const result = {};
  for (const name of allowed) {
    if (typeof env[name] === "string" && env[name]) result[name] = env[name];
  }
  result.NO_COLOR = "1";
  result.npm_config_yes = "true";
  return result;
}

export function recallPlatformPackage(
  platform = process.platform,
  arch = process.arch,
) {
  return PLATFORM_PACKAGES.get(`${platform}-${arch}`) ?? null;
}

export function buildRecallInstallPlan({
  dataRoot,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  execPath = process.execPath,
}) {
  if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot)) {
    fail("The Recall install data root is invalid.");
  }
  const platformPackage = recallPlatformPackage(platform, arch);
  if (!platformPackage) fail("Recall is not supported on this platform.");
  const npmCli = path.join(path.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js");
  const bundledNpmCli = fs.existsSync(npmCli) ? npmCli : null;
  const home = path.resolve(dataRoot, "recall");
  const cliRoot = path.join(home, "cli");
  const statusPath = path.join(home, "install-status.json");
  const binaryPath = path.join(
    cliRoot,
    "node_modules",
    ...platformPackage.split("/"),
    "bin",
    `screenpipe${platform === "win32" ? ".exe" : ""}`,
  );
  const versionPath = path.join(
    cliRoot,
    "node_modules",
    RECALL_CLI_PACKAGE,
    "package.json",
  );
  for (const candidate of [
    home,
    cliRoot,
    statusPath,
    binaryPath,
    versionPath,
  ]) {
    if (!pathWithin(dataRoot, candidate))
      fail("The Recall install path escaped the data root.");
  }
  return {
    home,
    cliRoot,
    statusPath,
    binaryPath,
    versionPath,
    // Node ships npm beside its executable, both on development hosts and in
    // the installed app's bundled runtime. Running npm-cli.js through the
    // current Node needs no PATH lookup, which the runtime scrubs for workers.
    command: bundledNpmCli ? execPath : platform === "win32" ? "npm.cmd" : "npm",
    args: [
      ...(bundledNpmCli ? [bundledNpmCli] : []),
      "install",
      `${RECALL_CLI_PACKAGE}@${RECALL_CLI_VERSION}`,
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
    ],
    shell: !bundledNpmCli && platform === "win32",
    env: inheritedInstallEnvironment(env),
  };
}

export function writeRecallInstallStatus(statusPath, value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    !new Set(["installing", "installed", "error", "interrupted"]).has(
      value.phase,
    ) ||
    typeof value.message !== "string" ||
    !value.message ||
    Buffer.byteLength(value.message, "utf8") > 1_024 ||
    typeof value.startedAt !== "string"
  ) {
    fail("The Recall install status is invalid.");
  }
  const bytes = Buffer.from(
    `${JSON.stringify({
      phase: value.phase,
      message: value.message,
      startedAt: value.startedAt,
      updatedAt: new Date().toISOString(),
      pid: process.pid,
    })}\n`,
    "utf8",
  );
  if (bytes.byteLength > MAX_STATUS_BYTES)
    fail("The Recall install status exceeded its bound.");
  fs.mkdirSync(path.dirname(statusPath), { recursive: true });
  const temporary = `${statusPath}.worker-${process.pid}-${randomUUID()}.pending`;
  try {
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
    renameRuntimeFileSync(temporary, statusPath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function installedVersion(plan) {
  try {
    const metadata = fs.lstatSync(plan.binaryPath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return null;
    const manifestMetadata = fs.lstatSync(plan.versionPath);
    if (
      !manifestMetadata.isFile() ||
      manifestMetadata.isSymbolicLink() ||
      manifestMetadata.size < 2 ||
      manifestMetadata.size > 128 * 1024
    )
      return null;
    const value = JSON.parse(fs.readFileSync(plan.versionPath, "utf8"));
    return typeof value?.version === "string" ? value.version : null;
  } catch {
    return null;
  }
}

function ensureInstallRoot(plan) {
  requireDirectDirectory(plan.home, "The Recall home");
  fs.mkdirSync(plan.home, { recursive: true });
  requireDirectDirectory(plan.cliRoot, "The Recall CLI root");
  fs.mkdirSync(plan.cliRoot, { recursive: true });
  const manifestPath = path.join(plan.cliRoot, "package.json");
  if (!fs.existsSync(manifestPath)) {
    fs.writeFileSync(
      manifestPath,
      `${JSON.stringify(
        {
          name: "breadboard-recall-cli",
          private: true,
          version: "0.0.0",
        },
        null,
        2,
      )}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    );
  } else {
    const metadata = fs.lstatSync(manifestPath);
    if (
      !metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.size > 128 * 1024
    ) {
      fail("The Recall CLI manifest is invalid.");
    }
  }
}

function runNpm(plan, signal, timeoutMs, spawnImpl) {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException("Aborted", "AbortError"),
    );
  }
  return new Promise((resolve, reject) => {
    let childError;
    let timedOut = false;
    let logTail = "";
    const child = spawnImpl(plan.command, plan.args, {
      cwd: plan.cliRoot,
      detached: false,
      windowsHide: true,
      windowsVerbatimArguments: false,
      shell: plan.shell,
      stdio: ["ignore", "pipe", "pipe"],
      env: plan.env,
    });
    const collect = (chunk) => {
      logTail = `${logTail}${String(chunk)}`.slice(-MAX_INSTALL_LOG_BYTES);
    };
    child.stdout?.setEncoding?.("utf8");
    child.stderr?.setEncoding?.("utf8");
    child.stdout?.on?.("data", collect);
    child.stderr?.on?.("data", collect);
    // Both streams are diagnostic. Installation checks the pinned files on disk.
    child.stdout?.on?.("error", () => {});
    child.stderr?.on?.("error", () => {});
    const terminate = () => {
      try {
        child.kill();
      } catch {
        /* Runtime owns the complete tree. */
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
    child.once("close", code => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      } else if (timedOut) {
        reject(new DOMException("Recall install timed out", "TimeoutError"));
      } else if (childError) {
        reject(childError);
      } else {
        resolve({ code, logTail });
      }
    });
  });
}

const RECOVERY_HEADROOM_BYTES = 2 * 1024 ** 3;
const IO_FAULT_CODES = new Set([10, 13]);
const DATABASE_FILES = ["db.sqlite", "db.sqlite-wal", "db.sqlite-shm", "db.sqlite-journal"];

function quarantineCode(marker) {
  let fd;
  try {
    fd = fs.openSync(marker, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_STATUS_BYTES) return null;
    const bytes = Buffer.alloc(stat.size);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== bytes.length) return null;
    const code = JSON.parse(bytes.toString("utf8")).sqlite_code;
    return Number.isInteger(code) ? code & 0xff : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* The volume may have disconnected. */ }
  }
}

// Runs on a worker thread: a check of a multi-GB history takes minutes, and a
// blocked event loop would starve the job heartbeat (15 s) and the status file.
const INTEGRITY_THREAD = `
const { parentPort, workerData } = require("node:worker_threads");
let db;
try {
  const { DatabaseSync } = require("node:sqlite");
  db = new DatabaseSync(workerData.file, { readOnly: true });
  const rows = db.prepare(workerData.full ? "PRAGMA integrity_check(1)" : "PRAGMA quick_check(1)").all();
  parentPort.postMessage(rows.length === 1 && Object.values(rows[0])[0] === "ok" ? "intact" : "damaged");
} catch (error) {
  // "malformed"/"not a database" is a verdict; anything else (locked, no
  // driver) means the history was not checked at all.
  parentPort.postMessage(/malformed|not a database|corrupt/i.test(String(error?.message)) ? "damaged" : "unchecked");
} finally {
  try { db?.close(); } catch {}
}`;

/**
 * Read-only SQLite check; any failure (or a missing driver) is "not proven
 * intact". `full` runs integrity_check, which also proves every index matches
 * its table; quick_check is enough after a rolled-back disk write error.
 */
export async function databaseIntact(file, options) {
  return (await checkDatabase(file, options)) === "intact";
}

/** "intact" | "damaged" | "unchecked" — only "damaged" may set a history aside. */
export async function checkDatabase(file, { full = false, signal } = {}) {
  if (signal?.aborted || !fs.existsSync(file)) return "unchecked";
  const { Worker } = await import("node:worker_threads");
  if (signal?.aborted) return "unchecked";
  return new Promise((resolve) => {
    const worker = new Worker(INTEGRITY_THREAD, { eval: true, workerData: { file, full } });
    const abort = () => { worker.terminate(); resolve("unchecked"); };
    signal?.addEventListener("abort", abort, { once: true });
    const done = (value) => {
      signal?.removeEventListener("abort", abort);
      resolve(["intact", "damaged"].includes(value) ? value : "unchecked");
    };
    worker.once("message", done);
    worker.once("error", () => done("unchecked"));
    worker.once("exit", () => done("unchecked"));
  });
}

export function recallQuarantineMarker(home) {
  return path.join(home, "data", "db.sqlite.quarantine.json");
}

/**
 * After a hard SQLite fault (a full disk is the usual one) the engine marks its
 * database quarantined and exits on every start until `db recover` has run.
 * That command repairs and verifies a working copy, then swaps it in; the
 * faulted original stays beside it. Returns the sentence Settings shows.
 */
async function recoverQuarantinedDatabase(plan, signal, timeoutMs, spawnImpl, availableBytes) {
  const marker = recallQuarantineMarker(plan.home);
  const dataDir = path.dirname(marker);
  signal.throwIfAborted();
  requireDirectDirectory(dataDir, "The Recall history directory");
  const folder = faultArchive(marker);
  requireDirectDirectory(folder, "The Recall recovery directory");
  if (fs.lstatSync(path.join(folder, "db.sqlite"), { throwIfNoEntry: false })) {
    // The database was already moved after a verified corruption. Checking the
    // now-missing live path would otherwise leave quarantine in place forever.
    return setAsideFaultedDatabase(dataDir, marker, folder);
  }
  const size = DATABASE_FILES.reduce((bytes, file) =>
    bytes + (fs.statSync(path.join(dataDir, file), { throwIfNoEntry: false })?.size ?? 0), 0);
  // The repair holds the original and a rebuilt copy at once. Starting it on a
  // nearly full disk would repeat the fault that caused the quarantine.
  const free = availableBytes(dataDir);
  if (free < RECOVERY_HEADROOM_BYTES) {
    return "Recall's history needs a repair, and the disk is too full to do it safely.";
  }
  // The pinned engine quarantines on any hard fault and its `db recover`
  // fails on Windows (sync of a read-only handle). A full disk (13) or failed
  // write (10) is rolled back by SQLite, so quick_check proves it; any other
  // code — SQLITE_CORRUPT (11) has quarantined a history that then passed a
  // full check — needs integrity_check. Either way the check is read-only and
  // needs no free space, so it runs before the space-hungry rebuild.
  const database = path.join(dataDir, "db.sqlite");
  const full = !IO_FAULT_CODES.has(quarantineCode(marker));
  const verdict = await checkDatabase(database, { full, signal });
  signal.throwIfAborted();
  if (verdict === "intact") {
    if (faultArchive(marker) !== folder) fail("Recall's quarantine changed while its history was being checked.");
    renameRuntimeFileSync(marker, path.join(dataDir, `db.sqlite.quarantine.resolved-${Date.now()}-${randomUUID()}.json`));
    return "Recall's history was checked and is intact. Recording resumes.";
  }
  if (verdict === "unchecked") {
    return "Recall's history could not be checked right now. Breadboard will try again later.";
  }
  if (free < 2 * size + RECOVERY_HEADROOM_BYTES) {
    return setAsideFaultedDatabase(dataDir, marker, folder);
  }
  const previousAttempts = new Set(fs.readdirSync(dataDir));
  const result = await runNpm(
    {
      ...plan,
      command: plan.binaryPath,
      args: ["db", "recover"],
      shell: false,
      env: {
        ...plan.env,
        SCREENPIPE_DATA_DIR: dataDir,
        SCREENPIPE_DISABLE_TELEMETRY: "1",
      },
    },
    signal,
    timeoutMs,
    spawnImpl,
  );
  if (result.logTail)
    process.stderr.write(result.logTail.slice(-MAX_INSTALL_LOG_BYTES));
  if (result.code === 0 && !fs.existsSync(marker))
    return "Recall's history was repaired.";
  // Keep interrupted swaps and their source generations for the engine's
  // recovery. A newly created directory containing only scratch is disposable.
  for (const name of fs.readdirSync(dataDir)) {
    if (previousAttempts.has(name) || !/^db-recovery-\d{8}-\d{6}-\d+$/u.test(name)) continue;
    const attempt = path.join(dataDir, name);
    if (!fs.lstatSync(attempt).isDirectory()) continue;
    const files = fs.readdirSync(attempt);
    if (files.length === 1 && files[0] === "working-copy") {
      fs.rmSync(attempt, { recursive: true, force: true });
    }
  }
  if (fs.existsSync(marker)) return setAsideFaultedDatabase(dataDir, marker, folder);
  return "Recall's history was repaired.";
}

// A retry must find the same destination even after the live database is gone.
// The engine's quarantine file stays in place until the last move.
function faultArchive(marker) {
  const stat = fs.lstatSync(marker, { bigint: true });
  if (!stat.isFile()) fail("The Recall quarantine marker must be a regular file.");
  const at = new Date(Number(stat.mtimeMs)).toISOString().replace(/[:.]/gu, "-");
  const identity = createHash("sha256").update(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.mtimeNs}:${stat.size}`).digest("hex").slice(0, 24);
  return path.join(path.dirname(marker), `damaged-history-${at}-${identity}`);
}

/**
 * Last resort when the history is damaged and cannot be rebuilt: move it,
 * with its WAL and marker, into a dated folder beside the data and let the
 * engine start a new database. Nothing is deleted — the old history stays
 * readable by any SQLite tool — but recording no longer stays off forever
 * waiting for a repair the pinned engine cannot perform on Windows.
 */
function setAsideFaultedDatabase(dataDir, marker, folder) {
  if (faultArchive(marker) !== folder) fail("Recall's quarantine changed during recovery.");
  const existing = fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!existing) fs.mkdirSync(folder);
  else if (!existing.isDirectory()) fail("The Recall recovery directory is unavailable.");
  const moves = [];
  for (const name of [...DATABASE_FILES, path.basename(marker)]) {
    const from = path.join(dataDir, name), to = path.join(folder, name);
    const source = fs.lstatSync(from, { throwIfNoEntry: false });
    const archived = fs.lstatSync(to, { throwIfNoEntry: false });
    if ((source && archived) || (source && !source.isFile()) || (archived && !archived.isFile())) {
      fail(`Recall found a recovery conflict for ${name}. Both locations were preserved.`);
    }
    if (!source && !archived && name === "db.sqlite") fail("Recall's damaged database is unavailable.");
    if (source) moves.push({ from, to });
  }
  for (const { from, to } of moves) renameRuntimeFileSync(from, to);
  return `Recall's history was damaged and could not be repaired, so it was set aside in ${path.basename(folder)} and recording starts a new history.`;
}

export async function executeRecallInstall({
  dataRoot,
  signal,
  onStatus = () => undefined,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  timeoutMs = RECALL_INSTALL_TIMEOUT_MS,
  spawnImpl = spawn,
  availableBytes = (directory) => {
    const volume = fs.statfsSync(directory);
    return volume.bavail * volume.bsize;
  },
}) {
  const plan = buildRecallInstallPlan({ dataRoot, platform, arch, env });
  ensureInstallRoot(plan);
  const startedAt = new Date().toISOString();
  const publish = (phase, message) => {
    const status = { phase, message, startedAt };
    writeRecallInstallStatus(plan.statusPath, status);
    onStatus(status);
  };
  // The status file is a heartbeat: Settings reads a quiet one as a dead job.
  let heartbeat;
  const working = (message) => {
    clearInterval(heartbeat);
    publish("installing", message);
    heartbeat = setInterval(() => {
      try { publish("installing", message); }
      catch { /* Retry temporary storage failures at the next heartbeat. */ }
    }, RECALL_STATUS_HEARTBEAT_MS);
    heartbeat.unref?.();
  };
  try {
    const changed = installedVersion(plan) !== RECALL_CLI_VERSION;
    if (changed) {
      working(
        `Downloading the capture engine (${RECALL_CLI_PACKAGE}@${RECALL_CLI_VERSION}).`,
      );
      const result = await runNpm(plan, signal, timeoutMs, spawnImpl);
      if (result.logTail)
        process.stderr.write(result.logTail.slice(-MAX_INSTALL_LOG_BYTES));
      if (result.code !== 0 || installedVersion(plan) !== RECALL_CLI_VERSION) {
        fail("The pinned Recall package did not install successfully.");
      }
    }
    let repair = null;
    if (fs.existsSync(recallQuarantineMarker(plan.home))) {
      working("Repairing Recall's history…");
      repair = await recoverQuarantinedDatabase(
        plan,
        signal,
        timeoutMs,
        spawnImpl,
        availableBytes,
      );
    }
    clearInterval(heartbeat);
    publish(
      "installed",
      repair ?? `Capture engine ${RECALL_CLI_VERSION} installed.`,
    );
    return { installed: true, version: RECALL_CLI_VERSION, changed };
  } catch (error) {
    if (signal.aborted) {
      publish("interrupted", "The capture engine install was interrupted.");
      throw error;
    }
    publish(
      "error",
      "Install failed. Check your network connection and try again.",
    );
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}
