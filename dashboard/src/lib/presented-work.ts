import { getDesktopTabsSnapshot, subscribeDesktopTabs } from "./desktop-browser-tabs.ts";
import { presentedWorkEnabled } from "./resource-experiments.ts";

let sleeping = false;
const sleepListeners = new Set<() => void>();
export function setPageSleeping(next: boolean) {
  if (sleeping === next) return;
  sleeping = next;
  // A failing widget must not leave the remaining widgets asleep. Return
  // the failure to the lifecycle API after notifying every subscriber.
  let failed = false;
  for (const listener of sleepListeners) {
    try { listener(); } catch { failed = true; }
  }
  if (failed) throw new Error("Page work transition failed");
}

export function pageWorkAllowed() {
  return !sleeping && (presentedWorkEnabled ? pagePresented() : !document.hidden);
}

// Ordinary browsers may refresh without a desktop identity. Restoring scroll
// or focus requires an identified active, incoming or visible split pane.
export function pageCanRestore() {
  const state = getDesktopTabsSnapshot();
  return !sleeping && state?.enabled === true && state.selfId != null && pagePresented();
}

// Chromium can report the guest as visible behind another tab. The shell
// also knows which panes are presented and which one is about to be shown.
export function pagePresented(): boolean {
  if (document.hidden) return false;
  const state = getDesktopTabsSnapshot();
  if (!state) return true;
  if (state.preparingNewTab) return false;
  if (state.enabled === false) return true;
  if (state.selfId == null) return state.notificationPageVisible ?? true;
  // A Terminal beside a web page stays live even when its wallpaper is covered.
  return state.selfId === state.activeId ||
    (state.visibleIds?.includes(state.selfId) ?? state.selfId === (state.visibleId ?? state.presentedId));
}

export function onPresentationChange(change: (presented: boolean) => void): () => void {
  return watchPresentation(pagePresented, change);
}

function watchPresentation(read: () => boolean, change: (presented: boolean) => void) {
  let previous: boolean | undefined;
  const check = () => {
    const presented = read();
    if (previous === presented) return;
    previous = presented;
    change(presented);
  };
  document.addEventListener("visibilitychange", check);
  const unsubscribe = subscribeDesktopTabs(check);
  check();
  return () => {
    unsubscribe();
    document.removeEventListener("visibilitychange", check);
  };
}

/** One steady timer while presented. Missed intervals are never replayed. */
export function presentedInterval(
  refresh: () => void,
  period: number,
  options: { focus?: boolean; keepAlive?: () => boolean; deferCovered?: boolean } = {},
) {
  let timer: number | undefined;
  let delay = period;
  let visible: boolean | undefined;
  let disposed = false;
  let resumedAt = -Infinity;
  // A native Garden window can stay document-visible under another tab.
  // Keep the cadence, but only catch up on reveal if a tick was actually
  // missed. A rapid switch should not add a request to the first frame.
  const deferCovered = options.deferCovered && !presentedWorkEnabled;
  // Blur alone says nothing about whether a pane is visible. Only opt-in
  // polls defer on minimize. Leave drawing, input and tab restoration alone.
  const presented = options.deferCovered
    ? () => pagePresented() && getDesktopTabsSnapshot()?.windowMinimized !== true
    : pagePresented;
  let missed = false;
  const tick = () => {
    if (disposed) return;
    if (deferCovered && !presented() && !options.keepAlive?.()) {
      missed = true;
      return;
    }
    missed = false;
    refresh();
  };
  const sync = () => {
    if (disposed) return;
    if (visible || options.keepAlive?.()) {
      timer ??= window.setInterval(tick, delay);
    } else {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
  const changed = (presented: boolean) => {
    const resuming = visible === false && presented;
    visible = presented;
    sync();
    if (resuming) {
      resumedAt = performance.now();
      tick();
    }
  };
  const visibility = () => changed(!sleeping && (presentedWorkEnabled ? presented() : !document.hidden));
  sleepListeners.add(visibility);
  const unsubscribe = presentedWorkEnabled ? watchPresentation(presented, shown => changed(!sleeping && shown)) : (() => {
    // Keep the original browser visibility boundary until shell visibility
    // has passed paired tests for split windows and presentation handoffs.
    document.addEventListener("visibilitychange", visibility);
    visibility();
    return () => document.removeEventListener("visibilitychange", visibility);
  })();
  const stopCover = deferCovered ? watchPresentation(presented, shown => {
    if (!disposed && visible && shown && missed) {
      resumedAt = performance.now();
      tick();
    }
  }) : undefined;
  const focus = () => {
    if (visible && performance.now() - resumedAt > 250) tick();
  };
  if (options.focus) window.addEventListener("focus", focus);
  return {
    sync,
    settled(success: boolean) {
      const next = success ? period : Math.min(delay * 2, Math.max(period, 30_000));
      if (next !== delay) {
        window.clearInterval(timer);
        timer = undefined;
        delay = next;
      }
      sync();
    },
    stop() {
      disposed = true;
      sleepListeners.delete(visibility);
      window.clearInterval(timer);
      if (options.focus) window.removeEventListener("focus", focus);
      stopCover?.();
      unsubscribe();
    },
  };
}
