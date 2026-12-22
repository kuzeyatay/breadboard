export type ExtractionStatus = "complete" | "skipped" | "incomplete";

/** Source notes written before the two passes had separate status fields. */
function legacyExtractionWarning(fields: Record<string, string | string[]>, body: string) {
  const type = String(fields.source_type || "").trim().toLowerCase();
  const extension = /\.([a-z0-9]+)$/i.exec(String(fields.source_file || "").trim())?.[1].toLowerCase();
  const ext = extension || type || (fields.source_pdf ? "pdf" : "");
  // The direct Office importer kept text only. AnyDoc and the Office editor
  // read embedded images without page OCR, even on a deck with a PDF preview.
  if (/^(docx|pptx|xlsx)$/.test(ext)) {
    if (fields.generated_by === "chatmock" && !fields.anydoc_format && fields.parse_mode !== "anydoc") {
      return "No record of visual figure extraction for this upload.";
    }
    return;
  }
  const archive = ext === "zip";
  if (archive) {
    // Text-only archives have no pages to scan. The ZIP reader transcribes
    // page images but does not save figure crops, even when it uses the VLM.
    if (!/^(?:## |- ).+\.(?:pdf|png|jpe?g|webp)(?: \/ | needs OCR| has no embedded text)/im.test(body)) return;
  } else if (!/^(pdf|png|jpe?g|webp)$/.test(ext)) {
    return;
  }

  const vlm = /^vlm(?:\+|$)/.test(String(fields.parse_mode)) ||
    String(fields.extraction_method).startsWith("hunyuan-ocr");
  if (body.includes("Automatic PDF extraction could not finish for this file.") ||
      body.includes("Handwriting OCR could not run right now")) {
    return "OCR and visual figure extraction did not complete.";
  }
  if (body.includes("_The VLM could not read this page:")) {
    return "OCR and visual figure extraction were incomplete.";
  }
  if (vlm && !archive) return;

  const ocr = vlm || fields.extraction_method === "chatmock-vision-ocr" ||
    fields.source_mode === "handwritten-or-scanned" || fields.searchable_pdf ||
    fields.archive_reader === "vlm" || fields.archive_reader === "model";
  // Full-page snapshots are not figure crops. The separate PDF figure
  // pass only wrote this section when it actually found something.
  const figures = !archive && /^#{2,3} Figures\r?\n\s*(?:### Page \d+\s+)?!\[/m.test(body);
  if (body.includes("[OCR failed for Page ") || (archive && body.includes("OCR was incomplete."))) {
    return figures ? "OCR was incomplete." : "OCR was incomplete. No record of visual figure extraction.";
  }
  if (!ocr && !figures) return "No record of OCR or visual figure extraction for this upload.";
  if (!ocr) return "No record of OCR for this upload.";
  if (!figures) return "No record of visual figure extraction for this upload.";
}

export function documentExtractionWarning(
  fields: Record<string, string | string[]>,
  body: string,
): string | undefined {
  const ocr = fields.ocr_status;
  const figures = fields.figure_extraction_status;
  if (!ocr && !figures) return legacyExtractionWarning(fields, body);
  if (ocr === "skipped" && figures === "skipped") {
    return "Uploaded without OCR or visual figure extraction.";
  }
  if (ocr === "incomplete" && figures === "incomplete") {
    return "OCR and visual figure extraction were incomplete.";
  }
  const issues = [];
  if (ocr === "skipped") issues.push("OCR was skipped.");
  if (ocr === "incomplete") issues.push("OCR was incomplete.");
  if (figures === "skipped") issues.push("Visual figure extraction was skipped.");
  if (figures === "incomplete") issues.push("Visual figure extraction was incomplete.");
  return issues.join(" ") || undefined;
}
