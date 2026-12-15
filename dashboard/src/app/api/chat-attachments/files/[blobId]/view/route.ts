import { NextResponse } from "next/server";
import { externalRuntimeFilesystem as fs } from "@/lib/external-runtime-filesystem";
import { fileContentResponse } from "@/lib/file-content-response";
import { requireUserId } from "@/lib/server-auth";
import { apiErrorResponse } from "@/lib/hermes/route-helpers.ts";
import { findStoredFileBlob } from "@/lib/conversations/stored-file-blob-store.ts";
import { storedFileIsText } from "@/lib/stored-file-attachments.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Enough for any file a person reads in a popup; the rest is a download. */
const MAX_VIEW_BYTES = 2 * 1024 * 1024;

/**
 * What a stored file is, read from its first bytes rather than from its name:
 * a picture, a PDF, a video or a sound that a browser can show safely. A name
 * can lie and a file kept as plain bytes has no telling format, so only what
 * the bytes prove is ever served under its own type. Anything that could run
 * as a page (HTML, SVG) is never in this list.
 */
function mediaType(head: Buffer): { media: "image" | "pdf" | "video" | "audio"; contentType: string } | null {
  const ascii = (start: number, end: number) => head.subarray(start, end).toString("latin1");
  if (head.length >= 8 && head[0] === 0x89 && ascii(1, 4) === "PNG") return { media: "image", contentType: "image/png" };
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { media: "image", contentType: "image/jpeg" };
  if (ascii(0, 4) === "GIF8") return { media: "image", contentType: "image/gif" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { media: "image", contentType: "image/webp" };
  if (ascii(4, 12) === "ftypavif") return { media: "image", contentType: "image/avif" };
  if (ascii(0, 5) === "%PDF-") return { media: "pdf", contentType: "application/pdf" };
  if (ascii(4, 8) === "ftyp") return ascii(8, 11) === "M4A" ? { media: "audio", contentType: "audio/mp4" } : { media: "video", contentType: "video/mp4" };
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return { media: "video", contentType: "video/webm" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return { media: "audio", contentType: "audio/wav" };
  if (ascii(0, 4) === "OggS") return { media: "audio", contentType: "audio/ogg" };
  if (ascii(0, 3) === "ID3" || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) return { media: "audio", contentType: "audio/mpeg" };
  return null;
}

function fileHead(path: string, limit = 16): Buffer {
  const head = Buffer.alloc(limit);
  const handle = fs.openSync(path, "r");
  try {
    let offset = 0;
    while (offset < limit) {
      const read = fs.readSync(handle, head, offset, limit - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return head.subarray(0, offset);
  } finally { fs.closeSync(handle); }
}

/** The name a download is saved under: the one the file was shared with, when the caller gives it. */
function downloadName(requested: string | null, fallback: string): string {
  const name = (requested ?? "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").trim().slice(0, 180);
  return name || fallback;
}

/**
 * GET: a stored chat file's text, for the in-chat preview popup.
 *
 * Only textual formats are read, and only as JSON text: nothing here is served
 * with the file's own content type, so an attached .html or .svg can never run
 * as a page on this origin. `?download=1` returns the original bytes as an
 * attachment for the popup's download button.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ blobId: string }> },
) {
  try {
    const userId = await requireUserId();
    const { blobId } = await params;
    const blob = findStoredFileBlob({ userId, blobId });
    if (!blob) return NextResponse.json({ error: "file_not_found" }, { status: 404 });

    const query = new URL(request.url).searchParams;
    if (query.get("download") === "1") {
      const name = downloadName(query.get("name"), `${blob.blobId}.${blob.format}`);
      return fileContentResponse(request, blob.path, blob.byteSize, {
        "content-type": "application/octet-stream",
        // The plain name for old clients, the exact one (any language) for the rest.
        "content-disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
      });
    }

    const media = storedFileIsText(blob.format) ? null : mediaType(fileHead(blob.path));
    // The bytes themselves, for the popup to draw: only for what the bytes prove to be a picture, PDF, video or sound.
    if (query.get("inline") === "1") {
      if (!media) return NextResponse.json({ error: "not_viewable" }, { status: 415 });
      return fileContentResponse(request, blob.path, blob.byteSize, {
        "content-type": media.contentType,
        "content-disposition": "inline",
        "cache-control": "private, max-age=3600",
        "x-content-type-options": "nosniff",
        // Shown, never run: nothing in it may load or execute anything.
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      });
    }

    if (!storedFileIsText(blob.format)) {
      return NextResponse.json({ format: blob.format, textual: false, sizeBytes: blob.byteSize, media: media?.media ?? null });
    }
    const truncated = blob.byteSize > MAX_VIEW_BYTES;
    const buffer = fileHead(blob.path, Math.min(MAX_VIEW_BYTES, blob.byteSize));
    const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    return NextResponse.json(
      { format: blob.format, textual: true, text, truncated, sizeBytes: blob.byteSize },
      { headers: { "cache-control": "private, max-age=300", "x-content-type-options": "nosniff" } },
    );
  } catch (error) {
    return apiErrorResponse(error);
  }
}
