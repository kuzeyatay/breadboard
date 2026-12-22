import * as fs from "node:fs";
import { freemem } from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isNativeError } from "node:util/types";
import type { WebContents } from "electron";
import { IPC_CHANNELS } from "../shared/ipc-contract";
import { HEAP_SAMPLE_GAP_MS, readHeapUsage, type RendererHeapUsage } from "./renderer-heap-pressure";
import { readMinidump, type MinidumpInfo, type MinidumpProcess } from "./minidump";
import { recentServiceCrashes, type ServiceCrash, type ServicePaths } from "./service-crashes";
import { readBoundedFile } from "./settings-json";

const MAX_AGE = 14 * 24 * 60 * 60_000;
const MAX_DUMPS = 200 * 1024 * 1024;
const OUR_FILES = /^\d{13}-(?:electron|runtime|service|desktop|renderer|child)-[a-f0-9-]{36}\.(?:json|dmp)$/i;
export function isCrashBundleFile(relative: string): boolean {
  // Exclude Crashpad's mutable database, identifiers, private attachments and
  // in-progress writes. Other than our own reports, keep only the dump files.
  const folder = path.dirname(relative);
  if (folder === "Breadboard") return OUR_FILES.test(path.basename(relative));
  return [".", "reports", "pending", "completed"].includes(folder) && /\.dmp$/i.test(relative);
}
const CRASHPAD_NAME = /^[a-f0-9-]{36}\.dmp$/i;
const dumpWarning = "Minidumps can contain private memory. Review before sharing. Breadboard does not upload them.";

// Never persist a URL, a workspace name, a query parameter or a tab title.
export function rendererCategory(address: string, dashboard: string | null) {
  try {
    const url = new URL(address);
    if (url.protocol === "file:") return "local-shell";
    if (!dashboard || !/^https?:$/.test(url.protocol) || url.origin !== new URL(dashboard).origin) return "other";
    switch (url.pathname.split("/")[1]) {
      case "new-tab": case "terminal": return "terminal";
      case "ai-tabs": return "ai";
      case "spaces": return "spaces";
      case "garden": case "gardens": return "garden";
      case "pdf": case "office": case "video": case "design": case "audio": case "open": return "viewer";
      case "browser": return "browser-controls";
      case "code": return "code";
      default: return "dashboard";
    }
  } catch { return "other"; }
}

type RendererContext = { pid?: number; page: ReturnType<typeof rendererCategory> };
const collectionReplies = ["tabs", "services", "history", "history-suggestions", "downloads", "bookmarks"] as const;
type CollectionReply = typeof collectionReplies[number];
type RecentReply = { collection: CollectionReply; rows: number; ageMs: number };
const REPLY_WINDOW_MS = 15_000;
type RendererExit = { pid: number; time: number; file: string; exitCode: number };
const SIMULATED_CRASH = "0x0517a7ed";

function relatedRendererExits(info: MinidumpInfo, exits: RendererExit[]): string[] {
  // Some incomplete Crashpad annotations lack ptype. For those require an
  // Electron executable AND an exact native exception / renderer exit match.
  const missingType = !info.processType && info.exceptionCode &&
    /^(?:breadboard|electron)\.exe$/i.test(info.executable ?? "");
  if (!info.pid || (info.processType !== "renderer" && !missingType)) return [];
  return exits.filter(exit => exit.pid === info.pid &&
    exit.time >= info.timestampMs - 1000 && exit.time <= info.timestampMs + 30_000 &&
    (!info.exceptionCode || (exit.exitCode >>> 0) === Number(info.exceptionCode) ||
      // Electron 43 on Windows reports its forced renderer crash as exit 2
      // while Crashpad records the native exception. Require explicit ptype.
      (info.processType === "renderer" && info.exceptionCode === SIMULATED_CRASH && exit.exitCode === 2)))
    .map(exit => exit.file);
}

interface CrashEvent {
  process: "desktop" | "renderer" | "child" | "runtime";
  reason: string;
  pid?: number;
  exitCode?: number | null;
  signal?: string | null;
  contentsId?: number;
  page?: RendererContext["page"];
  childType?: string;
  phase?: string;
  errorKind?: string;
  errorCode?: string;
  stack?: string;
  evidence?: string[];
  runtimeSha256?: string;
  runtimeStartedAtMs?: number;
  lastRendererHeap?: RendererHeapUsage & { ageMs: number };
  recentCollectionReplies?: RecentReply[];
}

/** Match the local symbol archive without reading the whole executable into memory. */
export async function runtimeFingerprint(executable: string): Promise<string | undefined> {
  try {
    const stat = await fs.promises.lstat(executable);
    if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024 * 1024) return;
    const hash = createHash("sha256");
    const stream = fs.createReadStream(executable, { end: stat.size - 1 });
    for await (const chunk of stream) hash.update(chunk);
    const after = await fs.promises.lstat(executable);
    if (after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs || stream.bytesRead !== stat.size) return;
    return hash.digest("hex");
  } catch { return; }
}

interface ReportOptions {
  root: string;
  version: string;
  windowsDumps?: string;
  memorySaverActive?: boolean;
}

const errorKinds = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "URIError",
  "EvalError", "AggregateError", "AbortError", "TimeoutError", "DOMException",
]);
const errorCodes = new Set([
  "EACCES", "EBUSY", "ECONNREFUSED", "ECONNRESET", "EEXIST", "EIO", "EINVAL",
  "EMFILE", "ENFILE", "ENOENT", "ENOMEM", "ENOSPC", "ENOTDIR", "ENOTFOUND",
  "EPERM", "EPIPE", "EROFS", "ETIMEDOUT", "ABORT_ERR", "ERR_IPC_CHANNEL_CLOSED",
  "ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END", "ERR_INVALID_ARG_TYPE",
  "ERR_OUT_OF_RANGE", "ERR_BUFFER_TOO_LARGE", "ERR_WORKER_OUT_OF_MEMORY",
]);

/** JavaScript can throw any value. Keep the redacted log text separate from the
 * fields that reach a crash report, even when the value cannot be inspected. */
export function desktopFailure(value: unknown) {
  try { return describeDesktopFailure(value); }
  catch { return { report: { errorKind: "unknown" }, diagnostic: "Uninspectable failure" }; }
}

function describeDesktopFailure(value: unknown) {
  const report: Pick<CrashEvent, "errorKind" | "errorCode" | "stack"> = {};
  if (!isNativeError(value)) {
    const type = value === null ? "null" : typeof value;
    report.errorKind = `non-Error (${type})`;
    // Neither instanceof nor Object.prototype.toString is safe for a rejected
    // integration response. A Proxy or Symbol.toStringTag can run arbitrary code.
    const diagnostic = type === "object" ? "non-Error [object Object]"
      : type === "function" || type === "symbol" ? report.errorKind
      : String(value).slice(0, 8000);
    return { report, diagnostic };
  }
  report.errorKind = "Error";
  try {
    const name = value.name;
    if (errorKinds.has(name)) report.errorKind = name;
  } catch { /* User-defined accessors may fail independently. */ }
  const code: unknown = Object.getOwnPropertyDescriptor(value, "code")?.value;
  if (typeof code === "string" && errorCodes.has(code)) report.errorCode = code;
  try {
    const stack = value.stack;
    if (typeof stack === "string") report.stack = stack.slice(0, 12_000);
  } catch { /* A custom Error.prepareStackTrace can itself throw. */ }
  let diagnostic = report.stack?.slice(0, 8000);
  if (!diagnostic) {
    try {
      const message = value.message;
      if (typeof message === "string") diagnostic = message.slice(0, 8000);
    } catch { /* Keep the error category. */ }
  }
  return { report, diagnostic: diagnostic || report.errorKind };
}

// Never include arguments, secrets, URLs or the arbitrary message of an exception.
// Keep just the application source locations, including line and column.
function locations(stack = ""): string[] {
  if (typeof stack !== "string") return [];
  return stack.slice(0, 12_000).split(/\r?\n/).flatMap(line => {
    const match = /^\s*at .*?[/\\]([\w.-]+\.[cm]?[jt]s:\d+:\d+)\)?$/.exec(line);
    return match?.[1] ? [match[1]] : [];
  }).slice(0, 24);
}

const workerStages = new Set([
  "scheduler", "event persistence", "exit snapshot", "cancellation", "failure finalization",
  "completion lookup", "unexpected exit", "completion confirmation", "completion rejection",
  "unlaunched input cleanup", "input cleanup",
]);
const storeFailures = new Set([
  "database busy", "database IO", "disk full", "database access", "database memory",
  "database corrupt", "database constraint", "database error", "file IO", "file validation",
  "generation", "inconsistent state", "stale worker", "event order", "reservation",
  "completion evidence", "state transition", "system memory probe", "admission closed", "store error",
]);
const runtimeCauses = new Map([
  ["database is locked", "Runtime database busy"],
  ["database table is locked", "Runtime database table locked"],
  ["database or disk is full", "Runtime disk full"],
  ["disk I/O error", "Runtime database IO failed"],
  ["database disk image is malformed", "Runtime database corrupt"],
  ["attempt to write a readonly database", "Runtime database read-only"],
  ["the trusted worker registry rejected dispatcher state", "Worker registry rejected dispatcher state"],
  ["trusted filesystem operation failed", "Runtime filesystem unavailable"],
  ["service bootstrap exceeded its bounded readiness deadline", "Service startup timed out"],
  ["the service controller stopped before accepting its authority handoff", "Service controller stopped during startup"],
  ["the service controller violated a lifecycle invariant: durable store contained an unregistered service", "Unregistered service in Runtime database"],
  ["a required Runtime service dependency lease could not be reconciled", "Service dependency release failed"],
  ["the authoritative worker process transition failed", "Worker process transition failed"],
  ["the durable worker scheduler transaction failed", "Worker scheduler transaction failed"],
  ["the worker dispatcher thread stopped unexpectedly", "Worker dispatcher thread stopped"],
  ["the worker dispatcher thread could not be started", "Worker dispatcher thread could not start"],
  ["the authoritative worker did not finish bounded forced cleanup", "Worker cleanup timed out"],
  ["worker launch became uncertain after process creation", "Uncertain worker launch"],
  ["authoritative process supervisor exited before a zero-resident receipt", "Missing supervisor exit receipt"],
  ["authoritative process supervisor control failed", "Supervisor control failed"],
  ["authoritative process supervisor did not exit within its bounded deadline", "Supervisor exit timed out"],
  ["authoritative process supervisor could not be started", "Supervisor could not start"],
]);

// Keep only known OS error numbers. The text before the number is localized
// and can contain filenames, account names, or other private information.
const runtimeFileErrors = new Map([
  ["2", "Runtime file missing"],
  ["3", "Runtime path missing"],
  ["5", "Runtime access denied"],
  ["32", "Runtime sharing violation"],
  ["33", "Runtime lock violation"],
  ["112", "Runtime disk full"],
  ["1224", "Runtime file mapped"],
]);

function runtimeCause(detail: string): string | undefined {
  const label = runtimeCauses.get(detail);
  if (label) return label;
  if (/^runtime time moved backwards from \d{1,20} to \d{1,20}$/.test(detail)) return "Service time moved backwards";
  if (/^required service (?:dashboard|chatmock) did not become ready$/.test(detail)) {
    return detail.includes("dashboard") ? "Dashboard did not become ready" : "ChatMock did not become ready";
  }
  const fileError = / \(os error (\d{1,5})\)$/.exec(detail);
  if (fileError && process.platform === "win32") return runtimeFileErrors.get(fileError[1]!);
  return undefined;
}

export function runtimeFailureEvidence(line: string): string | undefined {
  const allocation = /^memory allocation of (\d{1,20}) bytes failed\b/.exec(line);
  if (allocation) return "Memory allocation failed for " + allocation[1] + " bytes";
  if (/^thread .*panicked at /.test(line)) return "Rust panic";
  if (/^fatal runtime error: stack overflow/.test(line)) return "Stack overflow";
  if (/^breadboard-runtime: the authoritative disposable-worker dispatcher failed/.test(line)) return "Worker dispatcher failed";
  const cause = /^breadboard-runtime:\s+(caused by \[\d+\]|service engine preparation detail|Runtime V2 engine shutdown failed|Runtime V2 engine failed): (.+)$/.exec(line);
  if (cause) {
    const detail = cause[2]!.replace(/^the service controller failed: /, "");
    const label = runtimeCause(detail);
    if (label) return label;
    if (cause[1] === "Runtime V2 engine shutdown failed") return "Service controller shutdown failed";
    if (cause[1] === "Runtime V2 engine failed") return "Service engine failed";
    return undefined;
  }
  if (!line.startsWith("[worker-dispatcher] ")) return;
  const detail = line.slice("[worker-dispatcher] ".length)
    .replace(/^(?:worker lane [\w.-]{1,128}|dispatch loop) ended the generation: /, "");
  const retained = /^retained (claimed-process|resident-process|not-created|not-created-cleanup|residency|before-started|tree-exit|completion|uncertain-launch|pending-worker-event) authority$/.exec(detail);
  if (retained) return "Worker retained " + retained[1] + " authority";
  const failure = /^([a-z ]{1,32}): ([a-zA-Z ]{1,32})$/.exec(detail);
  if (failure && workerStages.has(failure[1]!) && storeFailures.has(failure[2]!)) {
    return "Worker " + failure[1] + " failed (" + failure[2] + ")";
  }
  // Supervisor errors are sometimes nested in a private, multi-cause line.
  // Return only a fixed label, never a lane name, exception message or path.
  for (const part of detail.split(" | caused by: ", 8)) {
    const label = runtimeCause(part) ?? (part.includes(": ") && runtimeCause(part.slice(part.indexOf(": ") + 2)));
    if (label) return label;
  }
  return undefined;
}

function safeDirectory(directory: string): boolean {
  try { return fs.lstatSync(directory).isDirectory(); } catch { return false; }
}

type DumpIdentity = MinidumpProcess & { exitCode: number };
type DumpCopy = {
  fields: { dump: string; minidump: MinidumpInfo; privacy: string; captureKind?: "runtime-stack-snapshot" };
  retire?: () => Promise<void>;
};
function runtimeIdentity(executable: string | undefined, startedAtMs: unknown, exitCode: unknown,
    when: number): DumpIdentity | undefined {
  if (!executable || typeof startedAtMs !== "number" || !Number.isSafeInteger(startedAtMs) ||
      startedAtMs <= 0 || startedAtMs > when || typeof exitCode !== "number" ||
      !Number.isInteger(exitCode) || exitCode < -0x80000000 || exitCode > 0xffffffff || exitCode === 0) return;
  return { executablePaths: [executable], startedAtMs, exitCode: exitCode >>> 0 };
}

// Rebuild late reports from known fields only. An earlier JSON document
// cannot supply a path, arbitrary log line, or another report's metadata.
const runtimeLabels = new Set([
  ...runtimeCauses.values(), ...runtimeFileErrors.values(),
  "Service time moved backwards", "Dashboard did not become ready", "ChatMock did not become ready",
  "Rust panic", "Stack overflow", "Worker dispatcher failed", "Service controller shutdown failed",
  "Service engine failed",
]);
function savedRuntimeLabel(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 128) return false;
  if (runtimeLabels.has(value) || /^Memory allocation failed for \d{1,20} bytes$/.test(value)) return true;
  if (value.startsWith("Worker retained ")) {
    return runtimeFailureEvidence("[worker-dispatcher] " + value.slice(7)) === value;
  }
  const failure = /^Worker ([a-z ]{1,32}) failed \(([a-zA-Z ]{1,32})\)$/.exec(value);
  return !!failure && workerStages.has(failure[1]!) && storeFailures.has(failure[2]!);
}

function savedRuntimeFacts(previous: Record<string, unknown>) {
  const facts: Record<string, unknown> = {};
  for (const key of ["desktopPid", "desktopUptimeSeconds", "desktopRssBytes", "freePhysicalBytes"]) {
    const n = previous[key];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) facts[key] = n;
  }
  for (const key of ["appVersion", "electron", "node", "platform", "architecture"]) {
    const text = previous[key];
    if (typeof text === "string" && /^[\w.+-]{1,64}$/.test(text)) facts[key] = text;
  }
  if (typeof previous.phase === "string" && /^(?:starting|ready|stopping|failed)$/.test(previous.phase)) {
    facts.phase = previous.phase;
  }
  if (typeof previous.memorySaverActive === "boolean") facts.memorySaverActive = previous.memorySaverActive;
  if (typeof previous.runtimeSha256 === "string" && /^[a-f0-9]{64}$/.test(previous.runtimeSha256)) {
    facts.runtimeSha256 = previous.runtimeSha256;
  }
  if (Array.isArray(previous.evidence)) facts.evidence = previous.evidence.slice(0, 8).filter(savedRuntimeLabel);
  return facts;
}

/** Crashpad owns its database. Put only our own reports and PID-matched
 * Runtime and service dumps in the Breadboard subdirectory. Never rotate Crashpad or WER files. */
export class CrashReports {
  readonly directory: string;
  private refreshTimer?: NodeJS.Timeout;
  private serviceTimer?: NodeJS.Timeout;
  private servicePass?: Promise<void>;
  private servicePaths?: ServicePaths;
  private readonly collectingRuntime = new Set<string>();
  private runtimeExecutable?: string;
  private runtimePass?: Promise<void>;
  private serviceScanAt = 0;
  private readonly renderers = new WeakMap<WebContents, RendererContext>();
  private readonly heaps = new Map<number, RendererHeapUsage & { at: number }>();
  private readonly replies = new WeakMap<WebContents, Map<CollectionReply, { pid: number; at: number; rows: number }>>();

  constructor(private readonly options: ReportOptions) {
    this.directory = path.join(options.root, "Breadboard");
  }

  private prepare(): boolean {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    return safeDirectory(this.directory);
  }

  // By render-process-gone the OS PID can already be zero. Keep the PID of
  // the last committed main frame so a dump can identify the affected tabs.
  observeRenderer(contents: WebContents, dashboard: () => string | null): void {
    const committed = () => {
      try {
        const pid = contents.getOSProcessId();
        if (this.renderers.get(contents)?.pid !== pid) this.replies.delete(contents);
        this.renderers.set(contents, {
          pid: pid > 0 ? pid : undefined, page: rendererCategory(contents.getURL(), dashboard()),
        });
      } catch { /* A dying frame can already have lost its OS process. */ }
    };
    contents.on("did-navigate", () => {
      this.replies.delete(contents);
      committed();
    });
    contents.on("dom-ready", committed);
    contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => { if (isMainFrame) committed(); });
    // Reuse the idle-tab sweep's existing preload measurements. Do not query
    // a hung renderer or wait for IPC while handling a crash.
    let ipc: WebContents["ipc"] | undefined;
    try { ipc = contents.ipc; } catch { return; } // Already destroyed during creation.
    ipc?.on(IPC_CHANNELS.heapUsage, (event, _token, value: unknown) => {
      try {
        const usage = readHeapUsage(value);
        const pid = this.renderers.get(contents)?.pid;
        if (!usage || !pid || event.sender !== contents || event.senderFrame !== contents.mainFrame ||
            contents.getOSProcessId() !== pid || usage.limitKiB > 2 ** 30 || usage.usedKiB > 2 ** 30) return;
        this.heaps.delete(pid);
        this.heaps.set(pid, { at: Date.now(), usedKiB: Math.round(usage.usedKiB), limitKiB: Math.round(usage.limitKiB) });
        if (this.heaps.size > 64) this.heaps.delete(this.heaps.keys().next().value!);
      } catch { /* The process can exit between IPC delivery and observation. */ }
    });
    contents.on("render-process-gone", () => {
      // The app and WebContents events both run before the next turn.
      const previous = this.renderers.get(contents);
      setImmediate(() => {
        if (previous?.pid) this.heaps.delete(previous.pid);
        if (previous && this.renderers.get(contents) === previous) {
          this.replies.delete(contents);
          this.renderers.set(contents, { page: previous.page });
        }
      });
    });
  }

  // Electron's native IPC decoder can run out of memory before the preload
  // receives its reply. Keep one count per known collection, never its values.
  noteCollectionReply(contents: WebContents, collection: CollectionReply, rows: number): void {
    try {
      if (!collectionReplies.includes(collection) || !Number.isSafeInteger(rows) || rows < 0) return;
      const pid = this.renderers.get(contents)?.pid;
      if (!pid || contents.getOSProcessId() !== pid) return;
      let replies = this.replies.get(contents);
      if (!replies) this.replies.set(contents, replies = new Map());
      replies.set(collection, { pid, at: Date.now(), rows });
    } catch { /* The requester can disappear while a reply is being built. */ }
  }

  recordRenderer(contents: WebContents, reason: string, exitCode: number): void {
    const context = this.renderers.get(contents);
    const sample = context?.pid ? this.heaps.get(context.pid) : undefined;
    const now = Date.now();
    const ageMs = sample ? now - sample.at : -1;
    const lastRendererHeap = sample && ageMs >= 0 && ageMs <= HEAP_SAMPLE_GAP_MS
      ? { usedKiB: sample.usedKiB, limitKiB: sample.limitKiB, ageMs } : undefined;
    const replies: RecentReply[] = [];
    for (const [collection, reply] of this.replies.get(contents) ?? []) {
      const age = now - reply.at;
      if (reply.pid === context?.pid && age >= 0 && age <= REPLY_WINDOW_MS) {
        replies.push({ collection, rows: reply.rows, ageMs: age });
      }
    }
    this.record({ process: "renderer", reason, exitCode, contentsId: contents.id, ...context, lastRendererHeap,
      recentCollectionReplies: replies.length ? replies.sort((a, b) => a.ageMs - b.ageMs) : undefined });
  }

  // Fatal JS exits do not drain async log queues. Finish the small report before
  // returning, even when normal logging or the Runtime is not initialized yet.
  record(event: CrashEvent, fingerprint?: Promise<string | undefined>): void {
    try {
      if (!this.prepare()) return;
      const now = Date.now();
      const stem = [now, event.process, randomUUID()].join("-");
      const report = {
        occurredAt: new Date(now).toISOString(),
        ...event,
        stack: locations(event.stack),
        appVersion: this.options.version,
        electron: process.versions.electron,
        node: process.versions.node,
        platform: process.platform,
        architecture: process.arch,
        desktopPid: process.pid,
        desktopUptimeSeconds: Math.floor(process.uptime()),
        desktopRssBytes: process.memoryUsage.rss(),
        freePhysicalBytes: freemem(),
        memorySaverActive: this.options.memorySaverActive,
      };
      this.write(stem, report);
      if (fingerprint) {
        // Write immediately, then merge late pipe data or the build fingerprint
        // into this same report without delaying the desktop's recovery path.
        const saved = () => report.evidence?.join("\n");
        const initial = saved();
        const update = () => {
          try {
            if (!safeDirectory(this.directory)) return;
            const current = this.readSummary(stem + ".json");
            // A manual refresh may have attached a late dump after the normal
            // collection window. Never overwrite it with an older draft.
            if (!current || (current.dump && !("dump" in report))) return;
            this.write(stem, report);
          } catch { /* Preserve the original report on a locked or full volume. */ }
        };
        void fingerprint.then(value => {
          if (value) { report.runtimeSha256 = value; update(); }
        }).catch(() => undefined);
        setTimeout(() => { if (saved() !== initial) update(); }, 1000).unref();
      }
      if (event.process === "runtime" && event.pid && (this.options.windowsDumps || this.runtimeExecutable)) {
        const identity = runtimeIdentity(this.runtimeExecutable, event.runtimeStartedAtMs, event.exitCode, now);
        if (identity || !this.runtimeExecutable) this.collectRuntimeDump(stem, event.pid, now, report, identity);
      }
      this.scheduleRefresh();
    } catch { /* Reporting must never block termination or recovery. */ }
  }

  private write(stem: string, report: object): void {
    const file = path.join(this.directory, stem + ".json");
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* Published or unwritable. */ }
    }
  }

  private async copyWindowsDump(stem: string, executable: string, pid: number, when: number,
      identity?: DumpIdentity): Promise<DumpCopy | undefined> {
    // Look up one exact WER filename. Never enumerate a user's Windows dumps.
    const windows = this.options.windowsDumps;
    if (!windows || !safeDirectory(windows)) return;
    const source = path.join(windows, executable + "." + pid + ".dmp");
    return this.copyDump(stem, source, executable, pid, when, identity);
  }

  private async copyRuntimeDump(stem: string, pid: number, when: number, identity?: DumpIdentity) {
    const executable = "breadboard-runtime.exe";
    if (identity && this.servicePaths) {
      const { dataRoot } = this.servicePaths;
      const dir = path.join(dataRoot, "runtime-v2");
      if (safeDirectory(dataRoot) && safeDirectory(dir)) {
        try {
          const source = path.join(dir, "last-runtime-fault.dmp");
          const snapshot = await this.copyDump(stem, source, executable, pid, when,
            { ...identity, runtimeSnapshot: true });
          if (snapshot) return snapshot;
        } catch { /* No handled failure. Windows may have recorded a native exception. */ }
      }
    }
    // A previous attempt can be interrupted between the dump rename and
    // the summary rename. The next generation may already own the slot.
    // Revalidate our exact destination as strictly as an incoming file.
    if (identity) {
      const target = path.join(this.directory, stem + ".dmp");
      try {
        const saved = await this.copyDump(stem, target, executable, pid, when,
          { ...identity, runtimeSnapshot: true });
        if (saved) return saved;
        const windows = await this.copyDump(stem, target, executable, pid, when, identity);
        if (windows) return windows;
      } catch { /* Most failures have no interrupted copy. */ }
    }
    return this.copyWindowsDump(stem, executable, pid, when, identity);
  }

  private async copyDump(stem: string, source: string, executable: string, pid: number, when: number,
      identity?: DumpIdentity): Promise<DumpCopy | undefined> {
    const target = path.join(this.directory, stem + ".dmp");
    const stat = await fs.promises.lstat(source);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_DUMPS ||
        Math.abs(stat.mtimeMs - when) > 120_000) return;
    const info = readMinidump(source, identity);
    if (!info || info.pid !== pid || info.executable?.toLowerCase() !== executable ||
        Math.abs(info.timestampMs - when) >= 120_000 || !safeDirectory(this.directory)) return;
    if (identity && (info.timestampMs < identity.startedAtMs - 1000 || info.timestampMs > when + 2000)) return;
    if (identity?.runtimeSnapshot) {
      if (!info.runtimeFault || info.exceptionCode !== null) return;
    } else if (identity && (Number(info.exceptionCode) !== identity.exitCode ||
        info.timestampMs < when - 30_000)) return;
    const fields: DumpCopy["fields"] = { dump: path.basename(target), minidump: info, privacy: dumpWarning };
    if (identity?.runtimeSnapshot) fields.captureKind = "runtime-stack-snapshot";
    if (source === target) return { fields };

    const tmp = target + "." + randomUUID() + ".tmp";
    try {
      await fs.promises.copyFile(source, tmp, fs.constants.COPYFILE_EXCL);
      // Validate the copy too. WER can rotate/replace a PID's file mid-copy.
      const copied = readMinidump(tmp, identity);
      const size = (await fs.promises.lstat(tmp)).size;
      if (size !== stat.size || copied?.pid !== pid || copied.timestampMs !== info.timestampMs ||
          copied.executable !== info.executable || copied.exceptionCode !== info.exceptionCode ||
          copied.runtimeFault !== info.runtimeFault || copied.threadId !== info.threadId ||
          !safeDirectory(this.directory)) return;
      await fs.promises.rename(tmp, target);
      fields.minidump = copied;
      if (!identity?.runtimeSnapshot) return { fields };
      // Retire only Runtime's transfer slot, after the summary is durable.
      // A new generation may already have published a different snapshot.
      const retire = async () => {
        try {
          const current = await fs.promises.lstat(source);
          if (current.isFile() && current.nlink === 1 && current.dev === stat.dev && current.ino === stat.ino &&
              current.size === stat.size && current.mtimeMs === stat.mtimeMs && safeDirectory(path.dirname(source))) {
            await fs.promises.unlink(source);
          }
        } catch { /* A busy slot is replaced atomically by the next fault. */ }
      };
      return { fields, retire };
    } finally {
      await fs.promises.unlink(tmp).catch(() => undefined);
    }
  }

  private collectRuntimeDump(stem: string, pid: number, when: number, report: object, identity?: DumpIdentity): void {
    this.collectingRuntime.add(stem);
    const collect = async (attempt: number): Promise<void> => {
      try {
        const dump = await this.copyRuntimeDump(stem, pid, when, identity);
        if (dump) {
          this.write(stem, { ...report, ...dump.fields });
          Object.assign(report, dump.fields);
          await dump.retire?.();
          this.collectingRuntime.delete(stem);
          this.prune();
          return;
        }
      } catch { /* Windows may still be writing the dump, or local dumps are disabled. */ }
      if (attempt < 3) setTimeout(() => void collect(attempt + 1), 1500 * (attempt + 1)).unref();
      else this.collectingRuntime.delete(stem);
    };
    void collect(0);
  }

  // The Runtime has already written a bounded, structured receipt when a
  // service exits. Check on status transitions and at launch, without a new
  // poller or any dependency on the service still being available.
  observeServices(paths: ServicePaths, runtimeExecutable?: string): void {
    this.servicePaths = paths;
    this.runtimeExecutable = runtimeExecutable;
    if (runtimeExecutable) this.scheduleRefresh();
    this.scheduleServiceRefresh();
  }

  // WER can finish after the old desktop's final collection timer or exit.
  // Retry previous launches and completed attempts in this session. Never
  // race the active collector or relax the process identity check.
  private async recoverRuntimeDumps(): Promise<void> {
    const executable = this.runtimeExecutable;
    if (!executable) return;
    const files = this.files().filter(file => file.includes("-runtime-") && file.endsWith(".json"));
    for (const file of files.slice(0, 12)) {
      try {
        const when = Number(file.slice(0, 13));
        const stem = file.slice(0, -5);
        if (this.collectingRuntime.has(stem) || when < Date.now() - MAX_AGE) continue;
        const previous = this.readSummary(file);
        if (!previous || previous.process !== "runtime" || previous.reason !== "abnormal-exit" ||
            previous.occurredAt !== new Date(when).toISOString() || previous.dump !== undefined) continue;
        const { pid, runtimeStartedAtMs, exitCode, occurredAt } = previous;
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) continue;
        const identity = runtimeIdentity(executable, runtimeStartedAtMs, exitCode, when);
        if (!identity) continue;
        const dump = await this.copyRuntimeDump(stem, pid, when, identity);
        const current = this.readSummary(file);
        if (dump && current?.occurredAt === occurredAt && current.dump === undefined) {
          this.write(stem, {
            occurredAt, process: "runtime", reason: "abnormal-exit", pid, runtimeStartedAtMs, exitCode,
            signal: null, ...savedRuntimeFacts(current), ...dump.fields,
          });
          await dump.retire?.();
        }
      } catch { /* Missing, incomplete or rotated WER file. Keep the existing summary. */ }
    }
  }

  scheduleServiceRefresh(): void {
    if (!this.options.windowsDumps || !this.servicePaths || this.serviceTimer) return;
    this.serviceTimer = setTimeout(() => {
      this.serviceTimer = undefined;
      void this.refreshServices(false);
    }, 2000);
    this.serviceTimer.unref();
  }

  private async refreshServices(full: boolean): Promise<void> {
    const paths = this.servicePaths;
    if (!paths || !this.options.windowsDumps) return;
    if (this.servicePass) {
      await this.servicePass;
      if (this.servicePass) return this.servicePass;
    }
    const start = Date.now();
    const since = Math.max(start - MAX_AGE, full ? 0 : this.serviceScanAt - 120_000);
    this.servicePass = (async () => {
      if (!this.prepare()) return;
      const files = this.files().filter(file => file.endsWith(".json"));
      const cutoff = Math.max(since, Number(files[63]?.slice(0, 13) ?? 0));
      for (const crash of await recentServiceCrashes(paths, cutoff)) {
        try {
          await this.reportServiceCrash(crash);
        } catch { /* One inaccessible report must not prevent processing another service. */ }
      }
      this.prune();
      this.serviceScanAt = start;
    })().catch(() => undefined).finally(() => { this.servicePass = undefined; });
    return this.servicePass;
  }

  private async reportServiceCrash({ stem, exit, executablePaths }: ServiceCrash): Promise<void> {
    const previous = this.readSummary(stem + ".json");
    // A previous copy may have rotated out under the byte limit. Don't
    // continually reimport it, or copy any paths from previous metadata.
    if (previous?.dump === stem + ".dmp") return;
    const { timestampMs, ...fields } = exit;
    const report = {
      occurredAt: new Date(timestampMs).toISOString(),
      process: "service", reason: "native-exception", ...fields,
    };
    if (!previous) this.write(stem, report);
    const identity = { executablePaths, startedAtMs: timestampMs - exit.uptimeMs, exitCode: exit.exitCode };
    const hosts = new Set(executablePaths.map(file => path.basename(file).toLowerCase()));
    for (const host of hosts) {
      const dump = await this.copyWindowsDump(stem, host, exit.pid, timestampMs, identity);
      if (dump) {
        this.write(stem, { ...report, ...dump.fields });
        this.prune();
        return;
      }
    }
  }

  scheduleRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, 2000);
    this.refreshTimer.unref();
  }

  private readSummary(name: string): Record<string, unknown> | undefined {
    try {
      if (!OUR_FILES.test(name) || !name.endsWith(".json")) return;
      const file = path.join(this.directory, name);
      if (fs.lstatSync(file).nlink !== 1) return;
      const value: unknown = JSON.parse(readBoundedFile(file, 32 * 1024).toString("utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* Missing, partial, linked or oversized metadata is not evidence. */ }
    return;
  }

  private async recentRendererExits(): Promise<RendererExit[]> {
    const exits: RendererExit[] = [];
    for (const file of this.files().filter(name => name.includes("-renderer-") && name.endsWith(".json")).slice(0, 64)) {
      await new Promise<void>(resolve => setImmediate(resolve));
      const value = this.readSummary(file);
      const time = Number(file.slice(0, 13));
      if (value?.process !== "renderer" || value.occurredAt !== new Date(time).toISOString()) continue;
      const { pid, exitCode } = value;
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 ||
          typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < -0x80000000 || exitCode > 0xffffffff) continue;
      exits.push({ pid, time, file, exitCode });
    }
    return exits;
  }

  // Also runs next launch. A native main-process crash can't run a JS handler.
  async refresh(): Promise<void> {
    try {
      if (!this.prepare()) return;
      this.runtimePass ??= this.recoverRuntimeDumps().finally(() => { this.runtimePass = undefined; });
      await this.runtimePass;
      await this.refreshServices(true);
      const exits = await this.recentRendererExits();
      const seen = new Set<string>();
      for (const folder of ["reports", "completed", "pending"]) {
        const directory = path.join(this.options.root, folder);
        if (!safeDirectory(directory)) continue;
        const recent: { name: string; stat: fs.Stats }[] = [];
        for (const name of await fs.promises.readdir(directory)) {
          if (!CRASHPAD_NAME.test(name)) continue;
          try {
            const stat = await fs.promises.lstat(path.join(directory, name));
            if (stat.isFile() && stat.nlink === 1 && Date.now() - stat.mtimeMs <= MAX_AGE) recent.push({ name, stat });
          } catch { /* Rotated since readdir. */ }
        }
        recent.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
        for (const { name, stat } of recent.slice(0, 32)) {
          try {
            const file = path.join(directory, name);
            const stem = [Math.trunc(stat.mtimeMs), "electron", name.slice(0, -4)].join("-");
            if (seen.has(stem)) continue;
            await new Promise<void>(resolve => setImmediate(resolve));
            const previous = this.readSummary(stem + ".json");
            const dump = path.relative(this.directory, file);
            const needsSnapshotLabel = previous?.process === "browser" && !previous.captureKind &&
              (previous.minidump as Partial<MinidumpInfo> | null)?.exceptionCode === SIMULATED_CRASH;
            if (previous?.dump === dump && !needsSnapshotLabel &&
                !exits.some(exit => Math.abs(exit.time - stat.mtimeMs) <= 120_000)) continue;
            const info = readMinidump(file);
            if (!info) continue;
            seen.add(stem);
            const relatedReports = relatedRendererExits(info, exits);
            const processType = info.processType ?? (relatedReports.length ? "renderer" : "electron");
            // Chromium can call DumpWithoutCrashing in a healthy browser.
            // Keep the dump, but don't infer that the desktop exited. A
            // forced renderer crash can have this same exception code.
            const snapshot = info.processType === "browser" && info.exceptionCode === SIMULATED_CRASH;
            if (previous?.dump === dump && previous.process === processType &&
                (!snapshot || previous.captureKind === "diagnostic-snapshot") &&
                JSON.stringify(previous.relatedReports ?? []) === JSON.stringify(relatedReports)) continue;
            // Recreate from the bounded native parser, never merge arbitrary
            // JSON fields or file references from a previous launch.
            this.write(stem, {
              occurredAt: new Date(info.timestampMs).toISOString(),
              process: processType,
              ...(snapshot ? { captureKind: "diagnostic-snapshot", exitStatus: "unknown" } : {}),
              ...(relatedReports.length ? { relatedReports } : {}),
              dump,
              minidump: info,
              privacy: dumpWarning,
            });
          } catch { /* A concurrent Crashpad write can be picked up on the next pass. */ }
        }
      }
      this.prune();
    } catch { /* A read-only profile must still start. */ }
  }

  private files(): string[] {
    return fs.readdirSync(this.directory).filter(file => OUR_FILES.test(file)).sort().reverse();
  }

  recent(): string[] {
    try { return this.files().filter(file => file.endsWith(".json")).slice(0, 12); }
    catch { return []; }
  }

  private prune(): void {
    let count = 0;
    let remaining = MAX_DUMPS;
    for (const name of this.files()) {
      try {
        const file = path.join(this.directory, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) continue;
        if (name.endsWith(".json")) count++;
        if (Date.now() - stat.mtimeMs > MAX_AGE || count > 64 || (name.endsWith(".dmp") && stat.size > remaining)) {
          fs.unlinkSync(file);
        } else if (name.endsWith(".dmp")) remaining -= stat.size;
      } catch { /* Locked reports can be retried later. */ }
    }
  }
}
