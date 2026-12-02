export interface BrowserNavigationEntry {
  url: string;
}

/**
 * Chromium includes iframe pushState entries in a WebContents history. Skip
 * adjacent entries that still resolve to the current top-level URL so Back and
 * Forward always produce a visible page navigation.
 */
export function browserNavigationTargetIndex(
  history: readonly BrowserNavigationEntry[] | { length(): number; getEntryAtIndex(index: number): BrowserNavigationEntry },
  activeIndex: number,
  currentTopLevelUrl: string,
  direction: "back" | "forward",
): number | null {
  const delta = direction === "back" ? -1 : 1;
  // Electron history entries include serialized page state. Read only as far
  // as the next distinct page, including any same-URL iframe entries.
  const length = typeof history.length === "number" ? history.length : history.length();
  for (let index = activeIndex + delta; index >= 0 && index < length; index += delta) {
    const entry = "getEntryAtIndex" in history ? history.getEntryAtIndex(index) : history[index];
    if (entry?.url !== currentTopLevelUrl) return index;
  }
  return null;
}
