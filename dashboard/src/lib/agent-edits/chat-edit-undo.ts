import { randomUUID } from "node:crypto";
import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { isReviewableCodePath } from "./code-files.ts";
import type { ChatEditUndoRow } from "./chat-edit-store.ts";

export function chatEditUndoTarget(roots: readonly string[], fileKey: string) {
  if (!path.isAbsolute(fileKey) || /[\0\n\r]/.test(fileKey)) return;
  for (const root of roots) {
    const relative = path.relative(root, fileKey);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
    if (!isReviewableCodePath(relative) || relative.includes(":")) return;
    return { root, relative };
  }
}

// A null state means the file is absent. Undefined means it's unsafe to touch.
function fileState(root: string, relative: string, maxBytes: number) {
  const target = path.join(root, relative);
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return;
    if (current === target) {
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return;
      return { bytes: fs.readFileSync(target), mode: stat.mode & 0o777 };
    }
    if (!stat.isDirectory()) return;
  }
}

function undoFile(root: string, relative: string, original: string | null, updated: string | null) {
  if (!fs.lstatSync(root).isDirectory()) return false;
  const target = path.join(root, relative);
  const before = original === null ? null : Buffer.from(original);
  const after = updated === null ? null : Buffer.from(updated);
  const maxBytes = Math.max(before?.length ?? 0, after?.length ?? 0);
  const matches = (file: ReturnType<typeof fileState>, bytes: Buffer | null) =>
    bytes === null ? file === null : file?.bytes.equals(bytes) === true;
  const state = fileState(root, relative, maxBytes);
  if (matches(state, before)) return true;
  if (!matches(state, after)) return false;
  if (before === null) {
    fs.unlinkSync(target);
    return true;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), `.breadboard-undo-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, before, { flag: "wx", mode: state?.mode ?? 0o644 });
    if (state && process.platform !== "win32") fs.chmodSync(temporary, state.mode);
    if (!matches(fileState(root, relative, maxBytes), after)) return false;
    fs.renameSync(temporary, target);
    return true;
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function undoChatFileChanges(roots: readonly string[], rows: ChatEditUndoRow[]) {
  const byFile = new Map<string, ChatEditUndoRow[]>();
  const restored = new Set<string>();
  const skipped = new Set<string>();
  for (const row of rows) {
    const key = process.platform === "win32" ? row.fileKey.toLowerCase() : row.fileKey;
    const changes = byFile.get(key);
    if (changes) changes.push(row);
    else byFile.set(key, [row]);
  }
  for (const [latest, ...earlier] of byFile.values()) {
    const target = chatEditUndoTarget(roots, latest.fileKey);
    let original = latest.original;
    // The rows are newest first. An intervening editor owns the gap between
    // two receipts that disagree, so leave that file alone.
    const contiguous = earlier.every(change => {
      if (change.updated !== original) return false;
      original = change.original;
      return true;
    });
    try {
      if (target && contiguous && undoFile(target.root, target.relative, original, latest.updated)) {
        restored.add(latest.path);
        continue;
      }
    } catch { /* Continue restoring the other files. */ }
    skipped.add(latest.path);
  }
  return { restored: [...restored], skipped: [...skipped] };
}
