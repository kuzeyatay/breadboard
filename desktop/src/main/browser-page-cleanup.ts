import type { WebContents } from "electron";

// Browser services live as long as a page. Share one native destruction
// listener so temporary Electron navigation listeners still fit normally.
const cleanups = new WeakMap<WebContents, Array<() => void>>();

export function onBrowserPageDestroyed(contents: WebContents, cleanup: () => void): void {
  if (contents.isDestroyed()) { cleanup(); return; }
  const registered = cleanups.get(contents);
  if (registered) { registered.push(cleanup); return; }
  const callbacks = [cleanup];
  cleanups.set(contents, callbacks);
  contents.once("destroyed", () => {
    cleanups.delete(contents);
    for (const release of callbacks) {
      try { release(); }
      catch (error) { console.error("[browser] page cleanup failed", error); }
    }
  });
}
