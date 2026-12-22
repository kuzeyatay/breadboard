import { loadSavedBrowserItems, restoreBrowserItems, saveBrowserItems, type SavedItemsOptions } from "./browser-saved-items.ts";
import { recentSearchFromInput } from "./browser-recent-searches.ts";

interface RecentSearchesSnapshot {
  items: string[];
  ready: boolean;
  error: string | null;
}

/** Serialize restores and edits so searches entered during startup are retained. */
export function createBrowserRecentSearchesStore(
  options: () => SavedItemsOptions<string>,
  withLock: (operation: () => Promise<string[]>) => Promise<string[]> = async (operation) => {
    // Each tab has a separate renderer/store. Lock the complete read/edit/write
    // across tabs so a stale collection cannot overwrite another tab's visits.
    if (typeof navigator !== "undefined" && navigator.locks) {
      return navigator.locks.request(options().key, operation);
    }
    return operation();
  },
) {
  let state: RecentSearchesSnapshot = { items: [], ready: false, error: null };
  const initial = state;
  const listeners = new Set<() => void>();
  let queue = Promise.resolve(true);

  function publish(next: RecentSearchesSnapshot) {
    // A focus or storage event can reach every retained browser pane. Keep
    // the external-store snapshot when the ordered list is still current.
    if (state.ready === next.ready && state.error === next.error &&
        state.items.length === next.items.length &&
        state.items.every((item, index) => item === next.items[index])) return;
    state = next;
    for (const listener of listeners) listener();
  }

  function run(update?: (items: string[]) => string[], share = false, event?: Event): Promise<boolean> {
    queue = queue.then(async () => {
      const config = options();
      const read = (stillCurrent?: () => boolean) => withLock(async () => {
        // Keep the entire read/edit/write under the cross-renderer lock.
        const current = await loadSavedBrowserItems(config, stillCurrent);
        return update ? saveBrowserItems(config, update(current)) : current;
      });
      const items = share && !update ? await restoreBrowserItems(config, event, read) : await read();
      publish({ items, ready: true, error: null });
      return true;
    }).catch((error) => {
      publish({ ...state, error: error instanceof Error ? error.message : "Couldn’t save your recent searches. Try again." });
      return false;
    });
    return queue;
  }

  return {
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh: () => run(),
    refreshPanes: (event?: Event) => run(undefined, true, event),
    remember(input: string) {
      const search = recentSearchFromInput(input);
      return search ? run((items) => [search, ...items.filter((entry) => entry !== search)]) : Promise.resolve(true);
    },
    remove: (search: string) => run((items) => items.filter((entry) => entry !== search)),
    clear: () => run(() => []),
  };
}
