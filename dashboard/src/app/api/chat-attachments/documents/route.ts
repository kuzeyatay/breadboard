import { after, NextResponse } from "next/server";
import { requireUserId, requireReadableCluster } from "@/lib/server-auth";
import db from "@/lib/db.ts";
import { gardenPdfReference, readGardenPdfSource, uploadedGardenPdfSource } from "@/lib/pdf-garden-reading.ts";
import { pagedGardenReading, unpagedGardenReading } from "@/lib/reader-markdown.ts";
import { ApiError, apiErrorResponse } from "@/lib/hermes/route-helpers.ts";
import {
  DOCUMENT_FILENAME_HEADER,
  MAX_DOCUMENT_ATTACHMENT_BYTES,
  documentAttachmentFormat,
  normalizeDocumentSummary,
} from "@/lib/document-attachments.ts";
import {
  DocumentBlobError,
  findDocumentBlob,
  linkDocumentBlob,
  markWebPdfBlob,
  removeDocumentBlob,
  shareUploadWithLocalOriginal,
  writeDocumentBlob,
  writeDocumentFigures,
} from "@/lib/conversations/document-blob-store.ts";
import { enqueueDocumentIndex } from "@/lib/colpali/indexer.ts";
import {
  documentContextText,
  readDocument,
  readOpenDocument,
} from "@/lib/document-structure/index.ts";
import { externalRuntimeFilesystem as fs } from "@/lib/external-runtime-filesystem";
import { readPdfWithConversion } from "@/lib/pdf-attachment-reader.ts";
import { LOCAL_PATH_HEADER, rememberChatDocumentLocalPath } from "@/lib/spaces/local-file-links.ts";
import { readStoredDocumentText, storeDocumentText } from "@/lib/conversations/document-reading-store.ts";
import { STORE_ONLY_HEADER, sweepOpenedFiles } from "@/lib/conversations/opened-files.ts";
import { shareFreshUpload } from "@/lib/storage/service.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SOURCE_BLOB_HEADER = "x-document-source-blob";

async function pdfConversion(request: Request, userId: number, filePath: string) {
  const contentPath = process.env.QUARTZ_CONTENT_PATH;
  if (!contentPath) return null;
  const source = gardenPdfReference(request);
  if (source) {
    const cluster = requireReadableCluster(userId, source.clusterSlug);
    return readGardenPdfSource({ ...source, clusterSlug: cluster.slug, contentPath, filePath });
  }
  // An unlinked upload cannot select another user's notes, including public
  // or shared courses. The byte comparison is independent of the filename.
  const owned = db.prepare("SELECT slug FROM clusters WHERE user_id = ?").all(userId) as { slug: string }[];
  return uploadedGardenPdfSource({ filePath, contentPath, ownedSlugs: owned.map(row => row.slug) });
}

/**
 * The chat gets its own hard-linked blob. A saved reading of the source that
 * covers the asked pages is reused as is; otherwise only what it lacks is read,
 * and the result is saved on the source so the next question starts from it.
 */
async function readStoredPdf(request: Request, userId: number, sourceBlobId: string, ocrPages: number[] | undefined) {
  const source = findDocumentBlob({ userId, blobId: sourceBlobId });
  if (!source || source.format !== "pdf") {
    throw new ApiError(404, "document_not_found", "This PDF is no longer stored. Reopen it and try again.");
  }
  const saved = readStoredDocumentText({ userId, blobId: source.blobId });
  const converted = saved && (pagedGardenReading(saved) || unpagedGardenReading(saved))
    ? null : await pdfConversion(request, userId, source.path);
  const stored = linkDocumentBlob({ userId, source });
  const { text, warning } = await readPdfWithConversion(stored.path, {
    userId, signal: request.signal, ocrPages, saved, converted,
    currentPage: Number(request.headers.get("x-pdf-current-page")),
  }).catch((error) => {
    removeDocumentBlob({ userId, blobId: stored.blobId });
    throw new ApiError(422, "document_read_failed", error instanceof Error ? error.message : "The PDF could not be read. Retry the attachment.");
  });
  if (saved !== text) {
    try { storeDocumentText({ userId, blobId: source.blobId }, text); } catch { /* Only a shortcut. */ }
  }
  storeDocumentText({ userId, blobId: stored.blobId }, text);
  return {
    blobId: stored.blobId,
    format: stored.format,
    sizeBytes: stored.byteSize,
    text,
    summary: null,
    figures: [],
    warnings: warning ? [warning] : [],
  };
}

/**
 * POST: store an attached document and read it, in one round trip.
 *
 * Two things happen here that used to happen in neither place. The bytes are
 * **kept** — until now a .docx was read at send time and thrown away, which is
 * why no agent could ever mark one up — and the reading is **structural**, so a
 * table comes back as a table, an equation as LaTeX, and a figure as a file on
 * disk rather than as silence.
 *
 * Both in one request because they are one act: the extraction needs the bytes,
 * the figures belong beside the blob they came out of, and a client that had to
 * make two calls could end up with a stored document nothing ever read.
 *
 * The file arrives as the raw request body rather than a form part, so a large
 * board pack is not parsed into memory; the filename rides in a header.
 *
 * PDFs are read page by page, with OCR for scans, and the reading is saved
 * beside the original so a retried turn receives the same document context.
 */
export async function POST(request: Request) {
  try {
    const userId = await requireUserId();

    let filename = "";
    try {
      filename = decodeURIComponent(request.headers.get(DOCUMENT_FILENAME_HEADER) ?? "").trim();
    } catch {
      filename = "";
    }
    if (!filename) {
      throw new ApiError(
        400,
        "document_filename_required",
        "The document arrived without a filename.",
      );
    }
    const format = documentAttachmentFormat(filename);
    if (!format) {
      throw new ApiError(
        415,
        "unsupported_document_format",
        `Breadboard cannot keep "${filename}" as a document.`,
      );
    }

    const declared = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_DOCUMENT_ATTACHMENT_BYTES) {
      throw new ApiError(413, "document_too_large", `That document is larger than ${MAX_DOCUMENT_ATTACHMENT_BYTES / (1024 * 1024)} MB.`);
    }

    let ocrPages: number[] | undefined;
    const requestedPages = request.headers.get("x-pdf-ocr-pages");
    if (requestedPages !== null) {
      let pages: unknown;
      try { pages = JSON.parse(requestedPages); } catch { /* Validated below. */ }
      if (format !== "pdf" || !Array.isArray(pages) || pages.length > 8 ||
          pages.some(page => !Number.isSafeInteger(page) || page < 1)) {
        throw new ApiError(400, "invalid_pdf_ocr_pages", "Choose up to eight valid PDF pages to read.");
      }
      ocrPages = [...new Set(pages as number[])];
    }
    // A PDF this server already stores (opened from the + button) is read in
    // place: the browser need not pull a whole book down only to send it back.
    const sourceBlobId = request.headers.get(SOURCE_BLOB_HEADER);
    if (sourceBlobId !== null) {
      if (format !== "pdf") {
        throw new ApiError(400, "invalid_document_source", "Only stored PDFs can be read in place.");
      }
      return NextResponse.json(await readStoredPdf(request, userId, sourceBlobId, ocrPages));
    }
    if (!request.body) {
      throw new ApiError(400, "document_body_required", "No document was received.");
    }
    const stored = await writeDocumentBlob({ userId, format, body: request.body });
    let localPath = "";
    try { localPath = decodeURIComponent(request.headers.get(LOCAL_PATH_HEADER) ?? "").trim(); } catch { localPath = ""; }
    const sha256 = stored.sha256;
    if (sha256 && localPath) {
      // A file attached from this disk becomes a second name for the user's
      // own file rather than a second copy. Verifying it rereads the file, so
      // that happens after the response; any doubt keeps the copy, which then
      // shares bytes with an identical earlier upload as usual.
      after(async () => {
        if (!(await shareUploadWithLocalOriginal({ stored, sha256, localPath }))) await shareFreshUpload(stored.path, sha256);
      });
    } else if (sha256) {
      // The same document attached again shares the first copy's bytes on disk.
      await shareFreshUpload(stored.path, sha256);
    }
    // Desktop uploads say which file on disk they came from, so Spaces edits can be saved back to it.
    if (format !== "pdf") rememberChatDocumentLocalPath(userId, stored.blobId, format, request.headers.get(LOCAL_PATH_HEADER));

    // The desktop browser hands web PDFs to the viewer: it needs the bytes
    // kept, not read. Reading (and OCR) happens if the PDF is ever attached.
    if (format === "pdf" && request.headers.get(STORE_ONLY_HEADER) === "true") {
      markWebPdfBlob(stored);
      after(() => sweepOpenedFiles(userId));
      return NextResponse.json({ blobId: stored.blobId, format: stored.format, sizeBytes: stored.byteSize });
    }

    if (format === "pdf") {
      let converted: ReturnType<typeof readGardenPdfSource> = null;
      try {
        converted = await pdfConversion(request, userId, stored.path);
      } catch (error) {
        removeDocumentBlob({ userId, blobId: stored.blobId });
        throw error;
      }
      const reading = await readPdfWithConversion(stored.path, {
        userId, signal: request.signal, ocrPages, converted,
        handwriting: request.headers.get("x-document-handwriting") === "true",
        currentPage: Number(request.headers.get("x-pdf-current-page")),
      }).catch((error) => {
        removeDocumentBlob({ userId, blobId: stored.blobId });
        throw new ApiError(422, "document_read_failed", error instanceof Error ? error.message : "The PDF could not be read. Retry the attachment.");
      });
      storeDocumentText({ userId, blobId: stored.blobId }, reading.text);
      return NextResponse.json({
        blobId: stored.blobId,
        format: stored.format,
        sizeBytes: stored.byteSize,
        text: reading.text,
        summary: null,
        figures: [],
        warnings: reading.warning ? [reading.warning] : [],
      });
    }

    // Reading happens after the bytes are safe, so a document that defeats the
    // reader is still a document the user can hand to an agent.
    let text = "";
    let summary = null;
    let figureNames: string[] = [];
    let warnings: string[] = [];
    try {
      const buffer = fs.readFileSync(stored.path);
      // OpenDocument formats go through `officeparser`, whose zip
      // decompression is inherently asynchronous — `readDocument`'s switch
      // cannot await it because its other callers are synchronous. This
      // route already is async, so it awaits the real reader directly rather
      // than settling for the empty-structure fallback `readDocument` gives
      // those three formats.
      const structure =
        format === "odt" || format === "ods" || format === "odp"
          ? await readOpenDocument(buffer)
          : readDocument(format, buffer);
      figureNames = writeDocumentFigures({
        userId,
        blobId: stored.blobId,
        figures: structure.figures.map((figure) => ({
          extension: figure.extension,
          bytes: figure.bytes,
        })),
      });
      summary = normalizeDocumentSummary(structure.summary);
      warnings = structure.warnings;
      text = documentContextText({
        filename,
        summary,
        markdown: structure.markdown,
        warnings,
        figureNote: figureNames.length
          ? `_The ${figureNames.length === 1 ? "figure" : `${figureNames.length} figures`} referenced below ${
              figureNames.length === 1 ? "is" : "are"
            } stored with this document and can be opened._`
          : "",
      });
    } catch (error) {
      warnings = [
        error instanceof Error
          ? `This document could not be read fully: ${error.message}`
          : "This document could not be read fully.",
      ];
      text = documentContextText({ filename, summary: null, markdown: "", warnings });
    }

    storeDocumentText({ userId, blobId: stored.blobId }, text);
    // Rendering and embedding a hundred pages is tens of seconds of GPU work,
    // so it happens after this response rather than inside it. Until it lands,
    // the retrieval path reads the status sidecar and inlines the whole
    // document exactly as it did before ColPali existed.
    enqueueDocumentIndex({
      userId,
      blobId: stored.blobId,
      blobPath: stored.path,
      format: stored.format,
    });

    return NextResponse.json({
      blobId: stored.blobId,
      format: stored.format,
      sizeBytes: stored.byteSize,
      text,
      summary,
      figures: figureNames,
      warnings,
    });
  } catch (error) {
    if (error instanceof DocumentBlobError) {
      return NextResponse.json(
        { error: error.code, message: error.message },
        { status: error.status },
      );
    }
    return apiErrorResponse(error);
  }
}

/** DELETE: drop a document the user removed from the composer before sending. */
export async function DELETE(request: Request) {
  try {
    const userId = await requireUserId();
    const blobId = new URL(request.url).searchParams.get("blobId") ?? "";
    if (!findDocumentBlob({ userId, blobId })) {
      return NextResponse.json({ removed: false });
    }
    return NextResponse.json({ removed: removeDocumentBlob({ userId, blobId }) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
