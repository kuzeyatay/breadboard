import fs from "node:fs";
import path from "node:path";
import db from "../db.ts";
import type { GardenFileScope, GardenFileStore } from "../garden-files/store.ts";
import type { GardenFileEntry } from "../garden-files/types.ts";

/**
 * A document attached from disk in the desktop app (a Word file in Downloads, say) keeps
 * the path it came from. When that attachment is opened and edited in Spaces, every save
 * is written back to that file too, so the copy on disk stays the one the user works on.
 *
 * Nothing on disk is ever lost: if the file changed outside Breadboard since the last
 * sync, the save goes beside it as "name (Breadboard).ext" instead of over it.
 */

/** The request header a desktop upload carries its original path in (URI-encoded). */
export const LOCAL_PATH_HEADER = "x-document-local-path";

let ready = false;
function database() {
  if (!ready) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_document_local_paths (user_id INTEGER NOT NULL, blob_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (user_id, blob_id));
      CREATE TABLE IF NOT EXISTS spaces_local_files (file_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, path TEXT NOT NULL, synced_mtime_ms REAL NOT NULL, synced_size INTEGER NOT NULL)`);
    ready = true;
  }
  return db;
}

const extensionOf = (value: string) => path.extname(value).slice(1).toLowerCase();

/** The local path a desktop upload says it came from, kept only when it is a real file of the same format. */
export function rememberChatDocumentLocalPath(userId: number, blobId: string, format: string, header: string | null): void {
  if (!header) return;
  let local = "";
  try { local = decodeURIComponent(header).trim(); } catch { return; }
  if (!local || !path.isAbsolute(local) || extensionOf(local) !== format) return;
  // The path is the user's own file on disk, never part of the program: keep the bundler from tracing it.
  if (!fs.statSync(/* turbopackIgnore: true */ local, { throwIfNoEntry: false })?.isFile()) return;
  database().prepare("INSERT INTO chat_document_local_paths (user_id, blob_id, path) VALUES (?, ?, ?) ON CONFLICT(user_id, blob_id) DO UPDATE SET path = excluded.path")
    .run(userId, blobId, path.resolve(/* turbopackIgnore: true */ local));
}

/** Tie a Spaces copy of an attachment to the file on disk it was attached from, if there was one. */
export function linkSpacesFileToChatDocument(userId: number, blobId: string, fileId: string): void {
  const row = database().prepare("SELECT path FROM chat_document_local_paths WHERE user_id = ? AND blob_id = ?").get(userId, blobId) as { path: string } | undefined;
  if (!row) return;
  const existing = database().prepare("SELECT 1 FROM spaces_local_files WHERE file_id = ?").get(fileId);
  if (existing) return;
  const stat = fs.statSync(row.path, { throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  database().prepare("INSERT INTO spaces_local_files (file_id, user_id, path, synced_mtime_ms, synced_size) VALUES (?, ?, ?, ?, ?)")
    .run(fileId, userId, row.path, stat.mtimeMs, stat.size);
}

/** Where a Spaces file is mirrored on disk, if anywhere. */
export function spacesFileLocalPath(fileId: string): string | null {
  const row = database().prepare("SELECT path FROM spaces_local_files WHERE file_id = ?").get(fileId) as { path: string } | undefined;
  return row?.path ?? null;
}

function sideCopyPath(local: string): string {
  const ext = path.extname(local), base = local.slice(0, local.length - ext.length);
  for (let index = 1; ; index++) {
    const candidate = `${base} (Breadboard${index > 1 ? ` ${index}` : ""})${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

/** After a Spaces save: write the file's current version to its linked file on disk. */
export function mirrorSpacesFileToLocal(store: GardenFileStore, scope: GardenFileScope, entry: GardenFileEntry | null | undefined): void {
  if (!entry || entry.kind !== "file" || entry.deletedAt) return;
  const link = database().prepare("SELECT path, synced_mtime_ms, synced_size FROM spaces_local_files WHERE file_id = ?").get(entry.id) as { path: string; synced_mtime_ms: number; synced_size: number } | undefined;
  if (!link) return;
  try {
    const source = store.content(scope, entry.id).path;
    const current = fs.statSync(link.path, { throwIfNoEntry: false });
    const changedOutside = current?.isFile() && (Math.abs(current.mtimeMs - link.synced_mtime_ms) > 1 || current.size !== link.synced_size);
    const target = changedOutside ? sideCopyPath(link.path) : link.path;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Write beside the target and swap it in, so a crash mid-write never leaves half a document.
    const temporary = path.join(path.dirname(target), `.${path.basename(target)}.breadboard-${process.pid}.tmp`);
    fs.copyFileSync(source, temporary);
    fs.renameSync(temporary, target);
    const written = fs.statSync(target);
    // A side copy becomes the linked file from here on; the original is left as the user changed it.
    database().prepare("UPDATE spaces_local_files SET path = ?, synced_mtime_ms = ?, synced_size = ? WHERE file_id = ?")
      .run(target, written.mtimeMs, written.size, entry.id);
  } catch (error) {
    console.warn(`[spaces] Could not save ${entry.name} back to ${link.path}:`, error instanceof Error ? error.message : error);
  }
}
