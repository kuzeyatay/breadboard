"use client";

import { useCallback, useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useDesktopNavigationProgress } from "./use-desktop-tabs";
import { usePageLoadingPending } from "./use-page-loading";
import { sendDesktopTabsCommand } from "@/lib/desktop-browser-tabs";
import NavigationProgressBar from "./navigation-progress-bar";
export { startNavigationProgress, cancelNavigationProgress } from "./navigation-progress-bar";

export default function NavigationProgress() {
  const { persistent, pending, id, generation, ticket } = useDesktopNavigationProgress();
  const pageLoadingPending = usePageLoadingPending();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const pendingTicket = useRef<number | undefined>(undefined);
  useEffect(() => {
    // The progress bar deliberately settles for another 100 ms. A selected
    // document can ask the host to recheck its state before that animation.
    if (pageLoadingPending) {
      pendingTicket.current = ticket;
      return;
    }
    if (ticket === undefined || pendingTicket.current !== ticket || id === undefined || generation === undefined) return;
    pendingTicket.current = undefined;
    void sendDesktopTabsCommand({ type: "restore-ready", id, documentGeneration: generation, ticket });
  }, [ticket, id, generation, pageLoadingPending]);
  const reportPending = useCallback((pending: boolean) => {
    if (persistent && id !== undefined && generation !== undefined) {
      void sendDesktopTabsCommand({ type: "page-loading", id, documentGeneration: generation, pending });
    }
  }, [persistent, id, generation]);
  return <NavigationProgressBar listenToNavigation
    renderBar={!persistent}
    routeKey={`${pathname}?${searchParams.toString()}`}
    trackedNavigationPending={pageLoadingPending || pending}
    onPendingChange={reportPending} />;
}
