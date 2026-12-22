"use client";

import { ChevronLeft, ChevronRight, RotateCw } from "lucide-react";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { desktopTabsBridge, navigateBrowserFromHome, sendDesktopTabsCommand } from "@/lib/desktop-browser-tabs";
import { resolveNavbarAddress, tabPath, TERMINAL, type PathItem } from "@/lib/navbar-path";
import { openLocalPathInput } from "@/lib/local-path-input";
import { cancelNavigationProgress, startNavigationProgress } from "./navigation-progress-bar";
import { useDesktopTabFlag, useDesktopTabsForAction } from "./use-desktop-tabs";
import NavbarPathMenu from "./navbar-path-menu";
import styles from "./navbar-path.module.css";

type SessionNavigation = EventTarget & { canGoBack: boolean; canGoForward: boolean };
function navigation() {
  return (window as Window & { navigation?: SessionNavigation }).navigation;
}

// An embedded Quartz reader keeps its own entries in the joint session
// history, which the top-level Navigation API does not count. The reader
// reports them with every page it shows; Back and Forward reach them too.
type FrameHistory = { canGoBack: boolean; canGoForward: boolean };
const frameHistory = new Map<MessageEventSource, FrameHistory>();
function attachedFrames() {
  for (const source of frameHistory.keys()) {
    if (![...document.querySelectorAll("iframe")].some(frame => frame.contentWindow === source)) frameHistory.delete(source);
  }
  return [...frameHistory.values()];
}

function subscribeHistory(notify: () => void) {
  const session = navigation();
  function frameReport(event: MessageEvent) {
    const data = event.data as { type?: unknown; canGoBack?: unknown; canGoForward?: unknown } | null;
    if (data?.type !== "second-brain:navigate" || typeof data.canGoBack !== "boolean" || !event.source) return;
    if (![...document.querySelectorAll("iframe")].some(frame => frame.contentWindow === event.source)) return;
    frameHistory.set(event.source, { canGoBack: data.canGoBack, canGoForward: data.canGoForward === true });
    notify();
  }
  session?.addEventListener("currententrychange", notify);
  window.addEventListener("pageshow", notify);
  window.addEventListener("popstate", notify);
  window.addEventListener("message", frameReport);
  return () => {
    session?.removeEventListener("currententrychange", notify);
    window.removeEventListener("pageshow", notify);
    window.removeEventListener("popstate", notify);
    window.removeEventListener("message", frameReport);
  };
}
const canGoBack = () => (navigation()?.canGoBack ?? window.history.length > 1) || attachedFrames().some(frame => frame.canGoBack);
const canGoForward = () => (navigation()?.canGoForward ?? false) || attachedFrames().some(frame => frame.canGoForward);
// The server cannot know this tab's history. Render the Back button until the
// client answers so a page with history never flashes its fallback link.
const unknownHistory = () => null;
const noHistory = () => false;

/**
 * The current app address. Several pages rewrite their query with
 * `history.replaceState(history.state, ...)`, which Next deliberately leaves
 * out of usePathname/useSearchParams, so the trail follows the session entry.
 */
export function useNavbarLocation() {
  const pathname = usePathname() || "/terminal";
  const query = useSearchParams()?.toString();
  const routed = pathname + (query ? "?" + query : "");
  const latestRouted = useRef(routed);
  useLayoutEffect(() => { latestRouted.current = routed; }, [routed]);
  const [seen, setSeen] = useState<{ routed: string; here: string } | null>(null);
  useEffect(() => {
    const sync = () => setSeen({ routed: latestRouted.current, here: window.location.pathname + window.location.search });
    // A page may already have rewritten its address before this subscribed.
    if (window.location.pathname + window.location.search !== latestRouted.current) sync();
    return subscribeHistory(sync);
  }, []);
  // A later router navigation supersedes an address seen on the page it left.
  const here = seen?.routed === routed ? seen.here : routed;
  const queryAt = here.indexOf("?");
  return queryAt < 0 ? { here, pathname: here, search: "" } : { here, pathname: here.slice(0, queryAt), search: here.slice(queryAt + 1) };
}

interface Props {
  children?: ReactNode;
  trailingActions?: ReactNode;
  /** Items below Terminal. An empty href keeps the current file's query string. */
  items?: PathItem[];
  backFallback?: ReactNode;
  heading?: boolean;
  renderCurrentItem?: (label: ReactNode) => ReactNode;
  beforeLeave?: () => Promise<boolean>;
  onBack?: (hasHistory: boolean) => void;
}

export default function NavbarPath({ children, trailingActions, items, backFallback, heading, renderCurrentItem, beforeLeave, onBack }: Props) {
  const { here, pathname, search } = useNavbarLocation();
  const path = [TERMINAL, ...(items ?? tabPath(pathname, search))].map(item => ({ ...item, href: item.href || here }));
  const hasBack = useSyncExternalStore(subscribeHistory, canGoBack, unknownHistory);
  const hasForward = useSyncExternalStore(subscribeHistory, canGoForward, noHistory);
  const readTabs = useDesktopTabsForAction();
  const terminalForward = useDesktopTabFlag((state, selfId) => state.tabs.find(tab => tab.id === selfId)?.terminalForward === true);
  const field = useRef<HTMLInputElement>(null);
  const trail = useRef<HTMLElement>(null);
  const busy = useRef(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const currentLabel = path.at(-1)?.label;

  useEffect(() => {
    const element = trail.current;
    if (!element) return;
    const showCurrent = () => { element.scrollLeft = element.scrollWidth; };
    showCurrent();
    const observer = new ResizeObserver(showCurrent);
    observer.observe(element);
    if (element.lastElementChild) observer.observe(element.lastElementChild);
    return () => observer.disconnect();
  }, [here, currentLabel, editing]);

  useEffect(() => {
    function focusAddress(event: KeyboardEvent) {
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "d" && field.current?.getClientRects().length) {
        event.preventDefault();
        field.current.focus();
        field.current.select();
      }
    }
    window.addEventListener("keydown", focusAddress);
    return () => window.removeEventListener("keydown", focusAddress);
  }, []);

  async function leave(action: () => void | Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    try {
      if (beforeLeave && !await beforeLeave()) return;
      await action();
    } finally { busy.current = false; }
  }

  function followLink(event: MouseEvent<HTMLAnchorElement>) {
    if (!beforeLeave || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const href = event.currentTarget.href;
    void leave(() => {
      startNavigationProgress();
      window.location.assign(href);
    });
  }

  function submit(value: string) {
    const target = resolveNavbarAddress(value, path, window.location.href);
    if (!target) { setError("Enter a Breadboard path or a website address."); return; }
    const tabs = readTabs();
    void leave(async () => {
      startNavigationProgress();
      if (target.kind === "local") {
        const failure = await openLocalPathInput(target.input, tabs);
        cancelNavigationProgress();
        if (field.current?.value.trim() !== target.input) return;
        if (failure) setError(failure);
        else field.current.blur();
      } else if (target.kind === "garden") {
        // A garden keeps its slug when renamed. Resolve the saved name rather
        // than deriving an address that might belong to another garden.
        try {
          const response = await fetch("/api/clusters", { cache: "no-store" });
          if (!response.ok) throw new Error();
          const { clusters } = await response.json() as { clusters: { name: string; slug: string }[] };
          const garden = clusters.find(item => item.slug.toLowerCase() === target.name || item.name.toLowerCase() === target.name);
          if (garden) { window.location.assign("/garden/" + encodeURIComponent(garden.slug)); return; }
          setError("Garden not found. Check the name or enter its path.");
        } catch { setError("Couldn’t load your gardens. Press Enter to retry."); }
        cancelNavigationProgress();
      } else if (target.kind === "web" && desktopTabsBridge()) {
        const opened = await navigateBrowserFromHome(target.href, tabs).catch(() => false);
        cancelNavigationProgress();
        if (!opened) { setError("Couldn’t open this website. Press Enter to retry."); return; }
        field.current?.blur();
      } else {
        window.location.assign(target.href);
      }
    });
  }

  function forward() {
    const tabs = readTabs();
    const tab = tabs?.tabs.find(item => item.id === tabs.selfId);
    void leave(async () => {
      if (tab?.terminalForward) await sendDesktopTabsCommand({ type: "forward", targetTabId: tab.id, generation: tab.generation, presentationRevision: tabs?.presentationRevision });
      else window.history.forward();
    });
  }

  const parent = path.at(-2);
  const parentLink = parent && <a href={parent.href} className="browser-toolbar-button" onClick={followLink} data-navigation-progress={beforeLeave ? "ignore" : undefined}
    aria-label={`Back to ${parent.label}`} title={`Back to ${parent.label}`}><ChevronLeft /></a>;
  const fallback = !onBack && hasBack === false && (backFallback || parentLink);
  const linkProps = { onClick: followLink, "data-navigation-progress": beforeLeave ? "ignore" as const : undefined };
  return <div className={children || trailingActions ? `${styles.bar} ${styles.withActions}` : styles.bar}>
    <div className={styles.controls}>
      {/* Back and forward share one pill, as in Safari. */}
      <div className="browser-toolbar-pill">
      {fallback || <button type="button" className="browser-toolbar-button" disabled={hasBack === false && !onBack} aria-label="Back" title="Back" onClick={() => {
        if (onBack) onBack(hasBack ?? canGoBack());
        else void leave(() => window.history.back());
      }}><ChevronLeft /></button>}
      <button type="button" className="browser-toolbar-button" disabled={!hasForward && !terminalForward} aria-label="Forward" title="Forward" onClick={forward}><ChevronRight /></button>
      </div>
      <button type="button" className="browser-toolbar-button" data-page-refresh="" aria-label="Refresh" title="Refresh" onClick={() => void leave(() => {
        if (window.dispatchEvent(new Event("breadboard:refresh-page", { cancelable: true }))) window.location.reload();
      })}><RotateCw /></button>
    </div>
    {children}
    <div className="browser-address-form">
      {!editing && <nav ref={trail} aria-label="Location" className={styles.trail}>
        <NavbarPathMenu child={TERMINAL} linkProps={linkProps} />
        {path.map((item, i) => {
          const current = i === path.length - 1;
          const link = <a {...linkProps} href={item.href} title={item.label}
            aria-current={current ? "location" : undefined}>{item.label}</a>;
          const label = current && heading ? <h1>{link}</h1> : link;
          return <div className={styles.part} key={item.href + ":" + i}>
            {current && renderCurrentItem ? renderCurrentItem(label) : label}
            {item.href !== path[i - 1]?.href && <NavbarPathMenu parent={item} child={path[i + 1]} linkProps={linkProps} />}
          </div>;
        })}
      </nav>}
      <input ref={field} data-local-path-input="" className={`browser-address-input ${styles.input}`} type="text" aria-label="Breadboard path or website" title="Type a file, folder, Breadboard path or website (Alt+D)"
        autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={!!error} aria-keyshortcuts="Alt+D"
        onFocus={event => {
          event.currentTarget.value = window.location.pathname + window.location.search + window.location.hash;
          event.currentTarget.select();
          setEditing(true);
        }}
        onBlur={event => { event.currentTarget.value = ""; setEditing(false); setError(""); }}
        onChange={() => setError("")}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") { event.preventDefault(); event.currentTarget.blur(); }
          if (event.key === "Enter") { event.preventDefault(); submit(event.currentTarget.value); }
        }} />
      {error && <span className={styles.error} role="alert">{error}</span>}
    </div>
    {trailingActions && <div className={styles.trailingActions}>{trailingActions}</div>}
  </div>;
}
