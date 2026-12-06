import { sameRuntimePath as samePath, runtimePathWithin as pathWithin } from "./runtime-v2-paths.mjs";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const STRANDED_PROFILE_AGE_MS = 24 * 60 * 60 * 1_000;
// Chromium holds `lockfile` (Windows, delete-on-close) or `SingletonLock`
// (POSIX) for exactly as long as a browser uses the profile. Without one, the
// browser is gone and its throwaway profile is only waste: each is ~350 MB of
// re-downloaded Edge components, and closing a session often fails while the
// browser's helpers still hold files, so a busy day left eight behind. The
// grace covers a browser that has been spawned but not yet taken its lock.
const UNLOCKED_PROFILE_GRACE_MS = 2 * 60 * 1_000;
const PROFILE_LOCKS = ["lockfile", "SingletonLock"];
const CLEANUP_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

function browserHoldsProfile(directory) {
  return PROFILE_LOCKS.some((name) => {
    try {
      return !!fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false });
    } catch {
      return true; // Unreadable: treat as held.
    }
  });
}

function invalidProfile(message) {
  throw Object.assign(new Error(message), {
    status: 500,
    code: "invalid_spotify_playback_configuration",
  });
}

function filesystemError(error, code) {
  return (
    error !== null &&
    typeof error === "object" &&
    error.code === code
  );
}

/**
 * Create each profile segment without ever accepting a link as the winner.
 * `makeDirectory` is injectable solely so the EEXIST race can be reproduced
 * deterministically in a focused test.
 */
export function ensureDirectSpotifyProfile(
  root,
  segments,
  { makeDirectory = (candidate) => fs.mkdirSync(candidate, { recursive: false }) } = {},
) {
  let current = root;
  for (const segment of segments) {
    const candidate = path.join(current, segment);
    if (!pathWithin(root, candidate)) {
      invalidProfile("The Spotify playback profile escaped its data root.");
    }

    const existing = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!existing) {
      try {
        makeDirectory(candidate);
      } catch (error) {
        // A concurrent creator may legitimately win. It receives no trust from
        // EEXIST: the entry is re-read and fully validated below.
        if (!filesystemError(error, "EEXIST")) throw error;
      }
    }

    const metadata = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (
      !metadata ||
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      !samePath(fs.realpathSync.native(candidate), candidate)
    ) {
      invalidProfile("The Spotify playback profile is indirect.");
    }
    current = candidate;
  }
  return current;
}

/**
 * Windows can restore a headless browser outside Runtime's process tree after
 * a reboot. Chromium's singleton lock then makes launches against a reused
 * profile exit immediately. Authentication comes from the local player bridge,
 * so no browser cookies need to survive between playback sessions.
 */
export function createSpotifySessionProfile(root, userId) {
  if (!Number.isSafeInteger(userId) || userId < 1) {
    invalidProfile("The Spotify playback user scope is invalid.");
  }
  const directory = ensureDirectSpotifyProfile(root, [
    "database",
    "spotify-browser-player",
    `user-${userId}`,
    `session-${randomUUID()}`,
  ]);
  // A failed cleanup (a browser still holding files) strands its profile. A
  // sibling whose browser released its lock is stranded; a locked one is only
  // presumed abandoned after a day.
  const parent = path.dirname(directory);
  for (const entry of fs.readdirSync(parent)) {
    if (!/^session-[0-9a-f-]{36}$/u.test(entry)) continue;
    const sibling = path.join(parent, entry);
    if (sibling === directory) continue;
    // Another session can finish its asynchronous cleanup after readdir.
    let metadata;
    try {
      metadata = fs.lstatSync(sibling, { throwIfNoEntry: false });
    } catch (error) {
      if (["EACCES", "EBUSY", "EPERM"].includes(error?.code)) continue;
      throw error;
    }
    if (!metadata?.isDirectory() || metadata.isSymbolicLink()) continue;
    const age = Date.now() - metadata.mtimeMs;
    if (age < (browserHoldsProfile(sibling) ? STRANDED_PROFILE_AGE_MS : UNLOCKED_PROFILE_GRACE_MS)) continue;
    void fs.promises.rm(sibling, { recursive: true, force: true }).catch(() => undefined);
  }
  return {
    directory,
    async cleanup() {
      const metadata = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!metadata) return;
      if (
        !pathWithin(root, directory) ||
        !metadata.isDirectory() ||
        metadata.isSymbolicLink() ||
        !samePath(fs.realpathSync.native(directory), directory)
      ) {
        invalidProfile("The Spotify playback profile is indirect.");
      }
      const remove = () => fs.promises.rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 200,
      });
      try {
        await remove();
      } catch (error) {
        // The browser's helper processes can hold files well past the main
        // process's exit. Try again once they are likely gone, still revalidating
        // the path, rather than leaving the profile for the next launch's sweep.
        const retry = (index) => {
          if (index >= CLEANUP_RETRY_DELAYS_MS.length) return;
          setTimeout(() => {
            // A timer callback must never throw: the folder can vanish between checks.
            try {
              const current = fs.lstatSync(directory, { throwIfNoEntry: false });
              if (!current) return;
              if (!current.isDirectory() || current.isSymbolicLink()
                || !samePath(fs.realpathSync.native(directory), directory)) return;
            } catch {
              return;
            }
            void remove().catch(() => retry(index + 1));
          }, CLEANUP_RETRY_DELAYS_MS[index]).unref();
        };
        retry(0);
        throw error;
      }
    },
  };
}

const PROFILE_PROCESS_SWEEP_TIMEOUT_MS = 15_000;

/**
 * Stop every browser process whose command line names a profile under
 * `directory`. Killing the process Breadboard spawned is not enough: Edge's
 * helper processes, or a browser Edge relaunched by itself, keep running with
 * the same profile. Each one left behind kept ~350 MB of commit and a ~500 MB
 * profile alive, and the service started a new one about every hour.
 * Resolves with the number of processes asked to stop; never rejects.
 */
export function stopSpotifyProfileBrowsers(directory, { spawnImpl = spawn, platform = process.platform } = {}) {
  const needle = path.resolve(directory);
  if (!needle.includes(`${path.sep}spotify-browser-player`)) return Promise.resolve(0);
  return new Promise((resolve) => {
    let child;
    const command = platform === "win32"
      ? [
          path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
          ["-NoProfile", "-NonInteractive", "-Command",
            "$d=$env:BREADBOARD_SPOTIFY_PROFILE_SWEEP; $n=0; " +
            "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe'\" | " +
            "Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($d, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | " +
            "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }; $n"],
        ]
      : ["/bin/ps", ["-axo", "pid=,args="]];
    try {
      child = spawnImpl(command[0], command[1], {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, BREADBOARD_SPOTIFY_PROFILE_SWEEP: needle },
      });
    } catch {
      resolve(0);
      return;
    }
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { if (output.length < 1_000_000) output += chunk; });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, PROFILE_PROCESS_SWEEP_TIMEOUT_MS);
    timer.unref?.();
    const finish = () => {
      clearTimeout(timer);
      if (platform === "win32") {
        resolve(Number.parseInt(output.trim(), 10) || 0);
        return;
      }
      let stopped = 0;
      for (const line of output.split("\n")) {
        const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
        if (!match || !match[2].includes(needle) || Number(match[1]) === process.pid) continue;
        try { process.kill(Number(match[1]), "SIGKILL"); stopped++; } catch {}
      }
      resolve(stopped);
    };
    child.once("error", () => { clearTimeout(timer); resolve(0); });
    child.once("close", finish);
  });
}
