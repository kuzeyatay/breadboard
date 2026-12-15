import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  reusableChatAttachments, visibleChatMessageAttachments,
  type ChatAttachment, type ChatMessageAttachment,
} from "./chat-attachments.ts";
import { pdfViewContext, type PdfViewportSnapshot } from "./pdf-assistant.ts";

/** Rebuild the page chip as well as the actual uploads. The PDF reader will
 * supply its own document, so never send a second copy from history. */
export function reusablePdfTurnAttachments(attachments: readonly ChatMessageAttachment[] = []): ChatAttachment[] {
  const page = attachments.find(item => item.context === "pdf" && item.pdfPage)?.pdfPage;
  const files = reusableChatAttachments(visibleChatMessageAttachments(attachments).attachments);
  if (!page) return files;
  const image = attachments.find(item => item.context === "pdf" && item.type === "image" && item.dataUrl);
  return [
    pdfViewContext({ ...page, pages: [page.pageNumber], text: "", documentAttached: "page-only" }),
    ...(image ? reusableChatAttachments([image]) : []),
    ...files,
  ];
}

/** A reload loses the queued marker's in-memory snapshot. Prefer saved pixels,
 * otherwise render the original page offscreen without moving the reader. */
export async function recoverPdfView(
  pdf: PDFDocumentProxy, pageNumber: number, attachments: readonly ChatAttachment[], signal: AbortSignal,
): Promise<PdfViewportSnapshot> {
  const saved = attachments.find(item => item.context === "pdf" && item.type === "image");
  if (saved?.type === "image" && saved.dataUrl) {
    return { attachment: saved, pages: [pageNumber], capturedAt: new Date().toISOString() };
  }
  const page = await pdf.getPage(pageNumber);
  signal.throwIfAborted();
  const size = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: 1800 / Math.max(size.width, size.height) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const task = page.render({ canvas, viewport });
  const cancel = () => task.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await task.promise;
    signal.throwIfAborted();
    return {
      pages: [pageNumber],
      capturedAt: new Date().toISOString(),
      attachment: { type: "image", name: `Current PDF view — pages ${pageNumber}.png`, dataUrl: canvas.toDataURL("image/png") },
    };
  } finally {
    signal.removeEventListener("abort", cancel);
    canvas.width = canvas.height = 0;
  }
}
