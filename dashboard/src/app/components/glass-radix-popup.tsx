"use client";

// The kit's gooey popup (vendor/liquid-glass/glass-popup.tsx) on Radix popups: the
// surface swells out of its control as one body of glass, a neck thins and snaps,
// and closing plays it backwards. GlassPopup is written against Base UI's contract
// (`data-open` / `data-ending-style` on the content, kept mounted until the exit has
// run); GlassRadixContract gives a Radix content exactly that.

import { useLayoutEffect, useRef } from "react";
import { getGlassEngine } from "@/vendor/liquid-glass/engine";
import { GlassPopupAnchor, type GlassPopup } from "@/vendor/liquid-glass/glass-popup";

export { GlassPopupSurface, useGlassPopup, type GlassPopup } from "@/vendor/liquid-glass/glass-popup";

const HOLD = "bb-glass-radix-hold";
// Radix unmounts a closing content once its own CSS animation ends: this one runs
// until the glass is back inside the control (see `landed` below).
const CSS = `@media (prefers-reduced-motion:no-preference){[data-glass-popup][data-state=closed]:not([data-glass-off]){animation:${HOLD} 60s linear forwards}}` +
  `@keyframes ${HOLD}{to{opacity:1}}`;

/** Inside a Radix popup's content, after GlassPopupSurface. */
export function GlassRadixContract() {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const content = ref.current?.parentElement;
    if (!content) return;
    const sync = () => {
      if (content.dataset.state === "open") {
        content.setAttribute("data-open", "");
        content.removeAttribute("data-ending-style");
      } else {
        content.setAttribute("data-ending-style", "");
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(content, { attributes: true, attributeFilter: ["data-state"] });
    // GlassPopup finishes its hold the moment the glass has landed: let Radix go then.
    const landed = (event: AnimationEvent) => {
      if (!(event.target instanceof Element) || !event.target.hasAttribute("data-glass-hold")) return;
      for (const animation of content.getAnimations()) {
        if ((animation as CSSAnimation).animationName === HOLD) animation.finish();
      }
    };
    content.addEventListener("animationend", landed);
    return () => {
      observer.disconnect();
      content.removeEventListener("animationend", landed);
    };
  }, []);
  return (
    <>
      <style href="bb-glass-radix" precedence="default">{CSS}</style>
      <span ref={ref} hidden />
    </>
  );
}

/**
 * For a panel that stays mounted and is opened by `open` (Spotify's player): inside it, after
 * GlassPopupSurface. The panel carries `data-open` only while open; closing marks it
 * `data-ending-style` (kept on screen by CSS) until the glass is back inside its control.
 */
export function GlassOpenContract({ open }: { open: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    const panel = ref.current?.parentElement;
    if (!panel) return;
    if (open) panel.removeAttribute("data-ending-style");
    else if (wasOpen.current) {
      panel.setAttribute("data-ending-style", "");
      // No glass exit to wait for (reduced motion, no WebGL): the panel goes at once.
      requestAnimationFrame(() => {
        const hold = panel.querySelector(":scope > [data-glass-hold]");
        if (!hold || hold.getAnimations().length === 0) panel.removeAttribute("data-ending-style");
      });
    }
    wasOpen.current = open;
  }, [open]);
  useLayoutEffect(() => {
    const panel = ref.current?.parentElement;
    if (!panel) return;
    const landed = (event: AnimationEvent) => {
      if (event.target instanceof Element && event.target.hasAttribute("data-glass-hold")) panel.removeAttribute("data-ending-style");
    };
    panel.addEventListener("animationend", landed);
    return () => panel.removeEventListener("animationend", landed);
  }, []);
  return <span ref={ref} hidden />;
}

/**
 * The control's glass, as the first child of the control that opens the popup. The
 * control's own CSS fill gives way to it (`data-glass-ready`) only when there is WebGL;
 * without it the control keeps its CSS look. `keepFill`: the control's own picture (a
 * weather sky) stays under the glass.
 */
export function GlassRadixAnchor({ popup, keepFill = false }: { popup: GlassPopup; keepFill?: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const host = ref.current?.parentElement;
    if (!host || !getGlassEngine()) return;
    host.setAttribute("data-glass-host", "");
    // The popup engine sets data-glass-ready after its first successful draw.
    // Until then the normal widget fill keeps the first frame opaque.
    if (keepFill) host.setAttribute("data-glass-keep-fill", "");
    return () => {
      host.removeAttribute("data-glass-keep-fill");
      host.removeAttribute("data-glass-ready");
      host.removeAttribute("data-glass-host");
    };
  }, [keepFill]);
  return (
    <>
      <GlassPopupAnchor popup={popup} />
      <span ref={ref} hidden />
    </>
  );
}
