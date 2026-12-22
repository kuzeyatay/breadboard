import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Size-bounded per-service log files with a single rotation generation
 * (`<id>.log` -> `<id>.log.1`). A redaction hook keeps secrets out of logs.
 */
export interface LogWriter {
  write(line: string): void;
  readTail(maxLines: number): string[];
  filePath: string;
  close(): void;
}

export interface LogManagerOptions {
  logsDir: string;
  maxBytesPerFile?: number;
  redact?: (line: string) => string;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_TAIL_BYTES = 512 * 1024;
const MAX_PENDING_BYTES = 64 * 1024;
const REOPEN_DELAY_MS = 1_000;

/** Recovery screens and diagnostic reports also open logs from older releases. */
export function readLogTail(file: string): string[] {
  let fd: number | undefined;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1 || !fs.lstatSync(path.dirname(file)).isDirectory()) return [];
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev) return [];
    // Include the preceding byte to distinguish a complete first line from
    // one that starts outside the window, including UTF-8/CRLF boundaries.
    const length = Math.min(stat.size, MAX_TAIL_BYTES + 1);
    const start = stat.size - length;
    const bytes = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const count = fs.readSync(fd, bytes, read, length - read, start + read);
      if (!count) break;
      read += count;
    }
    const chunk = bytes.subarray(0, read);
    const firstBreak = stat.size > MAX_TAIL_BYTES ? chunk.indexOf(10) : -1;
    if (stat.size > MAX_TAIL_BYTES && firstBreak < 0) return [];
    return chunk.toString("utf8", firstBreak + 1).split(/\r?\n/);
  } catch { return []; }
  finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* The volume may have disconnected. */ }
  }
}

export class LogManager {
  private readonly logsDir: string;
  private readonly maxBytes: number;
  private readonly redact: (line: string) => string;
  private readonly writers = new Map<string, LogWriter>();

  constructor(options: LogManagerOptions) {
    this.logsDir = options.logsDir;
    const limit = options.maxBytesPerFile ?? DEFAULT_MAX_BYTES;
    this.maxBytes = Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_MAX_BYTES;
    this.redact = options.redact ?? ((line) => line);
    try { fs.mkdirSync(this.logsDir, { recursive: true }); } catch { /* Writers retry when storage returns. */ }
  }

  get directory(): string {
    return this.logsDir;
  }

  forService(id: string): LogWriter {
    const name = sanitizeId(id);
    const existing = this.writers.get(name);
    if (existing) return existing;
    const filePath = path.join(this.logsDir, `${name}.log`);
    const writer = new FileLogWriter(filePath, this.maxBytes, this.redact);
    this.writers.set(name, writer);
    return writer;
  }

  closeAll(): void {
    for (const writer of this.writers.values()) writer.close();
    this.writers.clear();
  }

  /** Called only by idle housekeeping; current writers keep their handles valid. */
  prune(now = Date.now(), maxBytes = 250 * 1024 * 1024): number {
    const directory = path.resolve(this.logsDir);
    let entries: fs.Dirent[];
    try {
      if (fs.lstatSync(directory).isSymbolicLink()) return 0;
      const actual = fs.realpathSync(directory);
      if ((process.platform === "win32" ? actual.toLowerCase() : actual) !== (process.platform === "win32" ? directory.toLowerCase() : directory)) return 0;
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch { return 0; }
    const files = entries.flatMap(entry => {
      if (!entry.isFile() || !/^[a-zA-Z0-9_-]+\.log(?:\.1)?$/u.test(entry.name)) return [];
      const filePath = path.resolve(directory, entry.name);
      if (path.dirname(filePath) !== directory) return [];
      try {
        const stat = fs.lstatSync(filePath);
        return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 ? [{ filePath, bytes: stat.size, modified: stat.mtimeMs }] : [];
      } catch { return []; }
    }).sort((a,b) => a.modified-b.modified);
    let total = files.reduce((sum,file) => sum+file.bytes,0), released = 0;
    for (const file of files) {
      if (file.modified >= now-10*86400_000 && total <= maxBytes) continue;
      try {
        const writer = [...this.writers.values()].find(candidate => candidate.filePath === file.filePath);
        if (writer instanceof FileLogWriter) {
          if (!writer.clear()) continue;
        } else fs.unlinkSync(file.filePath);
        total -= file.bytes; released += file.bytes;
      } catch { /* Locked logs remain counted, and are retried next idle period. */ }
    }
    return released;
  }
}

function sanitizeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_");
}

class FileLogWriter implements LogWriter {
  readonly filePath: string;
  private readonly maxBytes: number;
  private readonly redact: (line: string) => string;
  private fd: number | null = null;
  private bytes = 0;
  private closed = false;
  private retryAfter = 0;
  private readonly pending: Buffer[] = [];
  private pendingBytes = 0;

  constructor(filePath: string, maxBytes: number, redact: (line: string) => string) {
    this.filePath = filePath;
    this.maxBytes = maxBytes;
    this.redact = redact;
    this.open("a");
  }

  private open(flags: "a" | "w"): boolean {
    try {
      const directory = path.dirname(this.filePath);
      if (!fs.existsSync(directory)) fs.mkdirSync(directory);
      if (!fs.lstatSync(directory).isDirectory()) throw new Error("Log directory unavailable.");
      const before = fs.lstatSync(this.filePath, { throwIfNoEntry: false });
      if (before && (!before.isFile() || before.nlink !== 1)) throw new Error("Log file unavailable.");
      // "w" would truncate before handle validation. Windows append-only
      // handles cannot truncate, so request ordinary write access for clear.
      this.fd = fs.openSync(this.filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT |
        (flags === "a" ? fs.constants.O_APPEND : 0) | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      const opened = fs.fstatSync(this.fd);
      if (!opened.isFile() || opened.nlink !== 1 ||
          (before && (before.ino !== opened.ino || before.dev !== opened.dev))) throw new Error("Log file changed.");
      if (flags === "w") fs.ftruncateSync(this.fd, 0);
      this.bytes = flags === "a" ? opened.size : 0;
      return true;
    } catch {
      this.defer();
      return false;
    }
  }

  private defer(): void {
    this.closeDescriptor();
    this.retryAfter = performance.now() + REOPEN_DELAY_MS;
  }

  write(line: string): void {
    if (this.closed) return;
    const stamp = new Date().toISOString();
    let payload: string;
    try {
      payload = line.length > this.maxBytes ? "" : `${stamp} ${this.redact(line.replace(/\r?\n$/, ""))}\n`;
    } catch {
      // The unredacted input must never reach the fallback.
      return;
    }
    if (!payload || Buffer.byteLength(payload) > this.maxBytes) {
      payload = `${stamp} [Oversized log entry omitted]\n`.slice(0, this.maxBytes);
    }
    // Keep only recent, already-redacted records while storage is away. They
    // remain visible on the failure screen and replay in order on recovery.
    this.flushPending();
    const bytes = Buffer.from(payload);
    const remainder = this.pending.length ? bytes : this.append(bytes);
    if (!remainder) return;
    let record = remainder;
    if (remainder.length > MAX_PENDING_BYTES) {
      record = Buffer.from(`${stamp} [Oversized pending event omitted]\n`);
    } else if (remainder !== bytes && bytes.length > MAX_PENDING_BYTES) {
      // A slice of a partially written large entry still owns the original backing store.
      record = Buffer.from(remainder);
    }
    this.pending.push(record);
    this.pendingBytes += record.length;
    while (this.pendingBytes > MAX_PENDING_BYTES || this.pending.length > 64) this.pendingBytes -= this.pending.shift()!.length;
  }

  private flushPending(): void {
    while (this.pending.length) {
      const first = this.pending[0]!;
      const remainder = this.append(first);
      if (remainder) {
        this.pendingBytes -= first.length - remainder.length;
        this.pending[0] = remainder;
        return;
      }
      this.pendingBytes -= first.length;
      this.pending.shift();
    }
  }

  private append(payload: Buffer): Buffer | null {
    if (this.fd === null && (performance.now() < this.retryAfter || !this.open("a"))) return payload;
    if (this.bytes + payload.length > this.maxBytes && !this.rotate()) return payload;
    if (this.fd === null) return payload;
    let offset = 0;
    try {
      while (offset < payload.length) {
        const n = fs.writeSync(this.fd, payload, offset, payload.length - offset);
        if (!n) throw new Error("No log data written.");
        this.bytes += n;
        offset += n;
      }
      return null;
    } catch {
      this.defer();
      return payload.subarray(offset);
    }
  }

  private rotate(): boolean {
    this.closeDescriptor();
    try {
      fs.renameSync(this.filePath, `${this.filePath}.1`);
    } catch {
      // Preserve both generations while a scanner or another reader holds one.
      this.defer();
      return false;
    }
    return this.open("a");
  }

  clear(): boolean {
    if (this.closed) return false;
    this.closeDescriptor();
    return this.open("w");
  }

  readTail(maxLines: number): string[] {
    if (!(maxLines >= 1)) return [];
    const lines = readLogTail(this.filePath);
    for (const record of this.pending) {
      for (const line of record.toString("utf8").split(/\r?\n/)) if (line) lines.push(line);
    }
    return lines.filter(Boolean).slice(-Math.floor(maxLines));
  }

  close(): void {
    if (!this.closed) this.flushPending();
    this.closed = true;
    this.closeDescriptor();
  }

  private closeDescriptor(): void {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // Already closed.
      }
      this.fd = null;
    }
  }
}
