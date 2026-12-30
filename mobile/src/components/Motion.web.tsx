import { useEffect, useRef } from "react";
import engine from "../lib/motion-canvas";
import type { MotionProps } from "./MotionProps";

export function Motion({ frame, onPaint }: MotionProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<ReturnType<typeof engine.mount> | null>(null);
  const first = useRef({ frame, onPaint });
  useEffect(() => {
    if (!canvas.current) return;
    const el = canvas.current;
    const initial = first.current;
    const observer = new MutationObserver(() => {
      if (el.dataset.broskiPainted !== undefined) { initial.onPaint(); observer.disconnect(); }
    });
    if (initial.frame.broski) observer.observe(el, { attributes: true, attributeFilter: ["data-broski-painted"] });
    view.current = engine.mount(el,initial.frame);
    if (!initial.frame.broski) initial.onPaint();
    return () => { observer.disconnect(); view.current?.dispose(); view.current = null; };
  }, []);
  useEffect(() => { view.current?.update(frame); }, [frame]);
  return <canvas aria-hidden="true" ref={canvas} data-breadboard-stage={frame.stage}
    style={{ display: "block", width: "100%", height: "100%", pointerEvents: "none" }}/>;
}
