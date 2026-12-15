"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MemorySaverState } from "../../../../desktop/src/shared/ipc-contract";

interface MemorySaverBridge {
  getMemorySaver(): Promise<MemorySaverState>;
  setMemorySaver(enabled: boolean): Promise<MemorySaverState>;
}

function desktopControl() {
  const desktop = (window as Window & { breadboardDesktop?: MemorySaverBridge }).breadboardDesktop;
  return typeof desktop?.getMemorySaver === "function" && typeof desktop.setMemorySaver === "function"
    ? desktop : null;
}

export default function MemorySaverPanel() {
  const [settings, setSettings] = useState<MemorySaverState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const writing = useRef(false);
  const invalidateReads = useCallback(() => { revision.current++; }, []);

  const refresh = useCallback(async () => {
    const desktop = desktopControl();
    if (!desktop || writing.current || document.hidden) return;
    const current = ++revision.current;
    try {
      const next = await desktop.getMemorySaver();
      if (current !== revision.current) return;
      setSettings(next);
      setError(null);
    } catch {
      if (current === revision.current) setError("Could not load Memory Saver.");
    }
  }, []);

  useEffect(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      invalidateReads();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh, invalidateReads]);

  async function toggle() {
    const desktop = desktopControl();
    if (!desktop || !settings || writing.current) return;
    invalidateReads();
    writing.current = true;
    setBusy(true);
    setError(null);
    try {
      setSettings(await desktop.setMemorySaver(!settings.enabled));
    } catch {
      setError("Could not save your choice. Try again.");
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  if (!settings && !error) return null;
  return (
    <section className="neu-surface-raised mt-4 rounded-2xl border border-gray-800 p-5" aria-busy={busy}>
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h2 id="memory-saver-title" className="text-sm font-semibold text-white">Memory Saver</h2>
          <p id="memory-saver-hint" className="mt-0.5 text-xs leading-5 text-gray-500">
            Use less memory when many tabs are open. Switching tabs may take longer.
          </p>
        </div>
        {settings && (
          <button type="button" role="switch" aria-labelledby="memory-saver-title" aria-describedby="memory-saver-hint"
            aria-checked={settings.enabled} disabled={busy} onClick={() => void toggle()}
            className={`neu-inset relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${settings.enabled ? "bg-[var(--botanical)]" : "bg-[var(--line-strong)]"}`}>
            <span className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-[var(--paper-raised)] shadow transition-transform ${settings.enabled ? "translate-x-5" : ""}`} />
          </button>
        )}
      </div>
      <div role="status" className="text-xs font-medium text-[var(--botanical)]">
        {settings && settings.active !== settings.enabled && (
          <p className="mt-2">Restart Breadboard to turn Memory Saver {settings.enabled ? "on" : "off"}.</p>
        )}
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-red-400">
        {error}{" "}
        {!settings && <button type="button" onClick={() => void refresh()} className="underline">Retry</button>}
      </p>}
    </section>
  );
}
