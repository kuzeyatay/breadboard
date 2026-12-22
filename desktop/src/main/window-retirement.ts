import type { BrowserWindow } from "electron";

const retiring = new WeakSet<BrowserWindow>();
const detached = new WeakSet<BrowserWindow>();

/** Once final shutdown starts, a delayed resize, blur or tab commit must
 * never put native views back on the parent while Windows is releasing them. */
export function windowViewsDetached(window: BrowserWindow): boolean {
  return detached.has(window);
}

/**
 * Windows UI Automation can still be walking sibling providers when Electron
 * destroys their parent HWND. Remove the children while the parent is alive.
 * The owner of each WebContents remains responsible for closing it.
 */
export function detachWindowViews(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  // hide() itself can synchronously trigger focus or layout callbacks.
  detached.add(window);
  try {
    window.hide();
  } catch (error) {
    if (!window.isDestroyed()) console.warn("[desktop] Could not hide a closing window", error);
  }
  if (window.isDestroyed()) return;
  try {
    const parent = window.contentView;
    for (const child of [...parent.children].reverse()) {
      if (window.isDestroyed()) return;
      try {
        parent.removeChildView(child);
      } catch (error) {
        if (!window.isDestroyed()) console.warn("[desktop] Could not detach a closing view", error);
      }
    }
  } catch (error) {
    // The native content view can have gone away before "closed" is emitted.
    // A lost parent must not strand the other windows during app.quit().
    if (!window.isDestroyed()) console.warn("[desktop] Could not list closing views", error);
  }
}

/** Only for windows whose retirement has already been decided by the owner. */
export function retireWindow(window: BrowserWindow): void {
  if (window.isDestroyed() || retiring.has(window)) return;
  if (process.platform !== "win32") {
    window.destroy();
    return;
  }
  retiring.add(window);
  detachWindowViews(window);
  // Give UI Automation one message-loop turn to release the child providers.
  setImmediate(() => {
    if (!window.isDestroyed()) window.destroy();
  });
}
