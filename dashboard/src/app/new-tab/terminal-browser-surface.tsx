"use client";

import dynamic from "next/dynamic";
import { useDeferredValue, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { TERMINAL_REVEAL } from "@/lib/ambient-frame-governor";
import { useDesktopTabs } from "@/app/components/use-desktop-tabs";
import { browserChromeStyle } from "@/app/browser/browser-tab-panes";

const loadBrowserClient = () => import("@/app/browser/browser-client");
const BrowserContent = dynamic(() => loadBrowserClient().then(module => module.BrowserContent), {
  loading: () => <BrowserRailPlaceholder />,
});

/**
 * The rail's column, drawn before the browser's own controls are ready. The
 * desktop shell puts the website beside this column the moment a search is
 * sent, so something of Breadboard's has to be in it straight away.
 */
function BrowserRailPlaceholder() {
  const tabs = useDesktopTabs();
  const tab = tabs?.tabs.find(item => item.id === tabs.selfId);
  if (tabs?.browserPreferences?.railHidden === true && !tab?.browser?.terminalOpen) return null;
  return <nav className="browser-side-rail" aria-hidden="true" />;
}

/** Keep the actual Terminal document mounted across native website navigations. */
export default function TerminalBrowserSurface({ children, ownerKey, showFlowers }: {
  children: ReactNode; ownerKey: string; showFlowers: boolean;
}) {
  const tabs = useDesktopTabs();
  const tab = tabs?.tabs.find(item => item.id === tabs.selfId);
  const browsing = tab?.browser?.terminalOrigin === true;
  const wasBrowsing = useRef(browsing);
  useLayoutEffect(() => {
    const restored = wasBrowsing.current && !browsing;
    wasBrowsing.current = browsing;
    if (!restored) return;
    // Back restores the same document without a desktop tab switch. Its CSS
    // animations were discarded by display:none. Seek the newly mounted
    // effects after React commits the navbar, before the next browser paint.
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) document.documentElement.dispatchEvent(new Event(TERMINAL_REVEAL, { bubbles: true }));
    });
    return () => { cancelled = true; };
  }, [browsing]);
  // Hiding the Terminal must not wait for the browser's controls. Mounting
  // them took up to a second, and all that time the Terminal's home showed in
  // the rail's column beside the website. The home is hidden and the rail's
  // column drawn in the same update that reports the website; the controls
  // follow in a second, interruptible one.
  const controlsReady = useDeferredValue(browsing);
  const foregroundTerminal = tabs?.enabled === true && tabs.selfId === tabs.activeId && !tabs.preparingNewTab;
  useEffect(() => {
    if (!foregroundTerminal) return;
    // Fetch the browser's code while the Terminal is idle, so the first search
    // from it does not also wait for a download.
    const idle = window.requestIdleCallback(() => { void loadBrowserClient().catch(() => undefined); }, { timeout: 4000 });
    return () => window.cancelIdleCallback(idle);
  }, [foregroundTerminal]);
  return <>
    <div style={{ display: browsing ? "none" : "contents" }} inert={browsing}>{children}</div>
    {browsing && <div className="browser-shell min-h-screen" style={browserChromeStyle(tabs)}>
      {controlsReady
        ? <BrowserContent tab={tab} showFlowers={showFlowers} restoreOwnerKey={ownerKey} />
        : <BrowserRailPlaceholder />}
    </div>}
  </>;
}
