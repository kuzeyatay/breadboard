import type { PDFDocumentProxy } from "pdfjs-dist";
import { pdfReadingPositionKey } from "./pdf-reading-position.ts";
import {
  countWords, MAX_READING_SECTIONS, READING_FLUSH_MS, READING_IDLE_MS, shareVisibleTime,
} from "./reading-dwell.ts";

const ENDPOINT = "/api/reading-dwell";
const INPUTS = ["pointermove", "pointerdown", "wheel", "keydown", "touchstart", "scroll"] as const;

/**
 * Reading time per PDF page while the viewer is on screen and the reader has
 * used it within READING_IDLE_MS. Pages on screen share each second in
 * proportion to their visible words (from the text layer, read once per page).
 * Returns a stop function that sends what is left.
 */
export function startPdfReadingDwell(options: {
  source: string;
  title: () => string;
  container: HTMLElement;
  pdfDocument: () => PDFDocumentProxy | null;
}): () => void {
  const source = pdfReadingPositionKey(options.source);
  if (!source) return () => {};
  const words = new Map<number, number>();
  const counting = new Set<number>();
  const pending = new Map<number, number>();
  let lastInput = Date.now();
  let lastTick = Date.now();
  let lastFlush = Date.now();
  let stopped = false;

  const onInput = (event: Event) => {
    if (event.composedPath().includes(options.container)) lastInput = Date.now();
  };
  for (const type of INPUTS) document.addEventListener(type, onInput, { passive: true, capture: true });

  const countPage = (page: number) => {
    const pdfDocument = options.pdfDocument();
    if (!pdfDocument || words.has(page) || counting.has(page)) return;
    counting.add(page);
    void pdfDocument.getPage(page)
      .then(proxy => proxy.getTextContent())
      .then(content => {
        const text = content.items.map(item => ("str" in item ? item.str : "")).join(" ");
        words.set(page, countWords(text));
      })
      .catch(() => { words.set(page, 0); })
      .finally(() => counting.delete(page));
  };

  /** Pages overlapping the visible part of the scroll container. */
  const visiblePages = () => {
    const view = options.container.getBoundingClientRect();
    const pages = options.container.querySelectorAll<HTMLElement>(".page[data-page-number]");
    const visible: Array<{ page: number; words: number; visibleFraction: number }> = [];
    let first = 0;
    for (let low = 0, high = pages.length - 1; low <= high;) {
      const middle = (low + high) >> 1;
      if (pages[middle].getBoundingClientRect().bottom <= view.top) low = middle + 1;
      else { first = middle; high = middle - 1; }
    }
    for (let index = first; index < pages.length; index++) {
      const box = pages[index].getBoundingClientRect();
      if (box.top >= view.bottom) break;
      const overlapHeight = Math.min(box.bottom, view.bottom) - Math.max(box.top, view.top);
      const overlapWidth = Math.min(box.right, view.right) - Math.max(box.left, view.left);
      const area = box.width * box.height;
      if (overlapHeight <= 0 || overlapWidth <= 0 || area <= 0) continue;
      const page = Number(pages[index].dataset.pageNumber);
      if (!Number.isSafeInteger(page) || page < 1) continue;
      countPage(page);
      visible.push({ page, words: words.get(page) ?? 0, visibleFraction: Math.min(1, (overlapHeight * overlapWidth) / area) });
    }
    return visible;
  };

  const flush = () => {
    lastFlush = Date.now();
    const sections = [...pending]
      .map(([page, ms]) => ({ key: `p${page}`, heading: `Page ${page}`, words: words.get(page) ?? 0, ms: Math.round(ms) }))
      .filter(section => section.ms >= 1);
    pending.clear();
    if (stopped || !sections.length) return;
    for (let start = 0; start < sections.length; start += MAX_READING_SECTIONS) {
      void fetch(ENDPOINT, {
        method: "POST", headers: { "Content-Type": "application/json" }, keepalive: true, cache: "no-store",
        body: JSON.stringify({ kind: "pdf", source, title: options.title(), sections: sections.slice(start, start + MAX_READING_SECTIONS) }),
      }).then(response => { if (response.status === 401) stopped = true; }).catch(() => {});
    }
  };

  const timer = window.setInterval(() => {
    const now = Date.now();
    const elapsed = Math.min(2_000, now - lastTick);
    lastTick = now;
    if (document.visibilityState === "visible" && now - lastInput <= READING_IDLE_MS) {
      for (const { section, ms } of shareVisibleTime(visiblePages(), elapsed)) {
        pending.set(section.page, (pending.get(section.page) ?? 0) + ms);
      }
    }
    if (now - lastFlush >= READING_FLUSH_MS) flush();
  }, 1_000);
  const onHide = () => { if (document.visibilityState === "hidden") flush(); };
  document.addEventListener("visibilitychange", onHide);
  window.addEventListener("pagehide", flush);

  return () => {
    flush();
    stopped = true;
    window.clearInterval(timer);
    for (const type of INPUTS) document.removeEventListener(type, onInput, { capture: true });
    document.removeEventListener("visibilitychange", onHide);
    window.removeEventListener("pagehide", flush);
  };
}
