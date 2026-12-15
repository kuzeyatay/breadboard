"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { installAnchoredTabNavigation } from "@/lib/anchored-tab-navigation";
import { useDesktopTabsEnabled } from "./use-desktop-tabs";

export default function AnchoredTabNavigationGuard() {
  const router = useRouter();
  // Keep the store connected. The guard reads the current anchor on each
  // navigation, so changing the selected tab doesn't need a React update.
  useDesktopTabsEnabled();
  useEffect(() => installAnchoredTabNavigation(router), [router]);
  return null;
}
