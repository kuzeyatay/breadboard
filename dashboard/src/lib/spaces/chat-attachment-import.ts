import "server-only";

import fs from "node:fs";
import db from "../db.ts";
import { findDocumentBlob } from "../conversations/document-blob-store.ts";
import { createOwnedGarden } from "../garden-creation.ts";
import { GardenFileError } from "../garden-files/store.ts";
import type { GardenFileEntry } from "../garden-files/types.ts";
import { OFFICE_FOLDER, officeKindForName } from "../office/types.ts";
import { ownedGardenScope } from "./garden-save.ts";
import { linkSpacesFileToChatDocument } from "./local-file-links.ts";

import { SPACES_ROOT_DESCRIPTION, SPACES_ROOT_NAME } from "./root-garden.ts";

export { SPACES_ROOT_NAME };

/** True for a stored chat document that opens in a Spaces editor (Word, Excel, PowerPoint, OpenDocument). PDFs keep their reader. */
export function chatDocumentOpensInSpaces(format: string): boolean {
  return format !== "pdf" && officeKindForName(`file.${format}`) !== null;
}

function spacesRootGarden(userId: number): string {
  const row = db.prepare("SELECT slug FROM clusters WHERE user_id = ? AND name = ? ORDER BY id LIMIT 1").get(userId, SPACES_ROOT_NAME) as { slug: string } | undefined;
  if (row) return row.slug;
  return createOwnedGarden(userId, SPACES_ROOT_NAME, SPACES_ROOT_DESCRIPTION).slug;
}

function cleanTitle(name: string, format: string): string {
  const base = name.trim().replace(new RegExp(`\\.${format}$`, "i"), "");
  return base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "Attached document";
}

/**
 * The Spaces copy of a document attached in chat, made the first time it is opened.
 *
 * The chat's stored blob stays as the model saw it; edits go to this Garden file, which
 * keeps its own versions. Opening the same attachment again returns the same file, unless
 * that file was trashed, in which case a fresh copy is made (the trashed one is left alone).
 */
export async function openChatDocumentInSpaces(userId: number, blobId: string, name: string): Promise<GardenFileEntry> {
  const blob = findDocumentBlob({ userId, blobId });
  if (!blob) throw new GardenFileError(404, "document_not_found", "This file is no longer stored.");
  if (!chatDocumentOpensInSpaces(blob.format)) throw new GardenFileError(400, "document_not_editable", "This file type has no Spaces editor.");
  const { store, scope } = ownedGardenScope(userId, spacesRootGarden(userId));
  const filePath = `${OFFICE_FOLDER}/${cleanTitle(name, blob.format)}.${blob.format}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    const importKey = attempt === 0 ? `chat-${blobId}` : `chat-${blobId}-${attempt}`;
    // An earlier open already made this copy: hand it back without re-reading the bytes.
    const previous = db.prepare("SELECT file_id FROM garden_file_imports WHERE cluster_id = ? AND import_key = ?").get(scope.clusterId, importKey) as { file_id: string } | undefined;
    if (previous) {
      let existing: GardenFileEntry | null = null;
      try { existing = store.get(scope, previous.file_id, true); } catch { /* purged: try the next key */ }
      if (existing && !existing.deletedAt) { linkSpacesFileToChatDocument(userId, blobId, existing.id); return existing; }
      continue;
    }
    const file = store.import(scope, filePath, await store.stage(fs.createReadStream(blob.path)), importKey);
    if (!file.deletedAt) { linkSpacesFileToChatDocument(userId, blobId, file.id); return file; }
  }
  throw new GardenFileError(409, "document_import_exhausted", "This file could not be copied into Spaces.");
}
