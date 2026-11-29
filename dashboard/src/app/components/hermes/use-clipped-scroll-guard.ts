"use client";

// Focusing a control scrolls every ancestor that clips it into view — even
// one with overflow: hidden, which has no scrollbar to scroll it back. A
// slider thumb or gadget frame focused near the bottom of the chat then shoved
// the whole app shell up and left a dead band under the window. Each axis an
// ancestor clips snaps back; an axis it scrolls (the chat itself) is left alone.

import { useEffect, type RefObject } from "react";

const CLIPS = /hidden|clip/;

/** `mounted` re-arms the guard once the element exists (it may render later). */
export function useClippedScrollGuard(rootRef: RefObject<HTMLElement | null>, mounted: unknown = true): void {
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const guarded: Array<{ element: Element; restore: () => void }> = [];
    for (let element = root.parentElement; element; element = element.parentElement) {
      const style = getComputedStyle(element);
      const holdTop = CLIPS.test(style.overflowY);
      const holdLeft = CLIPS.test(style.overflowX);
      if (!holdTop && !holdLeft) continue;
      const target = element;
      const top = target.scrollTop;
      const left = target.scrollLeft;
      guarded.push({
        element: target,
        restore: () => {
          if (holdTop && target.scrollTop !== top) target.scrollTop = top;
          if (holdLeft && target.scrollLeft !== left) target.scrollLeft = left;
        },
      });
    }
    // The document's own scroll events fire on window, not on <html>.
    const documentEntry = guarded.find((entry) => entry.element === document.documentElement);
    const onWindowScroll = () => documentEntry?.restore();
    for (const entry of guarded) {
      if (entry !== documentEntry) entry.element.addEventListener("scroll", entry.restore, { passive: true });
    }
    if (documentEntry) window.addEventListener("scroll", onWindowScroll, { passive: true });
    return () => {
      for (const entry of guarded) entry.element.removeEventListener("scroll", entry.restore);
      window.removeEventListener("scroll", onWindowScroll);
    };
  }, [rootRef, mounted]);
}
