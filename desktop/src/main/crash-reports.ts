import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import { readMinidump } from "./minidump";

const MAX_AGE = 14 * 24 * 60 * 60_000;
const MAX_DUMPS = 200 * 1024 * 1024;
const OUR_FILES = /^\d{13}-(?:electron|runtime|desktop|renderer|child)-[a-f0-9-]{36}\.(?:json|dmp)$/i;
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
      case "spaces": return "spaces";
      case "garden": case "gardens": return "garden";
      case "pdf": case "office": case "video": case "design": return "viewer";
      case "browser": return "browser-controls";
      case "code": return "code";
      default: return "dashboard";
    }
  } catch { return "other"; }
}

type RendererContext = { pid?: number; page: ReturnType<typeof rendererCategory> };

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
  stack?: string;
  evidence?: string[];
  runtimeSha256?: string;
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
}

// Never include arguments, secrets, URLs or the arbitrary message of an exception.
// Keep just the application source locations, including line and column.
function locations(stack = ""): string[] {
  return stack.slice(0, 12_000).split(/\r?\n/).flatMap(line => {
    const match = /^\s*at .*?[/\\]([\w.-]+\.[cm]?[jt]s:\d+:\d+)\)?$/.exec(line);
    return match?.[1] ? [match[1]] : [];
  }).slice(0, 24);
}

export function runtimeFailureEvidence(line: string): string | undefined {
  const allocation = /^memory allocation of (\d{1,20}) bytes failed\b/.exec(line);
  if (allocation) return "Memory allocation failed for " + allocation[1] + " bytes";
  if (/^thread .*panicked at /.test(line)) return "Rust panic";
  if (/^fatal runtime error: stack overflow/.test(line)) return "Stack overflow";
  if (/^breadboard-runtime: the authoritative disposable-worker dispatcher failed/.test(line)) return "Worker dispatcher failed";
  if (/^breadboard-runtime:\s+caused by \[\d+\]: a required Runtime service dependency lease could not be reconciled/.test(line)) return "Service dependency release failed";
  return undefined;
}

function safeDirectory(directory: string): boolean {
  try { return fs.lstatSync(directory).isDirectory(); } catch { return false; }
}

/** Crashpad owns its database. Put only our own reports and PID-matched
 * Runtime dumps in the Breadboard subdirectory. Never rotate Crashpad or WER files. */
export class CrashReports {
  readonly directory: string;
  private refreshTimer?: NodeJS.Timeout;
  private readonly renderers = new WeakMap<WebContents, RendererContext>();
  private readonly rendererExits: { pid: number; time: number; file: string }[] = [];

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
        this.renderers.set(contents, {
          pid: pid > 0 ? pid : undefined, page: rendererCategory(contents.getURL(), dashboard()),
        });
      } catch { this.renderers.delete(contents); }
    };
    contents.on("did-navigate", committed);
    contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => { if (isMainFrame) committed(); });
    contents.on("render-process-gone", () => {
      // The app and WebContents events both run before the next turn.
      const previous = this.renderers.get(contents);
      setImmediate(() => {
        if (this.renderers.get(contents) === previous) this.renderers.delete(contents);
      });
    });
  }

  recordRenderer(contents: WebContents, reason: string, exitCode: number): void {
    this.record({ process: "renderer", reason, exitCode, contentsId: contents.id, ...this.renderers.get(contents) });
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
      };
      this.write(stem, report);
      if (event.process === "renderer" && event.pid) {
        this.rendererExits.push({ pid: event.pid, time: now, file: stem + ".json" });
        if (this.rendererExits.length > 64) this.rendererExits.shift();
      }
      if (fingerprint) {
        // Write immediately, then merge late pipe data or the build fingerprint
        // into this same report without delaying the desktop's recovery path.
        const saved = () => report.evidence?.join("\n");
        const initial = saved();
        const update = () => {
          try {
            if (safeDirectory(this.directory) && fs.existsSync(path.join(this.directory, stem + ".json"))) {
              this.write(stem, report);
            }
          } catch { /* Preserve the original report on a locked or full volume. */ }
        };
        void fingerprint.then(value => {
          if (value) { report.runtimeSha256 = value; update(); }
        }).catch(() => undefined);
        setTimeout(() => { if (saved() !== initial) update(); }, 1000).unref();
      }
      if (event.process === "runtime" && event.pid && this.options.windowsDumps) {
        this.collectRuntimeDump(stem, event.pid, now, report);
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

  private collectRuntimeDump(stem: string, pid: number, when: number, report: object): void {
    const source = path.join(this.options.windowsDumps!, "breadboard-runtime.exe." + pid + ".dmp");
    const target = path.join(this.directory, stem + ".dmp");
    const collect = async (attempt: number): Promise<void> => {
      try {
        // Never sweep unrelated Windows dumps. PID reuse, links and stale
        // minidumps must not pull a different process into a diagnostics export.
        const stat = await fs.promises.lstat(source);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_DUMPS ||
            Math.abs(stat.mtimeMs - when) > 120_000) return;
        const info = readMinidump(source);
        if (info && info.pid === pid && info.executable?.toLowerCase() === "breadboard-runtime.exe" &&
            Math.abs(info.timestampMs - when) < 120_000 && safeDirectory(this.directory)) {
          const tmp = target + "." + randomUUID() + ".tmp";
          try {
            await fs.promises.copyFile(source, tmp, fs.constants.COPYFILE_EXCL);
            const copied = readMinidump(tmp);
            const size = (await fs.promises.lstat(tmp)).size;
            if (size === stat.size && copied?.pid === pid && copied.timestampMs === info.timestampMs &&
                copied.executable === info.executable) {
              await fs.promises.rename(tmp, target);
              Object.assign(report, { dump: path.basename(target), minidump: copied, privacy: dumpWarning });
              this.write(stem, report);
              this.prune();
              return;
            }
          } finally {
            await fs.promises.unlink(tmp).catch(() => undefined);
          }
        }
      } catch { /* Windows may still be writing the dump, or local dumps are disabled. */ }
      if (attempt < 3) setTimeout(() => void collect(attempt + 1), 1500 * (attempt + 1)).unref();
    };
    void collect(0);
  }

  scheduleRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, 2000);
    this.refreshTimer.unref();
  }

  // Also runs next launch. A native main-process crash can't run a JS handler.
  async refresh(): Promise<void> {
    try {
      if (!this.prepare()) return;
      for (const folder of ["reports", "completed", "pending"]) {
        const directory = path.join(this.options.root, folder);
        if (!safeDirectory(directory)) continue;
        const recent: { name: string; stat: fs.Stats }[] = [];
        for (const name of await fs.promises.readdir(directory)) {
          if (!CRASHPAD_NAME.test(name)) continue;
          try {
            const stat = await fs.promises.lstat(path.join(directory, name));
            if (stat.isFile() && Date.now() - stat.mtimeMs <= MAX_AGE) recent.push({ name, stat });
          } catch { /* Rotated since readdir. */ }
        }
        recent.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
        for (const { name, stat } of recent.slice(0, 32)) {
          try {
            const file = path.join(directory, name);
            const stem = [Math.trunc(stat.mtimeMs), "electron", name.slice(0, -4)].join("-");
            if (!fs.existsSync(path.join(this.directory, stem + ".json"))) {
              await new Promise<void>(resolve => setImmediate(resolve));
              const info = readMinidump(file);
              if (!info) continue;
              const relatedReports = info.processType === "renderer"
                ? this.rendererExits.filter(exit => exit.pid === info.pid && Math.abs(exit.time - info.timestampMs) <= 30_000)
                  .map(exit => exit.file)
                : [];
              this.write(stem, {
                occurredAt: new Date(info.timestampMs).toISOString(),
                process: info.processType ?? "electron",
                ...(relatedReports.length ? { relatedReports } : {}),
                dump: path.relative(this.directory, file),
                minidump: info,
                privacy: dumpWarning,
              });
            }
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
