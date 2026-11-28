"use client";

import { type CSSProperties, type PointerEvent, type RefObject } from "react";
import { useTerminalHeaderClickGuard } from "../terminal-header-click-guard";

interface Props {
  dockStyle: CSSProperties;
  positionRef?: RefObject<HTMLDivElement | null>;
  resizing: boolean;
  /** The dock is fully open, so activating the grip closes it. */
  open: boolean;
  /** Keyboard (and hydration-replayed) activation. A pointer click is decided
   * by `onResizeEnd`, which owns the gesture from press to release so the
   * press can prepare the open before the finger lifts. */
  onToggle: () => void;
  onResizeStart: (event: PointerEvent<HTMLElement>) => void;
  onResizeMove: (event: PointerEvent<HTMLElement>) => void;
  onResizeEnd: (event: PointerEvent<HTMLElement>) => void;
}

/** Share the dock's height and animation, but stay outside its clipped content
 * so the grip can straddle the top border without exposing the transcript.
 * The 2px offset centers it on the inset outline rather than the dock's box.
 *
 * The grip is a toggle like the bar it sits on: a click opens the dock fully
 * (from shut or from a partial drag) and closes a fully open one. */
export default function TerminalDockHandle({ dockStyle, positionRef, resizing, open, onToggle, onResizeStart, onResizeMove, onResizeEnd }: Props) {
  const clickGuard = useTerminalHeaderClickGuard();

  function finish(event: PointerEvent<HTMLElement>) {
    onResizeEnd(event);
    clickGuard.endPointerSequence();
  }

  return (
    <div
      ref={positionRef}
      data-terminal-handle-position
      className="pointer-events-none fixed inset-x-0 z-50 h-0"
      style={{ bottom: dockStyle.height, transform: dockStyle.transform, transition: dockStyle.transition, willChange: dockStyle.willChange }}
    >
      <button
        type="button"
        data-terminal-grip
        aria-label={open ? "Close terminal" : "Fully open terminal"}
        aria-expanded={open}
        title={open ? "Click to close, or drag to resize the terminal" : "Click to fully open, or drag to resize the terminal"}
        className="group pointer-events-auto absolute left-1/2 top-[2px] flex h-6 w-24 -translate-x-1/2 -translate-y-1/2 cursor-row-resize touch-none items-center justify-center rounded-full border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--botanical)]"
        onPointerDown={event => {
          if (event.button !== 0) return;
          clickGuard.beginPointerSequence();
          onResizeStart(event);
        }}
        onPointerMove={onResizeMove}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
        onClick={() => { if (clickGuard.shouldHandleClick()) onToggle(); }}
      >
        <span
          aria-hidden="true"
          className={`h-2 w-16 rounded-full border border-[rgba(79,112,108,0.3)] shadow-[0_1px_4px_rgba(74,91,70,0.18)] transition-colors ${
            resizing ? "bg-[var(--botanical-hover)]" : "bg-[var(--botanical)] group-hover:bg-[var(--botanical-hover)]"
          }`}
        />
      </button>
    </div>
  );
}
