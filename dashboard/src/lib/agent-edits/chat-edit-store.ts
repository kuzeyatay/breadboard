import type Database from "better-sqlite3";
import { formatPatch, structuredPatch } from "diff";
import { isReviewableCodePath, type ChatEditFile, type LiveCodeChanges } from "./code-files.ts";

export interface FileChange {
  path: string;
  fileKey?: string;
  codeArtifact?: boolean;
  before: string | null;
  after: string | null;
}

// Keep source bytes off the transcript, audit trail and model tool results.
// The FK also drops the review when its owning assistant message is deleted.
export function ensureChatEditsSchema(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_code_edits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES conversation_messages(id) ON DELETE CASCADE,
    path TEXT NOT NULL, file_key TEXT NOT NULL, original TEXT, updated TEXT,
    additions INTEGER NOT NULL, deletions INTEGER NOT NULL, patch TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chat_code_edits_owner ON chat_code_edits(message_id, path);`);
  if (!(db.pragma("table_info(chat_code_edits)") as { name: string }[]).some(column => column.name === "file_key")) {
    db.exec("ALTER TABLE chat_code_edits ADD COLUMN file_key TEXT");
    db.exec("UPDATE chat_code_edits SET file_key=path WHERE file_key IS NULL");
  }
}

export function recordChatFileChange(db: Database.Database, conversationId: number, clientMessageId: string, change: FileChange) {
  if ((!change.codeArtifact && !isReviewableCodePath(change.path)) || change.before === change.after) return;
  db.transaction(() => {
    const owner = db.prepare("SELECT id FROM conversation_messages WHERE conversation_id=? AND client_message_id=? AND role='assistant'")
      .get(conversationId, clientMessageId) as { id: number } | undefined;
    if (!owner) return;
    const fileKey = change.fileKey ?? change.path;
    const previous = db.prepare("SELECT id, original, updated FROM chat_code_edits WHERE message_id=? AND file_key=? ORDER BY id DESC LIMIT 1")
      .get(owner.id, fileKey) as { id: number; original: string | null; updated: string | null } | undefined;
    // Merge only contiguous writes. An intervening editor owns its own bytes.
    const adjacent = previous?.updated === change.before ? previous : undefined;
    const before = adjacent ? adjacent.original : change.before;
    const after = change.after;
    if (adjacent) db.prepare("DELETE FROM chat_code_edits WHERE id=?").run(adjacent.id);
    if (before === after) return;
    const patch = structuredPatch(change.path, change.path, before ?? "", after ?? "", "", "", { context: 3, timeout: 80 });
    const lines = patch?.hunks.flatMap(h => h.lines);
    const additions = lines?.filter(l => l.startsWith("+")).length ?? -1;
    const deletions = lines?.filter(l => l.startsWith("-")).length ?? -1;
    const preview = patch && lines?.length ? formatPatch(patch) : patch ? "(Empty file)" : "This change is too large to preview.";
    db.prepare(`INSERT INTO chat_code_edits(message_id, path, file_key, original, updated, additions, deletions, patch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(owner.id, change.path, fileKey, before, after, additions, deletions,
        preview.length <= 96_000 ? preview : preview.slice(0, 96_000) + "\n… (preview truncated)");
  }).immediate();
}

export function listChatFileChanges(
  db: Database.Database,
  conversationId: number,
  canUndo?: (fileKey: string) => boolean,
): ChatEditFile[] {
  const rows = db.prepare(`SELECT e.id, m.client_message_id AS clientMessageId, e.path, e.additions, e.deletions, e.file_key AS fileKey,
    CASE WHEN e.original IS NULL THEN 'added' WHEN e.updated IS NULL THEN 'deleted' ELSE 'modified' END AS status
    FROM conversation_messages m JOIN chat_code_edits e ON e.message_id=m.id
    WHERE m.conversation_id=? ORDER BY e.id`).all(conversationId) as Array<ChatEditFile & { fileKey: string }>;
  return rows.map(({ fileKey, ...file }) => canUndo?.(fileKey) ? { ...file, canUndo: true } : file);
}

export function summarizeChatFileChanges(db: Database.Database, messageId: number): LiveCodeChanges {
  return db.prepare(`SELECT COUNT(DISTINCT file_key) AS filesChanged,
    CASE WHEN MIN(additions) < 0 THEN NULL ELSE COALESCE(SUM(additions), 0) END AS additions,
    CASE WHEN MIN(deletions) < 0 THEN NULL ELSE COALESCE(SUM(deletions), 0) END AS deletions
    FROM chat_code_edits WHERE message_id=?`).get(messageId) as LiveCodeChanges;
}

export interface ChatEditUndoRow {
  path: string;
  fileKey: string;
  original: string | null;
  updated: string | null;
}

export function chatEditUndoRows(db: Database.Database, conversationId: number, ids: number[]): ChatEditUndoRow[] {
  return db.prepare(`SELECT e.path, e.file_key AS fileKey, e.original, e.updated
    FROM chat_code_edits e JOIN conversation_messages m ON e.message_id=m.id
    WHERE m.conversation_id=? AND m.role='assistant' AND e.id IN (SELECT value FROM json_each(?))
    ORDER BY e.id DESC`).all(conversationId, JSON.stringify(ids)) as ChatEditUndoRow[];
}

export function chatFilePatch(db: Database.Database, conversationId: number, id: number): string | undefined {
  return (db.prepare(`SELECT e.patch FROM chat_code_edits e JOIN conversation_messages m ON e.message_id=m.id
    WHERE e.id=? AND m.conversation_id=?`).get(id, conversationId) as { patch: string } | undefined)?.patch;
}
