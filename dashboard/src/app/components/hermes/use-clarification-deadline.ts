import { useEffect } from "react";
import type { ClarificationPrompt } from "@/lib/hermes/clarification";

/** Replayed questions keep the gateway's deadline, even if its expiry frame is delayed. */
export function useClarificationDeadline(prompt: ClarificationPrompt | null, onExpire: (id: string) => void) {
  const requestId = prompt?.requestId;
  const expiresAtMs = prompt?.expiresAtMs;
  useEffect(() => {
    if (!requestId || expiresAtMs === undefined) return;
    let timer: number;
    const checkDeadline = () => {
      const remaining = expiresAtMs - Date.now();
      if (remaining <= 0) onExpire(requestId);
      else timer = window.setTimeout(checkDeadline, Math.min(remaining, 2_147_483_647));
    };
    checkDeadline();
    return () => window.clearTimeout(timer);
  }, [requestId, expiresAtMs, onExpire]);
}
