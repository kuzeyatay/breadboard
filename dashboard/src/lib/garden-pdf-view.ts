import type { PDFDocumentProxy } from "pdfjs-dist";
import type { RefObject } from "react";
import type { ChatAttachment } from "./chat-attachments.ts";
import { capturePdfViewport, pdfPageText, pdfViewContext } from "./pdf-assistant.ts";
import { runPdfPreparationStep } from "./pdf-preparation.ts";
import { recoverPdfView } from "./pdf-sent-view.ts";

export interface GardenPdfView {
  title: string;
  documentSlug?: string;
  pageNumber: number;
  pageCount: number;
  containerRef: RefObject<HTMLElement | null>;
  pdfDocumentRef: RefObject<PDFDocumentProxy | null>;
}

// Keep the queue and optimistic transcript lightweight. The marker carries the
// page chip immediately, and each dispatch (including a retry) gets the same pixels.
const frozenViews = new WeakMap<ChatAttachment, Promise<ChatAttachment[]>>();

export function withGardenPdfView(view: GardenPdfView | null, attachments: readonly ChatAttachment[]): ChatAttachment[] {
  const previous = attachments.find(item => item.context === "pdf" && item.pdfPage);
  if (!view || (previous && (frozenViews.has(previous) || previous.pdfPage?.title !== view.title
    || (previous.pdfPage.documentSlug && previous.pdfPage.documentSlug !== view.documentSlug)))) return [...attachments];
  const { title, pageCount, containerRef, pdfDocumentRef } = view;
  const pageNumber = previous?.pdfPage?.pageNumber ?? view.pageNumber;
  const container = containerRef.current;
  const pdf = pdfDocumentRef.current;
  if (!container || !pdf) return [...attachments];
  const page = { title, pageNumber, pageCount, pages: [pageNumber], text: "", documentAttached: "page-only" as const,
    documentSlug: !pdf.annotationStorage?.size ? view.documentSlug : undefined };
  const marker = pdfViewContext(page);
  // Start the pixel copy synchronously. A stalled worker or annotation layer
  // must not hold up steering. Either source is still useful on its own.
  const signal = AbortSignal.timeout(2_000);
  const capture = previous
    ? recoverPdfView(pdf, pageNumber, attachments, signal)
    : capturePdfViewport(container, pageNumber);
  const pixels = runPdfPreparationStep({ signal, label: "Capturing the PDF view", run: () => capture }).catch(() => null);
  const text = runPdfPreparationStep({
    signal, label: "Reading the PDF page", run: () => pdfPageText(pdf, pageNumber), timeoutMs: 500,
  }).catch(() => "");
  frozenViews.set(marker, Promise.all([pixels, text]).then(([snapshot, content]) => [
    pdfViewContext({ ...page, pages: snapshot?.pages ?? page.pages, capturedAt: snapshot?.capturedAt, text: content }),
    ...(snapshot ? [{ ...snapshot.attachment, context: "pdf" as const }] : []),
  ]));
  // A regenerated turn can carry a prior screenshot without its text marker.
  return [marker, ...attachments.filter(item => item.context !== "pdf")];
}

export async function resolveGardenPdfAttachments(
  attachments: readonly ChatAttachment[], view?: GardenPdfView | null,
): Promise<ChatAttachment[]> {
  if (view) attachments = withGardenPdfView(view, attachments);
  for (const marker of attachments) {
    const frozen = frozenViews.get(marker);
    if (frozen) return [...await frozen, ...attachments.filter(item => item !== marker)];
  }
  return [...attachments];
}
