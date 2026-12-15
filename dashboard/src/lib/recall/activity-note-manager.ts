import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { isSensitiveMemoryText } from "../conversations/memory.ts";
import { clearActivityMemory, ensureActivityMemorySchema, type ActivityNote } from "./activity-memory.ts";

const PAGE_SIZE = 12;

export interface SavedActivityNote extends ActivityNote {
  revision: string;
  redacted: boolean;
}

export interface ActivityNotePage {
  longTerm: SavedActivityNote[];
  page: number;
  pages: number;
  total: number;
}

function reject(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

function fields(input: unknown, keys: string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => !keys.includes(key))) {
    reject("Invalid screen memory request.");
  }
  return input as Record<string, unknown>;
}

type StoredNote = ActivityNote & { created_at: string };

// SQLite can reuse a deleted INTEGER PRIMARY KEY. Bind a correction or removal
// to the version the owner saw, even when its sensitive text was withheld.
function revision(note: StoredNote) {
  return createHash("sha256")
    .update(JSON.stringify([note.id, note.day, note.created_at, note.content]))
    .digest("hex");
}

/** Owner-only settings view. Searching saved notes never opens the recorder. */
export function pageActivityNotes(
  userId: number, input: unknown, database: Database.Database,
): ActivityNotePage {
  const { query = "", day = "", page = 1 } = fields(input, ["query", "day", "page"]);
  if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 ||
      typeof query !== "string" || query.length > 120 || typeof day !== "string" ||
      (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0, 10) !== day))) {
    reject("Check the search, date and page number.");
  }
  // User text is literal. Never feed untrusted FTS operators to MATCH.
  const terms = query.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  if (query.trim() && !terms.length) reject("Enter a word or number to search.");
  const match = terms.map((term) => `"${term}"*`).join(" AND ");
  const from = `FROM activity_memory_notes n
    ${match ? "JOIN activity_memory_notes_fts f ON f.rowid = n.id" : ""}
    WHERE n.user_id = ?
    ${day ? "AND n.day = ?" : ""}
    ${match ? "AND activity_memory_notes_fts MATCH ?" : ""}`;
  const params = [userId, ...(day ? [day] : []), ...(match ? [match] : [])];
  ensureActivityMemorySchema(database);
  return database.transaction(() => {
    const total = database.prepare(`SELECT count(*) ${from}`).pluck().get(...params) as number;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const current = Math.min(page, pages);
    const rows = database.prepare(`
      SELECT n.id, n.day, n.content, n.created_at ${from}
      ORDER BY n.day DESC, n.id DESC LIMIT ? OFFSET ?
    `).all(...params, PAGE_SIZE, (current - 1) * PAGE_SIZE) as StoredNote[];
    const longTerm = rows.map((row) => {
      const redacted = isSensitiveMemoryText(row.content);
      return {
        id: row.id, day: row.day, content: redacted ? "" : row.content,
        redacted, revision: revision(row),
      };
    });
    return { longTerm, page: current, pages, total };
  })();
}

/** An empty, ambiguous or stale delete must never fall back to clearing all. */
export function changeActivityNote(
  userId: number, method: "PATCH" | "DELETE", input: unknown, database: Database.Database,
): void {
  const edit = method === "PATCH";
  const body = fields(input, edit ? ["id", "revision", "content"] : ["id", "revision", "confirm"]);
  if (method === "DELETE" && body.confirm === "clear-screen-memory" && Object.keys(body).length === 1) {
    clearActivityMemory(userId, database);
    return;
  }
  const { id } = body;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      typeof body.revision !== "string" || !/^[a-f0-9]{64}$/.test(body.revision) ||
      (!edit && (method !== "DELETE" || body.confirm !== "forget-note"))) {
    reject("Select a note and confirm the change.");
  }
  const content = typeof body.content === "string" ? body.content.trim() : "";
  if (edit && (!content || content.length > 400 || /\p{Cc}/u.test(content))) {
    reject("Write one line of up to 400 characters.");
  }
  if (edit && isSensitiveMemoryText(content)) reject("Remove sensitive information before saving.");

  ensureActivityMemorySchema(database);
  database.transaction(() => {
    const row = database.prepare(`
      SELECT id, day, content, created_at FROM activity_memory_notes WHERE user_id = ? AND id = ?
    `).get(userId, id) as StoredNote | undefined;
    if (!row || revision(row) !== body.revision) {
      reject("This note changed or was removed. Refresh your notes and try again.", 409);
    }
    database.prepare("DELETE FROM activity_memory_notes_fts WHERE rowid = ?").run(id);
    if (edit) {
      database.prepare("UPDATE activity_memory_notes SET content = ? WHERE user_id = ? AND id = ?")
        .run(content, userId, id);
      database.prepare("INSERT INTO activity_memory_notes_fts (rowid, content) VALUES (?, ?)").run(id, content);
    } else {
      database.prepare("DELETE FROM activity_memory_notes WHERE user_id = ? AND id = ?").run(userId, id);
    }
  }).immediate();
}
