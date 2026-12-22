"use client";

import { createContext, useContext, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { GardenPdfView } from "@/lib/garden-pdf-view";

const CurrentView = createContext<GardenPdfView | null>(null);
const PublishView = createContext<((view: GardenPdfView | null) => void) | null>(null);

/** The reader can be in a portal. Scope its page to the assistant in this Garden only. */
export function GardenPdfProvider({ children }: { children: ReactNode }) {
  const [view, setView] = useState<GardenPdfView | null>(null);
  return (
    <PublishView.Provider value={setView}>
      <CurrentView.Provider value={view}>{children}</CurrentView.Provider>
    </PublishView.Provider>
  );
}

export function useGardenPdfView() {
  return useContext(CurrentView);
}

export function usePublishGardenPdfView(
  ready: boolean,
  title: string,
  pageNumber: number,
  pageCount: number,
  containerRef: RefObject<HTMLElement | null>,
  pdfDocumentRef: RefObject<PDFDocumentProxy | null>,
  documentSlug?: string,
) {
  const publish = useContext(PublishView);
  useLayoutEffect(() => {
    if (!publish || !ready || !pageCount) return;
    publish({ title, pageNumber, pageCount, containerRef, pdfDocumentRef, documentSlug });
    return () => publish(null);
  }, [publish, ready, title, pageNumber, pageCount, containerRef, pdfDocumentRef, documentSlug]);
}
