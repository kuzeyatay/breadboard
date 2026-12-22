"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

// A rail can hold every chat an account ever had. Drawing all of them costs
// about fifteen elements, an icon and sixty React fibers per row: a thousand
// chats is ~15k elements and ~130k fibers per open Terminal, and several
// Breadboard pages share one renderer heap. Only the rows near the visible
// part of the list are drawn. A spacer as tall as the undrawn rows keeps the
// scrollbar, and the rail's own height, exactly what the full list would give.

/** Rows drawn before anything has been measured: a little over two tall rails. */
export const PROGRESSIVE_FIRST_ROWS = 60;
/** Rows are drawn this far below the visible bottom, so a scroll never lands on the spacer. */
export const PROGRESSIVE_AHEAD_PX = 1200;
/** Extra rows added with every growth step, so a steady scroll grows in batches, not row by row. */
export const PROGRESSIVE_BATCH_ROWS = 20;
/** Row pitch used until a drawn row can be measured (a one-line row plus its gap). */
export const PROGRESSIVE_ESTIMATED_PITCH_PX = 34;

/** How many rows to draw: the current limit, stretched to keep `keepIndex` drawn. */
export function progressiveShown(limit: number, total: number, keepIndex: number): number {
  return Math.max(0, Math.min(total, Math.max(limit, keepIndex + 1)));
}

/** The limit after the spacer came `reachPx` pixels into the draw-ahead zone. */
export function grownLimit(limit: number, shown: number, total: number, reachPx: number, pitchPx: number): number {
  if (reachPx <= 0 || shown >= total) return limit;
  const pitch = pitchPx > 0 ? pitchPx : PROGRESSIVE_ESTIMATED_PITCH_PX;
  return Math.min(total, Math.max(limit, shown) + Math.ceil(reachPx / pitch) + PROGRESSIVE_BATCH_ROWS);
}

/** Rows inserted while some are drawn raise the limit with them, so a new chat
 * at the top never pushes an already drawn row (and any menu or dialog it has
 * open) out of the list. */
export function limitAfterResize(limit: number, previousTotal: number, total: number): number {
  return total > previousTotal ? limit + (total - previousTotal) : limit;
}

function sameFields(a: object, b: object): boolean {
  const left = Object.keys(a);
  if (left.length !== Object.keys(b).length) return false;
  for (const key of left) {
    if (!Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}

/** `next` with every row whose fields all match the previous row of the same id
 * replaced by that previous object. Memoized rows then bail on identity, so a
 * poll that changed one chat re-renders one row instead of the whole list. */
export function reuseUnchangedRows<T extends { id: string }>(previous: ReadonlyMap<string, T>, next: readonly T[]): T[] {
  return next.map((row) => {
    const old = previous.get(row.id);
    return old && old !== row && sameFields(old, row) ? old : row;
  });
}

/** Keeps row object identity across list refreshes whose rows did not change. */
export function useStableRows<T extends { id: string }>(rows: T[]): T[] {
  const [stable, setStable] = useState<{ input: T[]; output: T[] }>(() => ({ input: rows, output: rows }));
  if (stable.input === rows) return stable.output;
  // Derived during render, like any prop-derived state: the rows handed down
  // in this same render are already the reused objects.
  const output = reuseUnchangedRows(new Map(stable.output.map((row) => [row.id, row])), rows);
  setStable({ input: rows, output });
  return output;
}

/**
 * Draws a long list progressively. Put `scroller` on the element that scrolls
 * the list, and render `spacer` right after the list's `<ul>` while `shown` is
 * below the row count. The count only grows while the list is mounted, so a
 * row never disappears under the pointer.
 */
export function useProgressiveRows({ total, keepIndex }: { total: number; keepIndex: number }): {
  shown: number;
  scroller: RefObject<HTMLDivElement | null>;
  spacer: (node: HTMLDivElement | null) => void;
} {
  const scroller = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const [state, setState] = useState({ limit: PROGRESSIVE_FIRST_ROWS, total });
  let limit = state.limit;
  if (state.total !== total) {
    // Adjusted during render so the same commit that inserts a row keeps the
    // last drawn row mounted (an effect would unmount it for one frame).
    limit = limitAfterResize(state.limit, state.total, total);
    setState({ limit, total });
  }
  const shown = progressiveShown(limit, total, keepIndex);
  const pitch = useRef(PROGRESSIVE_ESTIMATED_PITCH_PX);
  const current = useRef({ limit, shown, total });

  // Measures the drawn rows and sizes the spacer for the undrawn ones. Rows
  // whose list is hidden (a collapsed rail or section) measure zero and keep
  // the last good pitch.
  const measure = useCallback(() => {
    const element = spacer.current;
    if (!element) return;
    const rows = element.previousElementSibling?.children;
    if (rows && rows.length >= 2) {
      const first = rows[0].getBoundingClientRect().top;
      const last = rows[rows.length - 1].getBoundingClientRect().top;
      const measured = (last - first) / (rows.length - 1);
      if (measured > 0) pitch.current = measured;
    }
    const { shown: drawn, total: all } = current.current;
    element.style.height = `${Math.round(Math.max(0, all - drawn) * pitch.current)}px`;
    // Never the scroll anchor: rows drawn into a view that only showed spacer
    // must land where the full list had them, not push the view down.
    element.style.overflowAnchor = "none";
  }, []);

  // `sync` draws the new rows before the next paint. Only for calls from
  // browser events; inside React's own commit the update is left to React.
  const fill = useCallback((sync = false) => {
    const box = scroller.current;
    const element = spacer.current;
    if (!box || !element) return;
    const view = box.getBoundingClientRect();
    if (view.height === 0) return;
    const reach = view.bottom + PROGRESSIVE_AHEAD_PX - element.getBoundingClientRect().top;
    const { limit: drawLimit, shown: drawn, total: all } = current.current;
    const next = grownLimit(drawLimit, drawn, all, reach, pitch.current);
    if (next <= drawn) return;
    const grow = () => setState((value) => ({ ...value, limit: Math.max(value.limit, next) }));
    if (sync) flushSync(grow);
    else grow();
  }, []);

  // Before paint, so the spacer never shows at the wrong height.
  useLayoutEffect(() => {
    current.current = { limit, shown, total };
    measure();
  }, [measure, limit, shown, total]);

  // After every commit that still leaves rows undrawn: a tall rail, or rows
  // that were just added, may need more drawn to fill the draw-ahead zone.
  useEffect(() => {
    if (shown < total) fill();
  }, [fill, shown, total]);

  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    // Scroll events arrive once per frame, before it paints. Drawing in the
    // same event means a dragged scrollbar never shows an undrawn frame.
    const onScroll = () => fill(true);
    box.addEventListener("scroll", onScroll, { passive: true });
    // Expanding a collapsed rail or section, or a taller window, uncovers more
    // of the list without any scroll.
    const resize = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          measure();
          fill(true);
        })
      : null;
    resize?.observe(box);
    return () => {
      box.removeEventListener("scroll", onScroll);
      resize?.disconnect();
    };
  }, [fill, measure]);

  // A callback ref: the spacer also mounts without any count changing, when a
  // collapsed Recents section is opened, and must be sized then too.
  const spacerRef = useCallback((node: HTMLDivElement | null) => {
    spacer.current = node;
    if (!node) return;
    measure();
    fill();
  }, [measure, fill]);

  return { shown, scroller, spacer: spacerRef };
}
