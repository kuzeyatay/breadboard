import type { DesktopBrowserHistoryEntry } from "@/lib/desktop-browser-tabs";
import { recentSearchFromInput } from "./browser-recent-searches.ts";

export interface BrowserHistoryRow {
  kind: "page" | "search";
  id: string;
  url: string;
  title: string;
  search?: string;
  visitedAt?: number;
}

// One immutable array arrives per IPC snapshot. Prepare its rows once so the
// first drawer opens synchronously. Searches belong to the individual pane.
const indexed = new WeakMap<DesktopBrowserHistoryEntry[], { rows: BrowserHistoryRow[]; visitedSearches: Set<string> }>();

export function browserHistoryRows(pages: DesktopBrowserHistoryEntry[], searches: string[]): BrowserHistoryRow[] {
  let index = indexed.get(pages);
  if (!index) {
    const visitedSearches = new Set<string>();
    const rows = pages.map((page): BrowserHistoryRow => {
      const search = recentSearchFromInput(page.url);
      if (search) visitedSearches.add(search);
      return { ...page, id: page.url, kind: "page" };
    });
    index = { rows, visitedSearches };
    indexed.set(pages, index);
  }
  const { rows, visitedSearches } = index;
  if (!searches.length) return rows;
  const extra = searches.filter((search) => !visitedSearches.has(search)).map((search): BrowserHistoryRow => ({
    kind: "search", id: `search:${search}`, title: search, search,
    url: `https://www.google.com/search?q=${encodeURIComponent(search)}`,
  }));
  return extra.length ? rows.concat(extra) : rows;
}

export function filterBrowserHistory(rows: BrowserHistoryRow[], query: string): BrowserHistoryRow[] {
  const filter = query.trim().toLocaleLowerCase();
  if (!filter) return rows;
  return rows.filter((row) => `${row.title}\n${row.url}`.toLocaleLowerCase().includes(filter));
}
