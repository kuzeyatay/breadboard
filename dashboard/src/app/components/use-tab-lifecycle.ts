"use client";

import { useLayoutEffect, useRef } from "react";
import { desktopTabsBridge } from "@/lib/desktop-browser-tabs";
import { installTabLifecycle, type TabOwner } from "@/lib/tab-lifecycle";

export function useTabLifecycle(owner: TabOwner | null) {
  const latest = useRef(owner);
  const enabled = owner !== null;
  useLayoutEffect(() => { latest.current = owner; });
  useLayoutEffect(() => {
    if (!enabled || window !== window.top || !desktopTabsBridge()) return;
    return installTabLifecycle(() => latest.current);
  }, [enabled]);
}
