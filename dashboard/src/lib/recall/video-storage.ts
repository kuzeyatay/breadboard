// Video replay is disposable only after the recorder owner opts in. Screenpipe's
// "media" retention also removes audio and stills. Keep it off and expire only
// closed monitor video chunks, using the same eviction fields as its reader.
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";

const DAY = 86_400_000;
const DAY_DIR = /^\d{4}-\d\d-\d\d$/;
const MONITOR = /^compact_monitor_\d+_\d+\.mp4$/;
export const VIDEO_WINDOWS = [0, 7, 14, 30] as const;
export type VideoDays = typeof VIDEO_WINDOWS[number];
export function isVideoDays(value: unknown): value is VideoDays {
  return VIDEO_WINDOWS.some(days => value === days);
}

export function directory(name: string) {
  if (!fs.lstatSync(name).isDirectory()) throw new Error("Invalid Recall directory");
}

export function regular(name: string) {
  const stat = fs.lstatSync(name, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Unexpected Recall file");
  return stat;
}

function policyPath(root: string) {
  directory(root);
  return path.join(root, "video-retention.json");
}

export function videoDays(root: string, owner: number): VideoDays {
  const file = policyPath(root);
  const stat = regular(file);
  if (!stat) return 0;
  if (stat.size > 1024) throw new Error("Invalid video policy");
  const rule = JSON.parse(fs.readFileSync(file, "utf8"));
  if (rule?.version !== 1 || !isVideoDays(rule.days) || rule.owner !== owner) {
    throw new Error("Video policy unavailable for this account");
  }
  return rule.days;
}

export function saveVideoDays(root: string, owner: number, days: VideoDays) {
  if (!Number.isSafeInteger(owner) || owner <= 0 || !isVideoDays(days)) throw new Error("Invalid video policy");
  videoDays(root, owner);
  const target = policyPath(root);
  const tmp = target + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, owner, days }), { flag: "wx", mode: 0o600 });
  try { fs.renameSync(tmp, target); }
  catch (error) { fs.unlinkSync(tmp); throw error; }
}

export function checkedPaths(root: string) {
  directory(root);
  const data = path.join(root, "data");
  directory(data);
  const file = path.join(data, "db.sqlite");
  if (!regular(file) || regular(file + ".quarantine.json")) throw new Error("Recall history unavailable");
  for (const suffix of ["-wal", "-shm", "-journal"]) regular(file + suffix);
  const capture = path.join(data, "data");
  directory(capture);
  const videos = path.join(capture, "data");
  directory(videos);
  return { data, file, videos };
}

// Called only on demand. No scan on the three-second health poll. Report file
// sizes, never paths, titles, or recorded content. No links are followed.
export async function inspectVideoStorage(root: string) {
  const { data, file, videos } = checkedPaths(root);
  const dbBytes = ["", "-wal", "-shm"].reduce((n, suffix) => n + (regular(file + suffix)?.size ?? 0), 0);
  const disk = await fs.promises.statfs(data);
  let videoBytes = 0, imageBytes = 0, videoCount = 0;
  const now = Date.now();
  const estimates = { 0: 0, 7: 0, 14: 0, 30: 0 };
  for (const entry of await fs.promises.readdir(videos, { withFileTypes: true })) {
    if (!entry.isDirectory() || !DAY_DIR.test(entry.name)) continue;
    const folder = path.join(videos, entry.name);
    const names = await fs.promises.readdir(folder);
    for (let i = 0; i < names.length; i += 16) {
      await Promise.all(names.slice(i, i + 16).map(async name => {
        const video = MONITOR.test(name);
        if (!video && !/\.jpe?g$/i.test(name)) return;
        const stat = await fs.promises.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (!stat?.isFile()) return;
        if (!video) { imageBytes += stat.size; return; }
        videoCount++;
        videoBytes += stat.size;
        for (const days of VIDEO_WINDOWS) {
          if (days && stat.mtimeMs < now - days * DAY) estimates[days] += stat.size;
        }
      }));
    }
  }
  return { dbBytes, videoBytes, videoCount, imageBytes, freeBytes: disk.bavail * disk.bsize, estimates };
}

interface Chunk { id: number; file_path: string }

// A crash between a same-volume rename and COMMIT leaves enough information
// to restore a still-referenced clip, or finish a committed eviction. The
// pending name is built from an exact monitor filename, never an arbitrary path.
const PENDING = /^\.expiring-(\d+)-(\d{4}-\d\d-\d\d)-(compact_monitor_\d+_\d+\.mp4)$/;
function recoverPending(db: Database.Database, data: string, videos: string) {
  for (const name of fs.readdirSync(data)) {
    const match = PENDING.exec(name);
    if (!match) continue;
    const pending = path.join(data, name);
    const folder = path.join(videos, match[2]);
    const original = path.join(folder, match[3]);
    db.transaction(() => {
      if (!regular(pending)) return;
      const row = db.prepare("SELECT file_path, evicted_at FROM video_chunks WHERE id = ?")
        .get(match[1]) as { file_path: string; evicted_at: string | null } | undefined;
      if (!row) return;
      if (row.file_path === "" && row.evicted_at) {
        fs.unlinkSync(pending);
      } else if (!row.evicted_at && path.toNamespacedPath(row.file_path) === path.toNamespacedPath(original)) {
        directory(folder);
        if (!regular(original)) fs.renameSync(pending, original);
      }
    }).immediate();
  }
}

const cursors = new Map<string, number>();

// Bound each pass and yield between batches. No long read transaction stalls WAL
// checkpoints. Check every frame again under the write lock, including chunks
// which straddle midnight or an hourly boundary.
export async function expireVideos(
  root: string, owner: number, options: { preview?: boolean; maxFiles?: number } = {},
) {
  const days = videoDays(root, owner);
  const result = { files: 0, bytes: 0, skipped: 0 };
  if (!days) return result;
  const { file, videos, data } = checkedPaths(root);
  const cutoff = Date.now() - days * DAY;
  const latestDay = new Date(cutoff + DAY).toISOString().slice(0, 10);
  const db = new Database(file, { readonly: !!options.preview, fileMustExist: true, timeout: 50 });
  try {
    db.pragma("trusted_schema = OFF");
    if (!options.preview) recoverPending(db, data, videos);
    const batch = db.prepare(`SELECT id, file_path FROM video_chunks WHERE id > ?
      AND evicted_at IS NULL AND file_path <> '' ORDER BY id LIMIT 32`);
    const eligible = db.prepare(`SELECT 1 FROM video_chunks v
      WHERE v.id = ? AND v.file_path = ? AND v.evicted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM video_chunks other WHERE other.id <> v.id AND other.file_path <> ''
        AND replace(other.file_path, char(92), '/') = replace(v.file_path, char(92), '/') COLLATE NOCASE)
      AND EXISTS (SELECT 1 FROM frames WHERE video_chunk_id = v.id)
      AND NOT EXISTS (SELECT 1 FROM frames WHERE video_chunk_id = v.id AND
        (julianday(timestamp) IS NULL OR julianday(timestamp) >= julianday(?, 'unixepoch')))`);
    const mark = options.preview ? null : db.prepare(
      "UPDATE video_chunks SET file_path = '', evicted_at = CURRENT_TIMESTAMP WHERE id = ? AND file_path = ? AND evicted_at IS NULL",
    );
    const evict = db.transaction((chunk: Chunk, name: string, pending: string) => {
      if (!eligible.get(chunk.id, chunk.file_path, cutoff / 1000)) return 0;
      const stat = regular(name);
      if (!stat || !stat.size || stat.mtimeMs >= cutoff) return 0;
      if (mark) {
        if (mark.run(chunk.id, chunk.file_path).changes !== 1) throw new Error("Video changed");
        if (regular(pending)) throw new Error("Unresolved video eviction");
        fs.renameSync(name, pending);
      }
      return stat.size;
    });
    const key = JSON.stringify([root, owner, days]);
    let cursor = options.preview ? 0 : cursors.get(key) ?? 0;
    let scanned = 0;
    for (;;) {
      if (videoDays(root, owner) !== days) break;
      checkedPaths(root);
      const rows = batch.all(cursor) as Chunk[];
      if (!rows.length) {
        if (!options.preview) cursors.delete(key);
        break;
      }
      for (const chunk of rows) {
        cursor = chunk.id;
        const day = path.basename(path.dirname(chunk.file_path));
        const name = path.basename(chunk.file_path);
        if (!DAY_DIR.test(day) || day > latestDay || !MONITOR.test(name)) continue;
        const folder = path.join(videos, day);
        const expected = path.join(folder, name);
        // Build from the trusted root. Never unlink a path supplied by a row.
        if (path.toNamespacedPath(expected) !== path.toNamespacedPath(chunk.file_path)) continue;
        try {
          directory(folder);
          const stat = regular(expected);
          if (!stat || stat.mtimeMs >= cutoff) continue;
          const pending = path.join(data, `.expiring-${chunk.id}-${day}-${name}`);
          let size: number;
          if (options.preview) {
            size = evict.deferred(chunk, expected, pending);
          } else {
            try {
              size = evict.immediate(chunk, expected, pending);
            } catch (error) {
              if (regular(pending)) recoverPending(db, data, videos);
              throw error;
            }
            if (size) fs.unlinkSync(pending);
          }
          if (size) { result.files++; result.bytes += size; }
          if (result.files >= (options.maxFiles ?? 256)) return result;
        } catch (error) {
          if (!["EPERM", "EBUSY", "EACCES", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          result.skipped++;
        }
      }
      scanned += rows.length;
      if (!options.preview && scanned >= 2048) {
        cursors.set(key, cursor);
        return result;
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return result;
  } finally { db.close(); }
}
