// PDF reader screenshots, kept out of the message rows.
//
// Every PDF Assistant turn attaches a "Current PDF view" PNG (~3 MB as a data
// URL). It used to be stored inline in the metadata of both the question and
// its pending reply, so a 180-message PDF chat held ~177 MB of screenshots and
// every transcript read (polled every few seconds) pulled all of it into the
// dashboard's heap. That pinned the main thread, the watchdog restarted the
// dashboard, and the restart under low commit took the runtime down
// (2026-11-28).
//
// Now the PNG bytes live once, content-addressed, in `chat_pdf_view_captures`.
// The attachment keeps its name, page and size, an empty `dataUrl`, and a
// `pdfViewCapture` pointer. Readers that need the pixels (image inspection,
// upload content) hydrate the pointer back into a data URL. Nothing is deleted:
// the migration copies, verifies the exact data URL round-trips, and only then
// swaps the row; a capture that does not round-trip stays inline.

import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { parseImageDataUrl } from "../image-data-url.ts";

export const PDF_VIEW_CAPTURE_KEY = "pdfViewCapture";
const CAPTURE_ID = /^[0-9a-f]{64}$/;
const MIGRATION_BATCH = 16;

const ready = new WeakSet<Database.Database>();

export function ensurePdfViewCaptureSchema(db: Database.Database): void {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_pdf_view_captures (
      id TEXT PRIMARY KEY,
      mime_type TEXT NOT NULL,
      data BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_pdf_view_capture_migration (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      cursor INTEGER NOT NULL DEFAULT 0,
      complete INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO chat_pdf_view_capture_migration(id, cursor, complete) VALUES (1, 0, 0);
  `);
  ready.add(db);
}

function isPdfViewCapture(item: unknown): item is Record<string, unknown> & { dataUrl: string } {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  return record.type === "image" && record.context === "pdf" &&
    typeof record.dataUrl === "string" && record.dataUrl.length > 0;
}

function hasCapturePointer(item: unknown): item is Record<string, unknown> & { pdfViewCapture: string } {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  return record.type === "image" && typeof record.pdfViewCapture === "string" &&
    CAPTURE_ID.test(record.pdfViewCapture) && !record.dataUrl;
}

/** Stores one screenshot and returns its pointer, or null to keep it inline. */
function storeCapture(db: Database.Database, dataUrl: string, now: number): string | null {
  const parsed = parseImageDataUrl(dataUrl);
  if (!parsed) return null;
  const bytes = Buffer.from(parsed.payload, "base64");
  // Only canonical base64 is moved; anything else would not round-trip exactly.
  if (`data:${parsed.mimeType};base64,${bytes.toString("base64")}` !== dataUrl) return null;
  const id = createHash("sha256").update(dataUrl).digest("hex");
  db.prepare(`INSERT OR IGNORE INTO chat_pdf_view_captures(id, mime_type, data, created_at)
    VALUES (?, ?, ?, ?)`).run(id, parsed.mimeType, bytes, now);
  return readCapture(db, id) === dataUrl ? id : null;
}

function readCapture(db: Database.Database, id: string): string | null {
  const row = db.prepare("SELECT mime_type, data FROM chat_pdf_view_captures WHERE id = ?")
    .get(id) as { mime_type: string; data: Buffer } | undefined;
  return row ? `data:${row.mime_type};base64,${row.data.toString("base64")}` : null;
}

/** The attachment exactly as it was before it was externalized. */
function restoreCapture(db: Database.Database, item: Record<string, unknown> & { pdfViewCapture: string }): unknown {
  const dataUrl = readCapture(db, item.pdfViewCapture);
  if (!dataUrl) return item;
  const { [PDF_VIEW_CAPTURE_KEY]: _pointer, ...rest } = item;
  return { ...rest, dataUrl };
}

function externalizeAttachments(db: Database.Database, attachments: unknown[], now: number): unknown[] | null {
  let changed = false;
  const next = attachments.map((item) => {
    if (!isPdfViewCapture(item)) return item;
    const id = storeCapture(db, item.dataUrl, now);
    if (!id) return item;
    changed = true;
    return { ...item, dataUrl: "", [PDF_VIEW_CAPTURE_KEY]: id };
  });
  return changed ? next : null;
}

/** Message metadata as it should be written: PDF screenshots become pointers. */
export function externalizePdfViewCaptures<T extends Record<string, unknown>>(
  db: Database.Database,
  metadata: T,
  now = Date.now(),
): T {
  if (!Array.isArray(metadata.attachments) || !metadata.attachments.some(isPdfViewCapture)) return metadata;
  ensurePdfViewCaptureSchema(db);
  const attachments = externalizeAttachments(db, metadata.attachments, now);
  return attachments ? { ...metadata, attachments } : metadata;
}

/** A parsed attachments array with screenshot pointers turned back into data URLs. */
export function hydratePdfViewCaptureAttachments(db: Database.Database, attachments: unknown): unknown {
  if (!Array.isArray(attachments) || !attachments.some(hasCapturePointer)) return attachments;
  ensurePdfViewCaptureSchema(db);
  return attachments.map((item) => {
    if (!hasCapturePointer(item)) return item;
    return restoreCapture(db, item);
  });
}

/** Serialized metadata with every screenshot pointer turned back into its data URL. */
export function hydratePdfViewCaptureMetadata(db: Database.Database, metadata: string | null): string | null {
  if (!metadata || !metadata.includes(`"${PDF_VIEW_CAPTURE_KEY}"`)) return metadata;
  let parsed: unknown;
  try { parsed = JSON.parse(metadata); } catch { return metadata; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return metadata;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.attachments)) return metadata;
  ensurePdfViewCaptureSchema(db);
  record.attachments = record.attachments.map((item) => {
    if (!hasCapturePointer(item)) return item;
    return restoreCapture(db, item);
  });
  return JSON.stringify(record);
}

/**
 * Moves inline screenshots already in the database, a small batch at a time,
 * in message-id order. Copy, verify, then compare-and-swap the row, so a
 * message changed meanwhile is left for a later pass and nothing is lost.
 */
export function migratePdfViewCaptures(
  db: Database.Database,
  shouldYield: () => boolean,
  now = Date.now(),
): { moved: number; complete: boolean } {
  ensurePdfViewCaptureSchema(db);
  const state = db.prepare("SELECT cursor, complete FROM chat_pdf_view_capture_migration WHERE id = 1")
    .get() as { cursor: number; complete: number };
  if (state.complete) return { moved: 0, complete: true };
  const ids = db.prepare(`SELECT id FROM conversation_messages WHERE id > ? ORDER BY id LIMIT ?`);
  // instr() runs inside SQLite, so rows without a screenshot never reach the JS heap.
  const candidate = db.prepare(`SELECT metadata FROM conversation_messages WHERE id = ?
    AND instr(metadata, '"context":"pdf"') > 0 AND instr(metadata, '"dataUrl":"data:image/') > 0`);
  const swap = db.prepare(`UPDATE conversation_messages SET metadata = ? WHERE id = ? AND metadata = ?`);
  const saveCursor = db.prepare("UPDATE chat_pdf_view_capture_migration SET cursor = ?, complete = ? WHERE id = 1");
  let cursor = state.cursor, moved = 0;
  while (!shouldYield()) {
    const batch = ids.all(cursor, MIGRATION_BATCH) as Array<{ id: number }>;
    if (!batch.length) {
      saveCursor.run(cursor, 1);
      return { moved, complete: true };
    }
    for (const { id } of batch) {
      if (shouldYield()) break;
      const row = candidate.get(id) as { metadata: string } | undefined;
      if (row) {
        let parsed: unknown;
        try { parsed = JSON.parse(row.metadata); } catch { parsed = null; }
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const next = externalizePdfViewCaptures(db, parsed as Record<string, unknown>, now);
          const serialized = next === parsed ? null : JSON.stringify(next);
          // Swap only when hydrating the new row reproduces the old text exactly.
          if (serialized && hydratePdfViewCaptureMetadata(db, serialized) === row.metadata &&
              swap.run(serialized, id, row.metadata).changes === 1) moved++;
        }
      }
      cursor = id;
    }
    saveCursor.run(cursor, 0);
  }
  return { moved, complete: false };
}
