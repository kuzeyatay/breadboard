"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatgptResetAccount, ChatgptResetResult, ChatgptResetsPayload } from "@/lib/chatgpt-resets";

/**
 * Banked ChatGPT resets for every signed-in account. Read when the ChatGPT
 * ring appears, every few minutes after, and whenever its card opens; a reset
 * is only ever spent by `use`, which the card calls after an explicit confirm.
 */
export function useChatgptResets(enabled: boolean, cardOpen: boolean) {
  const [payload, setPayload] = useState<ChatgptResetsPayload | null>(null);
  const [using, setUsing] = useState<string | null>(null);
  const reading = useRef<AbortController | null>(null);
  const lastRead = useRef(0);
  // One idempotency key per account's attempt: a retry after a lost reply
  // reuses it, so it cannot spend a second reset.
  const attempts = useRef(new Map<string, string>());

  const load = useCallback(async (force = false) => {
    if (reading.current || (!force && Date.now() - lastRead.current < 30_000)) return;
    const controller = new AbortController();
    reading.current = controller;
    try {
      const response = await fetch("/api/usage-limits/resets", {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
      });
      const data = (await response.json()) as ChatgptResetsPayload;
      if (controller.signal.aborted) return;
      lastRead.current = Date.now();
      // A failed read keeps the last good list rather than hiding the resets.
      setPayload((current) => (data.available || !current ? data : current));
    } catch {
      // Resets are an extra; the usage rows above stay as they are.
    } finally {
      if (reading.current === controller) reading.current = null;
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 300_000);
    return () => { window.clearInterval(timer); reading.current?.abort(); reading.current = null; };
  }, [enabled, load]);

  useEffect(() => { if (enabled && cardOpen) void load(); }, [enabled, cardOpen, load]);

  const use = useCallback(async (account: ChatgptResetAccount): Promise<ChatgptResetResult> => {
    const requestId = attempts.current.get(account.key) ?? crypto.randomUUID();
    attempts.current.set(account.key, requestId);
    setUsing(account.key);
    try {
      const response = await fetch("/api/usage-limits/resets", {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: account.key, creditId: account.credits[0]?.id, requestId }),
        signal: AbortSignal.timeout(60_000),
      });
      const result = (await response.json()) as ChatgptResetResult;
      // OpenAI answered, so this attempt is settled either way.
      if (response.status !== 502) attempts.current.delete(account.key);
      return result;
    } catch {
      return { consumed: false, outcome: "error", error: "Couldn’t reach Breadboard. Try again — a retry cannot spend a second reset." };
    } finally {
      setUsing(null);
      void load(true);
    }
  }, [load]);

  return { payload, using, use, reload: load };
}
