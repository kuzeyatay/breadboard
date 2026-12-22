import {
  browserHistoryControl, type DesktopBrowserHistoryCommand, type DesktopBrowserHistorySnapshot,
} from "../../lib/desktop-browser-tabs.ts";

type Snapshot = DesktopBrowserHistorySnapshot & { ready: boolean };
const initial: Snapshot = { items: [], ready: false, error: null };
const unavailable: Snapshot = { items: [], ready: true, error: "Restart Breadboard to enable saved website history." };

function bridge() {
  return typeof window === "undefined" ? undefined : (window as Window & { breadboardDesktop?: object }).breadboardDesktop;
}

// browserHistoryControl returns a fresh wrapper each call. The actual preload
// bridge is stable for this document. Never cache searches or panel state here.
const stores = new WeakMap<object, ReturnType<typeof createStore>>();
const suggestionStores = new WeakMap<object, ReturnType<typeof createStore>>();

export function browserHistoryStore(scope?: "suggestions") {
  const owner = bridge();
  if (!owner) return disconnected;
  const cache = scope === "suggestions" ? suggestionStores : stores;
  const existing = cache.get(owner);
  if (existing) return existing;
  const control = browserHistoryControl();
  if (!control) return disconnected;
  const store = createStore(owner, control, scope);
  cache.set(owner, store);
  return store;
}

function createStore(owner: object, control: NonNullable<ReturnType<typeof browserHistoryControl>>, scope?: "suggestions") {
  const target = window;
  const listeners = new Set<() => void>();
  let snapshot = initial;
  let detach: (() => void) | undefined;
  let generation = 0;
  let notifications = 0;
  let request = 0;
  let reading = false;
  let inFlight = 0;
  let queued = 0;

  function publish(next: Snapshot) {
    // Focus often delivers an unchanged IPC clone. Keep the existing array
    // and its prepared rows so switching panes does not rebuild every list.
    if (snapshot.ready === next.ready && snapshot.error === next.error &&
        snapshot.items.length === next.items.length && snapshot.items.every((item, index) => {
          const other = next.items[index];
          return item.url === other.url && item.title === other.title && item.visitedAt === other.visitedAt;
        })) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  // Allow one replacement for a stalled reply. An IPC response is decoded
  // even when we discard it, so coalesce later events across turns too.
  async function refresh() {
    if (!listeners.size) return;
    const ticket = ++request;
    if (reading) await Promise.resolve();
    if (ticket !== request) return;
    if (bridge() !== owner) { publish(unavailable); return; }
    if (inFlight >= 2) {
      queued = ticket;
      return;
    }
    queued = 0;
    inFlight++;
    reading = true;
    let next: Snapshot;
    try {
      next = { ...await control.read(scope), ready: true };
    } catch {
      next = { ...snapshot, ready: true, error: "Couldn’t load browser history. Try again." };
    } finally {
      inFlight--;
      if (queued === request) {
        queued = 0;
        void refresh();
      }
    }
    if (ticket !== request) return;
    reading = false;
    publish(bridge() === owner ? next : unavailable);
  }

  return {
    getSnapshot: () => snapshot,
    getServerSnapshot: () => initial,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        detach = control.subscribe(() => {
          notifications++;
          void refresh();
        });
        target.addEventListener("focus", refresh);
        void refresh();
      }
      return () => {
        if (!listeners.delete(listener) || listeners.size) return;
        generation++;
        request++;
        queued = 0;
        snapshot = initial;
        reading = false;
        target.removeEventListener("focus", refresh);
        detach?.();
      };
    },
    retry: refresh,
    async command(action: DesktopBrowserHistoryCommand) {
      const session = generation;
      const before = notifications;
      if (bridge() !== owner || !listeners.size) return false;
      let ok = false;
      try { ok = await control.command(action); } catch { /* Report the failed edit below. */ }
      if (session !== generation || bridge() !== owner) return false;
      // The desktop broadcasts the edit before it answers the command. Do
      // one fallback read only when a notification hasn't already covered it.
      if (!ok) publish({ ...snapshot, error: "Couldn’t update browser history. Try again." });
      else if (notifications === before) void refresh();
      return ok;
    },
  };
}

const disconnected = {
  getSnapshot: () => unavailable,
  getServerSnapshot: () => initial,
  subscribe: () => () => {},
  command: async () => false,
  retry: async () => {},
};
