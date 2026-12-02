"use client";

import dynamic from "next/dynamic";
import { useDeferredValue, useEffect, type ReactNode } from "react";
import { useDesktopTabs } from "@/app/components/use-desktop-tabs";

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
  // The same top edge BrowserContent gives the rail once it has mounted.
  const zoom = tabs?.persistentShell ? tabs.chromeZoom ?? 1 : null;
  return <nav className="browser-side-rail" aria-hidden="true" style={zoom ? { top: `${103 / zoom}px` } : undefined} />;
}

/** Keep the actual Terminal document mounted across native website navigations. */
export default function TerminalBrowserSurface({ children, ownerKey, showFlowers }: {
  children: ReactNode; ownerKey: string; showFlowers: boolean;
}) {
  const tabs = useDesktopTabs();
  const tab = tabs?.tabs.find(item => item.id === tabs.selfId);
  const browsing = tab?.browser?.terminalOrigin === true;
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
    {browsing && <div className="browser-shell min-h-screen">
      {controlsReady
        ? <BrowserContent tab={tab} showFlowers={showFlowers} restoreOwnerKey={ownerKey} />
        : <BrowserRailPlaceholder />}
    </div>}
  </>;
}
