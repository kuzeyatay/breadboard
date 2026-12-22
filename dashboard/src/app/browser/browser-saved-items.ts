export interface SavedItemsControl<T> {
  read(): Promise<unknown[] | null>;
  write(items: T[]): Promise<boolean>;
}

export interface SavedItemsOptions<T> {
  key: string;
  legacyKey?: string;
  label?: string;
  storage: Pick<Storage, "getItem" | "setItem">;
  control: SavedItemsControl<T> | null;
  desktop: boolean;
  normalize: (value: unknown) => T[];
}

// Each renderer has its own registry. Keys include the collection and owner.
// Share only one focus/storage event (or simultaneous mounts), never an edit.
// A later event must take a fresh snapshot even while an older read is pending.
const restores = new Map<string, {
  event: Event | undefined;
  desktop: boolean;
  available: boolean;
  normalize: (value: unknown) => unknown[];
  result: Promise<unknown[]>;
}>();

export function restoreBrowserItems<T>(
  options: SavedItemsOptions<T>,
  event?: Event,
  read: (current: () => boolean) => Promise<T[]> = current => loadSavedBrowserItems(options, current),
): Promise<T[]> {
  const pending = restores.get(options.key);
  if (pending && pending.event === event && pending.normalize === options.normalize &&
      pending.desktop === options.desktop && pending.available === !!options.control) {
    return pending.result as Promise<T[]>;
  }
  const result: Promise<T[]> = read(() => restores.get(options.key)?.result === result).finally(() => {
    if (restores.get(options.key)?.result === result) restores.delete(options.key);
  });
  restores.set(options.key, {
    event, desktop: options.desktop, available: !!options.control, normalize: options.normalize, result,
  });
  return result;
}

function requireDesktopStore<T>(options: SavedItemsOptions<T>) {
  if (options.desktop && !options.control) {
    throw new Error(`Restart Breadboard to enable saving these ${options.label ?? "sites"}.`);
  }
}

function cacheItems<T>(options: SavedItemsOptions<T>, items: T[]) {
  try {
    options.storage.setItem(options.key, JSON.stringify(items));
  } catch {
    // The disk store is authoritative. A full/blocked renderer cache cannot
    // prevent a desktop save; a regular browser still needs its local store.
    if (!options.control) throw new Error(`Couldn’t save your ${options.label ?? "sites"}. Try again.`);
  }
}

export async function loadSavedBrowserItems<T>(options: SavedItemsOptions<T>, current?: () => boolean): Promise<T[]> {
  requireDesktopStore(options);
  // Capture the same point-in-time fallback for failures and migrations.
  // A successful desktop read needs no parsing of the redundant local copy.
  let cached: string | null = null;
  try {
    cached = options.storage.getItem(options.key) ??
      (options.legacyKey ? options.storage.getItem(options.legacyKey) : null);
  } catch {
    // Legacy renderer storage can be unavailable without affecting disk reads.
  }
  const local = (): T[] => {
    try { return options.normalize(JSON.parse(cached ?? "[]")); }
    catch { return []; }
  };
  if (!options.control) return local();
  let stored: unknown[] | null;
  try {
    stored = await options.control.read();
  } catch {
    // Every focus re-reads. One slow answer from a busy server used to replace
    // a good, already-synced list with an error banner. A cached copy came
    // from an earlier successful read or write, so keep showing it.
    if (cached !== null) return local();
    throw new Error(`Couldn’t load your saved ${options.label ?? "sites"}. Try again.`);
  }
  const items = stored === null ? local() : options.normalize(stored);
  // A newer refresh or save supersedes the shared read. Its callers can
  // still inspect the snapshot, but it must never restore old storage.
  if (current && !current()) return items;
  // One-time migration from the former port-scoped renderer store. An empty
  // cache must never create an empty disk record during startup.
  if (stored === null && items.length && !(await options.control.write(items))) {
    throw new Error(`Couldn’t save your existing ${options.label ?? "sites"}. Try again.`);
  }
  if (!current || current()) cacheItems(options, items);
  return items;
}

export async function saveBrowserItems<T>(options: SavedItemsOptions<T>, next: T[]): Promise<T[]> {
  requireDesktopStore(options);
  const items = options.normalize(next);
  restores.delete(options.key);
  try {
    if (options.control && !(await options.control.write(items))) {
      throw new Error(`Couldn’t save your ${options.label ?? "sites"}. Try again.`);
    }
    cacheItems(options, items);
    return items;
  } finally {
    restores.delete(options.key);
  }
}
