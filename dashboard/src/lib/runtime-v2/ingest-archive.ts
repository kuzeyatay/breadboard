import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type AdmZip from "adm-zip";
import { inspectGardenArchive } from "../garden-files/archive.ts";
import { decodeGardenText } from "../garden-files/preview.ts";
import { archiveSafetyReport, scanDocumentForHiddenContent } from "../document-safety/scan.ts";
import type { DocumentSafetyReport } from "../document-safety/types.ts";
import type { DocumentPage } from "../knowledge.ts";
import type { ExtractionStatus } from "../document-extraction.ts";
import { slideEntryNames, slideImages, slideNotes } from "../document-structure/pptx.ts";
import { decodeXmlText, parseXml } from "../document-structure/xml.ts";

const TEXT = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "xml", "html", "js", "ts",
  "py", "java", "c", "cpp", "h", "css", "yaml", "yml", "toml", "ini", "sql", "sh", "bat",
]);
const SLIDES = new Set(["pptx", "pptm", "ppsx", "ppsm"]);
const PACKAGES = new Set([...SLIDES, "docx", "xlsx", "odp"]);
const DOCUMENTS = new Set([...PACKAGES, "pdf", "ppt", "pps", "pot"]);
// The note, the prompt and the safety scan all need the extracted text. Bound
// their combined footprint separately from the ZIP's uncompressed byte budget.
const MAX_TEXT_CHARS = 16 * 1024 * 1024;

class UnreadableArchiveError extends Error {
  override name = "UnreadableArchiveError";
}

export interface ArchiveReading {
  pages: DocumentPage[];
  warning?: string;
}

type MemberReader = (bytes: Buffer, ext: string) => Promise<ArchiveReading>;
const IMAGE = /^(png|jpe?g|webp)$/;

async function readSlides(zip: AdmZip, signal: AbortSignal, readImage?: MemberReader): Promise<ArchiveReading> {
  const pages: DocumentPage[] = [];
  const transcriptions = new Map<string, string>();
  const parts = [...new Set(slideEntryNames(zip))];
  let incomplete = false;
  for (const [index, part] of parts.entries()) {
    signal.throwIfAborted();
    const entry = zip.getEntry(part);
    if (!entry?.header.size || !/^ppt\/slides\/[^/]+\.xml$/i.test(part)) {
      incomplete = true;
      continue;
    }
    const xml = entry.getData().toString("utf8");
    // Only text runs contain slide copy. Stripping tags indiscriminately also
    // indexes table style GUIDs and other formatting data as slide text.
    const runs = xml.matchAll(/<(?:[\w.-]+:)?t(?:\s[^>]*)?>([^<]*)<\/(?:[\w.-]+:)?t>|<\/a:p>|<a:br\b[^>]*>/g);
    let text = decodeXmlText(Array.from(runs, run => run[1] ?? "\n").join("")).trim();
    // A scanned slide may be one large picture. Read it only on opt-in,
    // without rendering the entire presentation or repeating shared images.
    if (!text && readImage) {
      const slide = parseXml(xml);
      if (slide) {
        const lines = new Set<string>();
        for (const { entry: image, extension } of slideImages(zip, part, slide)) {
          if (!IMAGE.test(extension)) continue;
          signal.throwIfAborted();
          let transcription = transcriptions.get(image.entryName);
          if (transcription === undefined) {
            const result = await readImage(image.getData(), extension);
            transcription = result.pages.map(page => page.text).join("\n").trim();
            transcriptions.set(image.entryName, transcription);
            if (result.warning) incomplete = true;
          }
          if (transcription) lines.add(transcription);
        }
        text = [...lines].join("\n");
      }
    }
    const notes = slideNotes(zip, part);
    if (!text && !notes) incomplete = true;
    pages.push({ label: `Slide ${index + 1}`, text: notes ? `${text}\n\nSpeaker notes\n${notes}` : text });
  }
  return { pages, warning: incomplete ? "Some slides could not be fully read." : "" };
}

/** Walk once, keeping only one inflated member live. Entry paths are labels, never disk paths. */
export async function readGardenArchive({
  bytes, filename, signal, emit, ocr, legacy, readDocument, isFatal,
}: {
  bytes: Buffer;
  filename: string;
  signal: AbortSignal;
  emit: (step: string) => void;
  ocr: boolean;
  legacy: boolean;
  readDocument: MemberReader;
  isFatal: (error: unknown) => boolean;
}) {
  signal.throwIfAborted();
  let archive: AdmZip;
  try {
    archive = inspectGardenArchive(bytes).archive;
  } catch {
    throw new UnreadableArchiveError("The ZIP is invalid, unsafe or exceeds the archive limits.");
  }
  const pages: DocumentPage[] = [];
  const reports: Array<{ path: string; report: DocumentSafetyReport }> = [];
  const legacyParts: string[] = [];
  const warnings: string[] = [];
  let ocrStatus: ExtractionStatus | undefined;
  let characters = 0;
  let unsupported = 0;
  const entries = archive.getEntries();
  for (const [index, entry] of entries.entries()) {
    // Let the supervisor cancel a long run of synchronous text/Office reads.
    if (index % 16 === 0) await setImmediate();
    signal.throwIfAborted();
    const name = entry.entryName.replaceAll("\\", "/");
    if (entry.isDirectory || /(^|\/)(__MACOSX\/|\._|~\$|\.DS_Store$)/i.test(name)) continue;
    const ext = path.posix.extname(name).slice(1).toLowerCase();
    const image = IMAGE.test(ext);
    const pageBased = image || ext === "pdf";
    if (pageBased) ocrStatus ??= ocr ? "complete" : "skipped";
    if (!TEXT.has(ext) && !DOCUMENTS.has(ext) && !image) {
      unsupported++;
      continue;
    }
    const label = name.replace(/[\[\]<>|\x60]/g, " ").trim().slice(0, 512);
    if (image && !ocr) {
      warnings.push(label + " needs OCR to read the image.");
      continue;
    }
    emit("Reading ZIP file " + (index + 1) + " of " + entries.length + ".");
    signal.throwIfAborted();
    try {
      if (!entry.header.size || (entry.header.flags & 1)) {
        if (pageBased && ocr) ocrStatus = "incomplete";
        warnings.push(label + " is empty or encrypted.");
        continue;
      }
      if (TEXT.has(ext) && entry.header.size > MAX_TEXT_CHARS * 4) {
        throw new UnreadableArchiveError("The ZIP contains too much text for one source.");
      }
      const data = entry.getData();
      let reading: ArchiveReading;
      if (TEXT.has(ext)) {
        const text = decodeGardenText(data);
        reading = { pages: [{ label: "", text }] };
        // Recreate the old source material only for comparison. Replace it
        // on upgrade only if the user hasn't edited the extracted text.
        if (legacy && ext !== "markdown" && ext !== "tsv") {
          legacyParts.push(`=== ${entry.entryName} ===\n${text}`);
        }
      } else {
        const pkg = PACKAGES.has(ext) ? inspectGardenArchive(data).archive : null;
        reading = pkg && SLIDES.has(ext)
          ? await readSlides(pkg, signal, ocr ? readDocument : undefined)
          : await readDocument(data, ext);
      }
      signal.throwIfAborted();
      const readable = reading.pages.filter(page => page.text.trim());
      if (pageBased && ocr && (reading.warning || !readable.length)) ocrStatus = "incomplete";
      if (!readable.length) {
        warnings.push(label + (ext === "pdf" && !ocr
          ? " has no embedded text. Enable OCR to read scanned pages."
          : " had no readable text."));
        continue;
      }
      if (reading.warning) warnings.push(label + " — " + reading.warning);
      for (const page of readable) {
        characters += label.length + page.label.length + page.text.length;
        if (characters > MAX_TEXT_CHARS) {
          throw new UnreadableArchiveError("The ZIP contains too much text for one source.");
        }
      }
      // Scan while the original PDF/Office bytes are still available. A scan
      // of the joined note alone would miss concealed text in an Office run.
      const report = scanDocumentForHiddenContent({
        filename: name, ext: SLIDES.has(ext) ? "pptx" : ext,
        bytes: TEXT.has(ext) || image ? undefined : data,
        extractedText: [name, ...readable.map(page => page.text)].join("\n\n"),
      });
      reports.push({ path: label, report });
      for (const page of readable) {
        pages.push({ label: page.label ? label + " / " + page.label : label, text: page.text });
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof UnreadableArchiveError || isFatal(error)) throw error;
      if (pageBased && ocr) ocrStatus = "incomplete";
      warnings.push(label + " could not be read.");
    }
  }
  if (!pages.length) {
    throw new UnreadableArchiveError("No readable documents were found in this ZIP. Try OCR for scans.");
  }
  if (unsupported) warnings.push("Skipped " + unsupported + " unsupported file" + (unsupported === 1 ? "." : "s."));
  return {
    pages, ocrStatus, safetyReport: archiveSafetyReport(filename, reports),
    legacyText: legacyParts.join("\n\n"),
    warning: warnings.join(" "),
    notes: warnings.length ? "\n\n## ZIP import notes\n\n" + warnings.map(w => "- " + w).join("\n") : "",
  };
}
