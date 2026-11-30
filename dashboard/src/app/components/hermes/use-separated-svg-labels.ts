"use client";

import { useEffect, type RefObject } from "react";

/**
 * Keeps the labels of a drawn figure from printing on top of each other.
 *
 * A view places its Svg labels by hand, and sometimes places three of them at
 * the same spot ("Intake valve", "Spark plug" and "Exhaust valve" above an
 * engine cylinder, unreadable). The builder is told about overlaps it can be
 * shown in the program, but a label whose position is computed, or one the
 * estimate misjudged, can still collide. This is the guarantee: whatever the
 * program says, the labels the reader sees are measured in the browser and
 * any that overlap are moved a line up or down until they do not.
 *
 * It runs after the figure mounts and again whenever the figure changes (a
 * stage switch moves parts and their labels).
 */
export function useSeparatedSvgLabels(rootRef: RefObject<HTMLElement | null>, ready: boolean): void {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !ready) return;
    let frame = 0;
    let applying = false;
    const separate = () => {
      frame = 0;
      applying = true;
      try {
        for (const svg of root.querySelectorAll<SVGSVGElement>("svg.openui-intelligent-svg")) separateLabels(svg);
      } finally {
        // Our own attribute writes must not schedule another pass.
        queueMicrotask(() => { applying = false; });
      }
    };
    const schedule = () => { if (!frame && !applying) frame = requestAnimationFrame(separate); };
    const observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["x", "y", "points", "d", "cx", "cy"], characterData: true });
    schedule();
    return () => { observer.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [rootRef, ready]);
}

interface Box { left: number; right: number; top: number; bottom: number }

const overlap = (a: Box, b: Box) =>
  Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;

/** Exported for the browser test. Moves overlapping <text> elements of one svg apart, in the svg's own units. */
export function separateLabels(svg: SVGSVGElement): void {
  const texts = [...svg.querySelectorAll<SVGTextElement>("text")].filter((text) => (text.textContent ?? "").trim());
  if (texts.length < 2) return;
  // Start from where the program put them, not from an earlier pass.
  for (const text of texts) {
    if (text.dataset.bbNudged) { text.removeAttribute("transform"); delete text.dataset.bbNudged; }
  }
  const view = svg.viewBox.baseVal;
  const bounds = view && view.width > 0 ? { top: view.y, bottom: view.y + view.height } : null;
  const placed: Box[] = [];
  for (const text of texts) {
    let bbox: DOMRect;
    try { bbox = text.getBBox(); } catch { continue; }
    if (!bbox.width || !bbox.height) continue;
    const boxAt = (dy: number): Box => ({ left: bbox.x - 1, right: bbox.x + bbox.width + 1, top: bbox.y + dy, bottom: bbox.y + bbox.height + dy });
    const line = bbox.height + 2;
    let chosen = 0;
    if (placed.some((other) => overlap(boxAt(0), other))) {
      // The nearest free line, trying below and above alternately, kept inside the drawing.
      const tries = [1, -1, 2, -2, 3, -3, 4, -4].map((step) => step * line);
      const free = tries.find((dy) => {
        const box = boxAt(dy);
        if (bounds && (box.top < bounds.top || box.bottom > bounds.bottom)) return false;
        return !placed.some((other) => overlap(box, other));
      });
      // If nothing is free inside the drawing, allow the first free line outside it rather than leave an overlap.
      chosen = free ?? tries.find((dy) => !placed.some((other) => overlap(boxAt(dy), other))) ?? 0;
    }
    if (chosen !== 0) {
      text.setAttribute("transform", `translate(0 ${chosen.toFixed(1)})`);
      text.dataset.bbNudged = "1";
    }
    placed.push(boxAt(chosen));
  }
}
