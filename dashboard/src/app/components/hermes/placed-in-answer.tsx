"use client";

// Shows an interactive view right after the answer paragraph it illustrates
// instead of after the whole answer. The answer stays one markdown block (its
// selection offsets and highlights depend on that); the view is portalled into
// a host element inserted after the matching paragraph, marked so text
// selection skips it. Without a match it simply renders where it stands.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { matchesPlacement } from "@/lib/generative-ui/openui-placement";

export default function PlacedInAnswer({ anchor, children }: { anchor?: string; children: ReactNode }) {
  const markerRef = useRef<HTMLSpanElement | null>(null);
  const [host, setHost] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const marker = markerRef.current;
    if (!anchor || !marker) return;
    const message = marker.closest("[class~='group/assistant-message']");
    if (!message) return;
    const element = document.createElement("div");
    element.setAttribute("data-selection-exclude", "");
    element.setAttribute("data-openui-placement", "");
    element.className = "my-4";
    let frame = 0;
    const place = () => {
      frame = 0;
      const blocks = message.querySelectorAll(".chat-markdown > :not([data-openui-placement])");
      const target = Array.from(blocks).find((block) => matchesPlacement(block.textContent ?? "", anchor));
      if (!target) {
        element.remove();
        setHost(null);
        return;
      }
      if (target.nextElementSibling !== element) target.after(element);
      setHost(element);
    };
    place();
    // The answer re-renders (typing in, edits, math): keep the view in place.
    const observer = new MutationObserver((records) => {
      // The view's own updates (a slider moving) never move the view.
      if (records.every((record) => element.contains(record.target))) return;
      if (!frame) frame = window.requestAnimationFrame(place);
    });
    observer.observe(message, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
      element.remove();
      setHost(null);
    };
  }, [anchor]);

  return (
    <>
      <span ref={markerRef} hidden />
      {host ? createPortal(children, host) : children}
    </>
  );
}
