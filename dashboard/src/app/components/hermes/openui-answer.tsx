"use client";

import { fullSizeSinglePicture } from "./openui-answer-sizes";
import CompanionPlaceholder from "./companion-placeholder";
import { Renderer, type ActionEvent, type OpenUIError } from "@openuidev/react-lang";
import { ThemeProvider } from "@openuidev/intelligent-ui-library";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { OpenUiAnswerResource } from "@/lib/generative-ui/contracts";
import { liftComputedState } from "@/lib/generative-ui/openui-state-lift";
import { useClippedScrollGuard } from "./use-clipped-scroll-guard";
import { useSeparatedSvgLabels } from "./use-separated-svg-labels";
import { runLibraryAction } from "@/lib/openui/actions";
import { webUrl } from "@/lib/openui/components/style";
import { demoTools } from "@/lib/openui/demo-data";
import { openUiLibrary } from "@/lib/openui/library";

interface Props {
  resource: OpenUiAnswerResource;
  onMounted?: (id: string) => void;
  /** A button in the answer asked the assistant something. */
  onFollowUp?: (text: string) => void;
  /** The program is still arriving; render what parses so far. */
  streaming?: boolean;
}

// Remounts in the virtualized transcript draw at the last measured height, so
// rows below never jump while a card waits for its turn to mount.
const cardHeights = new Map<string, number>();
const ESTIMATED_HEIGHT = 520;
const PHOTO_STRIP_HEIGHT = 330;

function pageTheme(): "light" | "dark" {
  const root = document.documentElement;
  if (root.dataset.theme === "dark" || root.dataset.theme === "light") return root.dataset.theme;
  if (root.classList.contains("dark")) return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

// One observer for every card instead of one per card.
const themeListeners = new Set<(theme: "light" | "dark") => void>();
let themeObserver: MutationObserver | null = null;

function usePageTheme(): "light" | "dark" {
  const [theme, setTheme] = useState<"light" | "dark">(() => (typeof document === "undefined" ? "light" : pageTheme()));
  useEffect(() => {
    themeListeners.add(setTheme);
    if (!themeObserver) {
      themeObserver = new MutationObserver(() => {
        const next = pageTheme();
        themeListeners.forEach((listener) => listener(next));
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    }
    return () => {
      themeListeners.delete(setTheme);
      if (!themeListeners.size) { themeObserver?.disconnect(); themeObserver = null; }
    };
  }, []);
  return theme;
}

// Cards mount one at a time in idle slots, so opening a chat with many of them
// never blocks scrolling or input with one long task.
const mountQueue: Array<() => void> = [];
let mountScheduled = false;

function idle(callback: () => void): void {
  const win = window as Window & { requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => number };
  if (win.requestIdleCallback) win.requestIdleCallback(callback, { timeout: 300 });
  else window.setTimeout(callback, 16);
}

function scheduleMount(mount: () => void): () => void {
  mountQueue.push(mount);
  const drain = () => {
    mountScheduled = false;
    const next = mountQueue.shift();
    next?.();
    if (mountQueue.length) { mountScheduled = true; idle(drain); }
  };
  if (!mountScheduled) { mountScheduled = true; idle(drain); }
  return () => {
    const index = mountQueue.indexOf(mount);
    if (index >= 0) mountQueue.splice(index, 1);
  };
}

function useNearViewport(ref: RefObject<HTMLElement | null>, eager: boolean): boolean {
  const [ready, setReady] = useState(eager);
  useEffect(() => {
    if (ready) return;
    const element = ref.current;
    if (!element) return;
    let cancel: (() => void) | null = null;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting) || cancel) return;
      cancel = scheduleMount(() => setReady(true));
    }, { rootMargin: "700px 0px" });
    observer.observe(element);
    return () => { observer.disconnect(); cancel?.(); };
  }, [ref, ready]);
  return ready;
}

/**
 * Breadboard draws corners as squircles by default (globals.css), with circles
 * and pills kept round. The library styles itself at runtime, so its full-round
 * radii cannot carry `corner-shape: round` in source; this marks them. It only
 * looks at elements as they are added, in idle time, never the whole card again.
 */
function useFullRoundCorners(ref: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    const root = ref.current;
    if (!root || !active) return;
    const pending = new Set<Element>([root]);
    let scheduled = false;
    const mark = (element: HTMLElement) => {
      const raw = getComputedStyle(element).borderTopLeftRadius;
      if (!raw || raw === "0px") return;
      const width = element.offsetWidth, height = element.offsetHeight;
      if (!width || !height) return;
      const radius = raw.endsWith("%") ? (parseFloat(raw) / 100) * Math.min(width, height) : parseFloat(raw);
      if (radius >= Math.min(width, height) / 2 - 0.5) element.style.setProperty("corner-shape", "round");
    };
    const pass = () => {
      scheduled = false;
      const batch = [...pending];
      pending.clear();
      for (const node of batch) {
        if (!node.isConnected) continue;
        if (node instanceof HTMLElement) mark(node);
        for (const element of node.querySelectorAll<HTMLElement>("*")) mark(element);
      }
    };
    const schedule = () => { if (!scheduled) { scheduled = true; idle(pass); } };
    schedule();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) if (node instanceof Element) pending.add(node);
      }
      if (pending.size) schedule();
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [ref, active]);
}

function OpenUiAnswer({ resource, onFollowUp, onMounted, streaming = false }: Props) {
  const theme = usePageTheme();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [errors, setErrors] = useState<OpenUIError[]>([]);
  const [notice, setNotice] = useState("");
  const program = useMemo(() => liftComputedState(fullSizeSinglePicture(resource.data.program)), [resource.data.program]);
  // A card being generated right now is on screen already; mount it at once.
  const ready = useNearViewport(rootRef, streaming || Boolean(onMounted));
  useEffect(() => {
    if (ready) onMounted?.(resource.id);
  }, [ready, resource.id, onMounted]);
  useFullRoundCorners(rootRef, ready);
  // Whatever the program says, labels of a drawn figure never print over each other.
  useSeparatedSvgLabels(rootRef, ready);
  // Dragging a slider focuses its thumb; that must not scroll the app shell.
  useClippedScrollGuard(rootRef, ready);

  useEffect(() => {
    const element = rootRef.current;
    if (!element || !ready) return;
    const observer = new ResizeObserver(([entry]) => {
      const height = Math.round(entry.contentRect.height);
      if (height > 40) cardHeights.set(resource.id, height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ready, resource.id]);

  const onError = useCallback((list: OpenUIError[]) => {
    // Warnings still render; only real errors are worth showing.
    setErrors(list.filter((error) => (error as { severity?: string }).severity !== "warning"));
  }, []);

  const onAction = useCallback((event: ActionEvent) => {
    const custom = runLibraryAction(event);
    if (custom) {
      void custom.then((ok) => setNotice(ok ? "Copied to the clipboard" : "Could not copy"));
      return;
    }
    if (event.type === "open_url") {
      const url = webUrl((event.params as { url?: unknown })?.url);
      if (url) window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    const text = event.humanFriendlyMessage?.trim();
    if (text && onFollowUp) onFollowUp(text);
  }, [onFollowUp]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 2400);
    return () => window.clearTimeout(timer);
  }, [notice]);

  if (!ready) {
    const photos = program.startsWith("root = Col([strip])");
    const photoCount = photos ? (program.match(/^p\d+ = Figure\(/gm)?.length ?? 1) : 0;
    const estimate = photos ? Math.max(1, Math.ceil(photoCount / 3)) * PHOTO_STRIP_HEIGHT : ESTIMATED_HEIGHT;
    return (
      <div
        ref={rootRef}
        className="bb-openui bb-openui-placeholder mb-4 min-w-0"
        data-openui-answer={resource.id}
        style={{ height: cardHeights.get(resource.id) ?? estimate }}
        aria-label={resource.title}
      >
        <CompanionPlaceholder kind={photos ? "photos" : "view"} fill />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="bb-openui mb-4 min-w-0" data-openui-answer={resource.id}>
      <ThemeProvider mode={theme}>
        <Renderer
          // Saved views from before the fix freeze values derived from a control.
          response={program}
          library={openUiLibrary}
          isStreaming={streaming}
          onAction={onAction}
          onError={onError}
          toolProvider={resource.data.dataTools === "demo" ? demoTools : null}
        />
      </ThemeProvider>
      {errors.length > 0 && !streaming ? (
        <p className="mt-2 text-xs text-[var(--ink-muted)]" role="status">
          Part of this answer could not be shown: {errors[0]?.message}
        </p>
      ) : null}
      {notice ? (
        <p className="mt-2 text-xs text-[var(--ink-muted)]" role="status">{notice}</p>
      ) : null}
    </div>
  );
}

export default memo(OpenUiAnswer);
