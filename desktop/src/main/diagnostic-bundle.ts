/**
 * Diagnostic bundle: one zip the person can attach to a bug report. It holds
 * the same redacted report the startup screen's "Copy diagnostics" produces,
 * the rotated logs (already redacted by the log manager) and recent native
 * crash dumps. Nothing is sent anywhere; the person picks where the file goes.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isCrashBundleFile } from "./crash-reports";

const MAX_LOG_BYTES = 50 * 1024 * 1024;
const MAX_CRASH_DUMP_BYTES = 200 * 1024 * 1024;
const MAX_CRASH_DUMP_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export interface DiagnosticBundleInput {
  destination: string;
  report: unknown;
  logsDir: string;
  crashDumpsDir: string;
}

export interface DiagnosticBundleResult {
  path: string;
  files: number;
}

export async function writeDiagnosticBundle(
  input: DiagnosticBundleInput,
): Promise<DiagnosticBundleResult> {
  const staging = await fs.promises.mkdtemp(path.join(os.tmpdir(), "breadboard-diagnostics-"));
  let archiveDir: string | undefined;
  try {
    await fs.promises.writeFile(
      path.join(staging, "diagnostics.json"),
      JSON.stringify(input.report, null, 2),
    );
    let files = 1 + await copyNewest(input.logsDir, path.join(staging, "logs"), MAX_LOG_BYTES, Infinity);
    files += await copyNewest(
      input.crashDumpsDir,
      path.join(staging, "crash-dumps"),
      MAX_CRASH_DUMP_BYTES,
      MAX_CRASH_DUMP_AGE_MS,
      isCrashBundleFile,
    );
    // Only a completed archive replaces an earlier export on this volume.
    archiveDir = await fs.promises.mkdtemp(path.join(path.dirname(input.destination), ".breadboard-diagnostics-"));
    const archive = path.join(archiveDir, "report.zip");
    await zipDirectory(staging, archive);
    await fs.promises.rename(archive, input.destination);
    return { path: input.destination, files };
  } finally {
    const options = { recursive: true, force: true, maxRetries: 3 };
    try { if (archiveDir) await fs.promises.rm(archiveDir, options); }
    finally { await fs.promises.rm(staging, options); }
  }
}

// Optional evidence can rotate, be locked by its writer, or live on a volume that disconnected.
const unavailableSource = new Set(["ENOENT", "ENOTDIR", "EISDIR", "EACCES", "EPERM", "EBUSY", "ESTALE", "EIO", "ENODEV", "ENXIO", "ELOOP"]);
async function optionalSource<T>(operation: Promise<T>): Promise<T | undefined> {
  try { return await operation; }
  catch (error) {
    if (unavailableSource.has((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

async function copyNewest(
  sourceDir: string,
  targetDir: string,
  budget: number,
  maxAgeMs: number,
  include?: (relative: string) => boolean,
): Promise<number> {
  const now = Date.now();
  const entries: { file: string; stat: fs.Stats }[] = [];
  const directories = [sourceDir];
  while (directories.length) {
    const dir = directories.pop()!;
    if (!(await optionalSource(fs.promises.lstat(dir)))?.isDirectory()) continue;
    const children = await optionalSource(fs.promises.readdir(dir, { withFileTypes: true }));
    for (const child of children ?? []) {
      const file = path.join(dir, child.name);
      if (child.isDirectory()) directories.push(file);
      if (!child.isFile()) continue;
      if (include && !include(path.relative(sourceDir, file))) continue;
      const stat = await optionalSource(fs.promises.lstat(file));
      if (stat?.isFile() && stat.nlink === 1 && stat.size <= budget && now - stat.mtimeMs <= maxAgeMs) {
        entries.push({ file, stat });
      }
    }
  }
  entries.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let files = 0;
  for (const { file, stat } of entries) {
    if (stat.size > budget) continue;
    const target = path.join(targetDir, path.relative(sourceDir, file));
    const written = await copySnapshot(file, target, stat, buffer, file.toLowerCase().endsWith(".dmp"));
    if (written === undefined) continue;
    budget -= written;
    files++;
  }
  return files;
}

async function copySnapshot(file: string, target: string, expected: fs.Stats, buffer: Buffer,
    isDump: boolean): Promise<number | undefined> {
  const source = await optionalSource(fs.promises.open(file,
    fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0)));
  if (!source) return;
  try {
    const opened = await optionalSource(source.stat());
    if (!opened?.isFile() || opened.nlink !== 1 || opened.dev !== expected.dev || opened.ino !== expected.ino) return;
    if (isDump && (!opened.size || opened.size !== expected.size || opened.mtimeMs !== expected.mtimeMs)) return;
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const destination = await fs.promises.open(target, "wx");
    let copied = 0;
    try {
      // An active log can grow during export. Copy at most its enumerated size.
      while (copied < expected.size) {
        const read = await optionalSource(source.read(buffer, 0, Math.min(buffer.length, expected.size - copied), copied));
        if (!read || !read.bytesRead) break;
        await destination.writeFile(buffer.subarray(0, read.bytesRead));
        copied += read.bytesRead;
      }
      // A growing log has a usable prefix. A partial minidump is misleading
      // evidence and may point beyond the end of the exported file.
      if (copied === expected.size) {
        const after = await optionalSource(source.stat());
        if (after?.nlink === 1 && (!isDump ||
            (after.size === expected.size && after.mtimeMs === expected.mtimeMs))) return copied;
      }
    } finally { await destination.close(); }
    await fs.promises.unlink(target);
    return undefined;
  } finally {
    await optionalSource(source.close());
  }
}

/** Windows 10 1803+ ships bsdtar, which writes a zip when told to by the extension. */
function zipDirectory(dir: string, destination: string): Promise<void> {
  const tar =
    process.platform === "win32"
      ? path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe")
      : "tar";
  return new Promise((resolve, reject) => {
    const child = spawn(tar, ["-a", "-c", "-f", destination, "-C", dir, "."], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-4096);
    });
    child.stderr?.on("error", () => { /* The archiver exit status remains authoritative. */ });
    let processError: Error | undefined;
    child.once("error", error => { processError = error; });
    child.on("close", (code) => {
      if (processError) reject(processError);
      else if (code === 0) resolve();
      else reject(new Error(`tar exited with ${code}: ${stderr.trim()}`));
    });
  });
}
