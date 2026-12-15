// Match PDF.js's own page buffer eviction, leaving the page view registered
// for the next draw. Never remove canvas nodes behind the viewer's back.
type CachedPage = {
  id: number;
  div: HTMLElement;
  renderingState: number;
  destroy(): void;
};
export type PdfPageCache = {
  currentPageNumber: number;
  getCachedPageViews?(): Set<CachedPage>;
};

export function trimSleepingPdfPages(
  viewer: PdfPageCache, container: HTMLElement, root: HTMLElement, finished: number | undefined,
) {
  if (!Number.isInteger(finished) || !viewer.getCachedPageViews || !container.contains(root) ||
      !root.isConnected || document.documentElement.dataset.breadboardSleeping !== "true") return;
  const pages = Array.from(viewer.getCachedPageViews());
  const current = pages.find(view => view.id === viewer.currentPageNumber);
  if (!current || current.renderingState !== finished || !root.contains(current.div)) return;
  const viewport = container.getBoundingClientRect();
  const selected = current.div.getBoundingClientRect();
  if (!viewport.height || !viewport.width || !selected.height || !selected.width ||
      selected.bottom <= viewport.top || selected.top >= viewport.bottom ||
      selected.right <= viewport.left || selected.left >= viewport.right) return;

  // Read every rectangle before resetting any view. Keep the two neighboring
  // pages on either side plus a full viewport of overscan at any zoom.
  const cold = pages.filter(view => {
    if (!Number.isInteger(view.id) || Math.abs(view.id - current.id) <= 2 ||
        view.renderingState !== finished || !root.contains(view.div) ||
        view.div.contains(document.activeElement) || !view.div.querySelector("canvas") ||
        view.div.querySelector("input,textarea,select,button,[contenteditable],.annotationLayer > *, .annotationEditorLayer > *, .xfaLayer")) {
      return false;
    }
    const rect = view.div.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 &&
      (rect.bottom < viewport.top - viewport.height || rect.top > viewport.bottom + viewport.height);
  });
  for (const view of cold) view.destroy();
}
