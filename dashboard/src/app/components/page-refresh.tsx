"use client";

import { useEffect, useTransition } from "react";
import { useRouter } from "next/navigation";
import { usePageLoading } from "./use-page-loading";

/** The app toolbar and Electron's Reload command share this cancelable event.
 * Pages without an interactive toolbar keep the normal document reload. */
export default function PageRefresh() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  usePageLoading(pending);
  useEffect(() => {
    function refresh(event: Event) {
      if (!document.querySelector("[data-page-refresh]")) return;
      event.preventDefault();
      // Merge fresh server data into the mounted page. The tab strip, path
      // field, bookmarks and Terminal wallpaper remain live while it loads.
      if (!pending) startTransition(() => router.refresh());
    }
    window.addEventListener("breadboard:refresh-page", refresh);
    return () => window.removeEventListener("breadboard:refresh-page", refresh);
  }, [router, pending]);
  return null;
}
