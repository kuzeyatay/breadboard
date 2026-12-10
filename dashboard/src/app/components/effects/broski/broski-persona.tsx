"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useSurfaceTheme } from "../use-surface-theme";
import { broskiLayout, broskiSupported, newBroskiInstance, registerBroski, type BroskiInstance } from "./broski-engine";
import {
  broskiFeelingForPrompt, broskiFeelingInAnswer, broskiReactionFor, broskiStageFor, getBroskiEnabled, subscribeBroski, type BroskiGesture,
} from "./broski-stage";

/** The last text typed into a composer, read when a turn starts. Shared by every Broski. */
let lastPrompt = "";

/** The settings switch: Broski in place of the thinking orb, on this device. */
export function useBroskiEnabled(): boolean {
  return useSyncExternalStore(subscribeBroski, getBroskiEnabled, () => true);
}

const BOOPS: BroskiGesture[] = ["giggle", "laugh", "joy", "surprised", "tilt", "skeptical", "excited"];
const isTypingTarget = (el: EventTarget | null): el is HTMLElement =>
  el instanceof HTMLElement && (el instanceof HTMLTextAreaElement || el.isContentEditable ||
    (el instanceof HTMLInputElement && el.type === "text"));

/**
 * Broski, standing where the thinking orb would. He acts out the turn's stage
 * (the same stages the orb has icons for), reacts to you typing, to sending,
 * and to the finished answer, and keeps following your cursor afterwards.
 */
export default function BroskiPersona({
  label,
  active,
  failed = false,
  answer,
  size = 60,
  fallback = null,
}: {
  label?: string;
  active: boolean;
  failed?: boolean;
  answer?: string;
  size?: number;
  /** Shown instead when this machine cannot draw Broski (no WebGL2). */
  fallback?: ReactNode;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const instanceRef = useRef<BroskiInstance | null>(null);
  // Assume support for the first render (server and hydration agree), then check.
  const [supported, setSupported] = useState(true);
  useEffect(() => { if (!broskiSupported()) setSupported(false); }, []);
  const theme = useSurfaceTheme();
  const dark = theme === "dark";
  const answerRef = useRef(answer);
  answerRef.current = answer;

  // Mount: register with the shared renderer, follow the cursor and the composer.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !supported || !broskiSupported()) return;
    const it = newBroskiInstance(canvas, document.documentElement.dataset["theme"] === "dark");
    instanceRef.current = it;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMotion = () => { it.engine.calm = motion.matches; };
    onMotion();
    motion.addEventListener("change", onMotion);
    const unregister = registerBroski(it);
    const io = new IntersectionObserver(([entry]) => { it.visible = entry?.isIntersecting ?? false; });
    io.observe(canvas);

    const engine = it.engine;
    const lookAt = (x: number, y: number) => {
      const r = canvas.getBoundingClientRect();
      engine.attend(broskiLayout(r.width, r.height).lookTarget(x - r.left, y - r.top));
    };
    // Throttle for unprompted reactions, so he stays lively without twitching.
    let lastReaction = 0;
    const react = (g: BroskiGesture, gapMs = 2500) => {
      const now = performance.now();
      if (now - lastReaction < gapMs) return;
      lastReaction = now;
      engine.perform(g);
    };
    let lastActivity = performance.now();
    let dozing = false;
    const activity = () => { lastActivity = performance.now(); dozing = false; engine.wake(); };

    let lastMove = { x: 0, y: 0, t: 0 }, hovering = false;
    const onPointer = (e: PointerEvent) => {
      activity();
      if (!it.visible) return;
      lookAt(e.clientX, e.clientY);
      const r = canvas.getBoundingClientRect();
      const L = broskiLayout(r.width, r.height);
      const x = e.clientX - r.left, y = e.clientY - r.top;
      // Closeness to his head: brightens and grins up close.
      const dist = Math.hypot(x - L.hx, y - L.hy);
      engine.near = Math.max(0, Math.min(1, 1 - (dist - 40) / 160));
      const onHead = L.isOnHead(x, y);
      if (onHead && !hovering && engine.stage === "idle") react("giggle", 3000);
      hovering = onHead;
      // A fast flick of the cursor nearby startles him.
      const now = performance.now(), dt = now - lastMove.t;
      if (dt > 0 && dt < 100 && dist < 260) {
        const speed = Math.hypot(e.clientX - lastMove.x, e.clientY - lastMove.y) / dt;
        if (speed > 3.5) react("surprised", 4000);
      }
      lastMove = { x: e.clientX, y: e.clientY, t: now };
    };
    const onInput = (e: Event) => {
      activity();
      if (!isTypingTarget(e.target)) return;
      const text = "value" in e.target ? String((e.target as HTMLTextAreaElement).value) : e.target.textContent ?? "";
      lastPrompt = text;
      if (!it.visible) return;
      const r = e.target.getBoundingClientRect();
      lookAt(r.left + Math.min(r.width, 240), r.top + r.height / 2);
      if (engine.stage !== "idle") return;
      const feeling = broskiFeelingForPrompt(text);
      if (feeling && feeling !== lastFeeling) { lastFeeling = feeling; react(feeling, 1500); }
      else react("listen", 4500);
    };
    let lastFeeling: BroskiGesture | null = null;
    // Scrolling the chat: he glances the way the page moves.
    const onWheel = (e: WheelEvent) => {
      activity();
      if (!it.visible || engine.stage !== "idle") return;
      engine.attend([engine.pose.eye[0], e.deltaY > 0 ? -0.7 : 0.7]);
    };
    const onKey = () => activity();
    // Nobody around for a minute: he dozes off until you come back.
    const dozer = window.setInterval(() => {
      if (engine.stage === "idle" && performance.now() - lastActivity > 60_000) {
        if (!engine.asleep && !dozing) {
          dozing = true;
          engine.perform("yawn");
          window.setTimeout(() => { if (dozing) engine.sleep(); }, 2000);
        }
      }
    }, 5000);
    window.addEventListener("pointermove", onPointer, { passive: true });
    window.addEventListener("input", onInput, { passive: true, capture: true });
    window.addEventListener("wheel", onWheel, { passive: true });
    window.addEventListener("keydown", onKey, { passive: true });
    return () => {
      window.clearInterval(dozer);
      window.removeEventListener("pointermove", onPointer);
      window.removeEventListener("input", onInput, { capture: true });
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKey);
      motion.removeEventListener("change", onMotion);
      io.disconnect();
      unregister();
      instanceRef.current = null;
    };
  }, [supported]);

  useEffect(() => { if (instanceRef.current) instanceRef.current.dark = dark ? 1 : 0; }, [dark]);

  // Stage follows the status line; the start and end of a turn get a reaction.
  const wasActive = useRef<boolean | null>(null);
  useEffect(() => {
    const engine = instanceRef.current?.engine;
    if (!engine) return;
    engine.setStage(broskiStageFor(label, active));
    // A new turn (the row usually mounts already active): react to what you sent.
    if (wasActive.current !== true && active) engine.perform(broskiFeelingForPrompt(lastPrompt) ?? "surprised");
    if (wasActive.current === true && !active) engine.perform(broskiReactionFor(answerRef.current, failed));
    wasActive.current = active;
  }, [label, active, failed]);

  // Words in the answer as it streams: "failed" makes him sad, "wow" amazed, and so on.
  // Only whole words are read (up to the last space), each stretch once; a saved answer
  // that is already on screen when he mounts is not replayed.
  const readUpTo = useRef<number | null>(null);
  const lastWordReaction = useRef(0);
  useEffect(() => {
    const engine = instanceRef.current?.engine;
    const text = answer ?? "";
    if (readUpTo.current === null || text.length < readUpTo.current) {
      readUpTo.current = active ? 0 : text.length;
    }
    if (!engine || !active) { readUpTo.current = text.length; return; }
    const end = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\n"));
    if (end <= readUpTo.current) return;
    const feeling = broskiFeelingInAnswer(text.slice(readUpTo.current, end));
    readUpTo.current = end;
    const now = performance.now();
    if (feeling && now - lastWordReaction.current > 2200) {
      lastWordReaction.current = now;
      engine.perform(feeling);
    }
  }, [answer, active]);

  // Taps: head = a playful reaction, elsewhere = look there, double = wink, hold = listen.
  const press = useRef<{ x: number; y: number; long: boolean; timer: number } | null>(null);
  const single = useRef(0);
  const local = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, L: broskiLayout(r.width, r.height) };
  };

  if (!supported) return <>{fallback}</>;
  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={active ? `Broski, ${label ?? "thinking"}` : "Broski"}
      className="bb-broski self-center"
      data-broski-stage={broskiStageFor(label, active)}
      style={{ width: size, height: size, flex: "none", cursor: "pointer", touchAction: "none", margin: "-10px 2px -10px -6px" }}
      onPointerDown={(e) => {
        e.stopPropagation();
        const timer = window.setTimeout(() => {
          if (press.current) { press.current.long = true; instanceRef.current?.engine.perform("listen"); }
        }, 600);
        press.current = { x: e.clientX, y: e.clientY, long: false, timer };
      }}
      onPointerUp={(e) => {
        const p = press.current;
        press.current = null;
        if (!p) return;
        window.clearTimeout(p.timer);
        if (p.long || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 6) return;
        const engine = instanceRef.current?.engine;
        if (!engine) return;
        const { x, y, L } = local(e);
        if (single.current) {
          window.clearTimeout(single.current);
          single.current = 0;
          engine.perform(x < L.hx ? "winkLeft" : "winkRight");
          return;
        }
        single.current = window.setTimeout(() => {
          single.current = 0;
          if (L.isOnHead(x, y)) engine.perform(BOOPS[Math.floor(Math.random() * BOOPS.length)]);
          else { engine.attend(L.lookTarget(x, y)); engine.perform("blink"); }
        }, 250);
      }}
      // The status row can be a disclosure button; playing with Broski must not toggle it.
      onClick={(e) => e.stopPropagation()}
    />
  );
}
