"use client";

import { useEffect, useState } from "react";
import { loadAssistantPreferences } from "@/lib/assistant-bootstrap-client";

/**
 * The account's "Steer with messages sent while Bread works" switch
 * (Settings). Off by default and while the preference is still loading: a
 * message sent mid-turn waits in the queue above the composer, where Steer can
 * be pressed on it. On, it steers the working answer the moment it is sent.
 */
export function useSteerOnSend(): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let live = true;
    void loadAssistantPreferences()
      .then((preferences) => {
        const switches = preferences?.switches;
        if (!live || !switches || typeof switches !== "object") return;
        setEnabled((switches as Record<string, unknown>).steerOnSend === true);
      })
      .catch(() => { /* keep the default */ });
    return () => { live = false; };
  }, []);
  return enabled;
}
