import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { ResolvedPaths } from "./path-resolver";
import { SERVICE_MANIFEST_RELATIVE_PATH } from "./runtime-startup-timeout";
import { readBoundedFile } from "./settings-json";

export type ServicePaths = Pick<ResolvedPaths, "dataRoot" | "runtimeRoot" | "bulkRoot">;

// Native exceptions seen in service processes. Ordinary errors (including
// exit 1 / -1), console shutdown and requested stops stay in Runtime logs.
// A service can raise a real exception as it reaches a memory limit.
const exceptions = new Set([
  0x40000015, 0x80000003, 0xc0000005, 0xc0000017, 0xc000001d, 0xc0000094,
  0xc00000fd, 0xc0000374, 0xc0000409, 0xe0000008, 0xe06d7363,
]);

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Get IDs and host paths only from the program manifest. In particular, never
// use an image path, filename or command line supplied by a log entry.
function serviceImages(paths: ServicePaths): Map<string, string[]> {
  const file = path.join(paths.runtimeRoot, SERVICE_MANIFEST_RELATIVE_PATH);
  const manifest: unknown = JSON.parse(readBoundedFile(file, 256 * 1024).toString("utf8"));
  const images = new Map<string, string[]>();
  if (!record(manifest) || !Array.isArray(manifest.services) || manifest.services.length > 256) return images;
  for (const service of manifest.services) {
    if (!record(service) || typeof service.id !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(service.id)
        || !Array.isArray(service.launchProfiles)) continue;
    const files = new Set<string>();
    for (const profile of service.launchProfiles) {
      if (!record(profile)) continue;
      const relative = profile.allowedExecutable;
      if (typeof relative !== "string" || relative.length > 512 || !/^[\w.@/-]+\.exe$/i.test(relative) ||
          relative.split("/").some(part => !part || part === "." || part === "..")) continue;
      if (profile.executableAuthority === "runtime-root") {
        files.add(path.join(paths.runtimeRoot, relative));
      } else if (profile.executableAuthority === "data-root") {
        files.add(path.join(paths.dataRoot, relative));
        // A managed venv or toolchain can have moved since the crash.
        if (paths.bulkRoot && /^runtime-v2\/(?:services|toolchains)\//.test(relative)) {
          files.add(path.join(paths.bulkRoot, relative));
        }
      }
    }
    if (files.size) images.set(service.id, [...files]);
  }
  return images;
}

function parseExit(line: string, service: string, since: number, now: number) {
  if (line.length > 4096) return;
  let exit: unknown;
  try { exit = JSON.parse(line); } catch { return; }
  if (!record(exit) || exit.service !== service || exit.stopOutcome != null) return;
  const { classification, guardTerminationReason, effectiveHardLimitBytes } = exit;
  if (classification !== "target-exit" && classification !== "resource-exhausted") return;
  if (guardTerminationReason != null && (classification !== "resource-exhausted" ||
      (guardTerminationReason !== "effective-job-limit" && guardTerminationReason !== "system-commit-reserve" &&
       guardTerminationReason !== "system-commit-observation-unavailable"))) return;
  const { pid, generation, timestampMs, uptimeMs, targetExitCode, peakCommitBytes, minFreeSystemCommitBytes } = exit;
  if (!integer(pid) || !pid || pid > 0xffffffff || !integer(generation) || !generation ||
      !integer(timestampMs) || timestampMs < since || timestampMs > now ||
      !integer(uptimeMs) || uptimeMs >= timestampMs ||
      !integer(targetExitCode) || !exceptions.has(targetExitCode)) return;
  return {
    service, generation, pid, timestampMs, uptimeMs, exitCode: targetExitCode, classification,
    guardTerminationReason: guardTerminationReason ?? undefined,
    effectiveHardLimitBytes: integer(effectiveHardLimitBytes) ? effectiveHardLimitBytes : undefined,
    peakCommitBytes: integer(peakCommitBytes) ? peakCommitBytes : undefined,
    minFreeSystemCommitBytes: integer(minFreeSystemCommitBytes) ? minFreeSystemCommitBytes : undefined,
  };
}

type Exit = NonNullable<ReturnType<typeof parseExit>>;
export type ServiceCrash = { stem: string; exit: Exit; executablePaths: string[] };

async function tail(file: string, since: number): Promise<string[]> {
  const before = await fs.promises.lstat(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.mtimeMs < since || before.size > 512 * 1024) return [];
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
    | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const current = await handle.stat({ bigint: true });
    if (current.ino !== before.ino || current.dev !== before.dev || current.nlink !== 1n ||
        !current.isFile() || current.size !== before.size) return [];
    const size = Number(current.size);
    const bytes = Buffer.alloc(Math.min(size, 32 * 1024));
    if ((await handle.read(bytes, 0, bytes.length, size - bytes.length)).bytesRead !== bytes.length) return [];
    const lines = bytes.toString("utf8").split("\n");
    if (size > bytes.length) lines.shift();
    return lines;
  } finally { await handle.close(); }
}

export async function recentServiceCrashes(paths: ServicePaths, since: number): Promise<ServiceCrash[]> {
  const logs = path.join(paths.dataRoot, "logs");
  const directory = path.join(logs, "services");
  for (const dir of [logs, directory]) {
    if (!(await fs.promises.lstat(dir)).isDirectory()) return [];
  }
  const crashes = new Map<string, ServiceCrash>();
  for (const [service, executablePaths] of serviceImages(paths)) {
    try {
      const lines = await tail(path.join(directory, service + ".exits.jsonl"), since);
      const now = Date.now();
      for (const line of lines.reverse()) {
        const exit = parseExit(line, service, since, now);
        if (!exit) continue;
        const id = createHash("sha256").update([service, exit.generation, exit.pid, exit.timestampMs].join(":"))
          .digest("hex").slice(0, 36);
        const stem = [exit.timestampMs, "service", id].join("-");
        crashes.set(stem, { stem, exit, executablePaths });
      }
    } catch { /* Optional, rotated, or currently busy service log. */ }
  }
  return [...crashes.values()].sort((a, b) => b.exit.timestampMs - a.exit.timestampMs).slice(0, 32);
}
