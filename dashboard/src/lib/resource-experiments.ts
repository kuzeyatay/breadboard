// Next substitutes the public build flags for packaged renderers. Standalone
// browser fixtures have no process shim and follow the default configuration.
function enabled(read: () => string | undefined, defaultValue = false) {
  try {
    const value = read();
    return value === undefined ? defaultValue : value === "1";
  } catch { return defaultValue; }
}
export const presentedWorkEnabled = enabled(() => process.env.NEXT_PUBLIC_BREADBOARD_PRESENTED_WORK);
const tabEventMode = () => process.env.NEXT_PUBLIC_BREADBOARD_SHARE_TAB_EVENTS;
// Only an explicitly instrumented build reads the disposable profile's choice.
// Normal builds keep the same fixed policy for every document.
export const measureTabEvents = enabled(() => tabEventMode() === "qa" ? "1" : "0");
export const shareTabEvents = enabled(tabEventMode, true);
export const gardenCatalogOnReturn = enabled(() => process.env.NEXT_PUBLIC_BREADBOARD_GARDEN_CATALOG_ON_RETURN);
const pdfPanelMode = () => process.env.NEXT_PUBLIC_BREADBOARD_PDF_PANEL_ON_INTENT;
export const preparePdfPanelOnIntent = enabled(pdfPanelMode);
export const trimSleepingPdfCache = enabled(() => process.env.NEXT_PUBLIC_BREADBOARD_TRIM_SLEEPING_PDF);
export const preparePdfCatalogOnIntent = enabled(() => pdfPanelMode() === "catalog" ? "1" : "0");

// With no override, release only stale entries and overlap explicitly selected
// owner chat reads. "0" rolls back each group and "1" runs its full trial.
const cacheMode = () => process.env.NEXT_PUBLIC_BREADBOARD_CACHE_BOUNDS;
const returnMode = () => process.env.NEXT_PUBLIC_BREADBOARD_FAST_RETURN;
export const expireStale = enabled(cacheMode, true);
export const cacheBoundsEnabled = enabled(cacheMode);
export const parallelChatReadEnabled = enabled(returnMode, true);
export const fastReturnEnabled = enabled(returnMode);
