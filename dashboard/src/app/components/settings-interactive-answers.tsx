"use client";

import { useEffect, useState } from "react";

/** Account switch for the fallback model's interactive companions. Absent reads as on. */
export default function SettingsInteractiveAnswers() {
  const [on, setOn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/assistant-preferences", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: { switches?: Record<string, boolean> } | null) => {
        if (!cancelled && payload) setOn(payload.switches?.interactiveAnswers !== false);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  async function toggle() {
    const next = !on;
    setBusy(true);
    try {
      const response = await fetch("/api/assistant-preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ switches: { interactiveAnswers: next } }),
      });
      if (!response.ok) throw new Error();
      setOn(next);
      setError(null);
    } catch {
      setError("Could not save this setting. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-5">
      <div className="flex items-start justify-between gap-4 rounded-xl bg-[var(--paper-strong)] px-3 py-2.5">
        <div className="min-w-0">
          <p className="text-xs font-medium text-[var(--ink)]">Interactive answers</p>
          <p className="mt-0.5 text-[10px] leading-4 text-[var(--ink-muted)]">
            Most replies stay text. When you ask to see or try something, or a reply has numbers worth changing or
            charting, your fallback model adds a view you can use. Replies about places, dishes or other things with
            a look get photos, and a tool you ask for becomes a gadget you can keep.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Interactive answers"
          disabled={busy}
          onClick={() => void toggle()}
          className={`neu-inset relative h-6 w-11 shrink-0 rounded-full transition disabled:opacity-50 ${on ? "bg-[var(--botanical)]" : "bg-[var(--line-strong)]"}`}
        >
          <span
            aria-hidden="true"
            className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-[var(--paper-raised)] shadow transition-transform ${on ? "translate-x-5" : ""}`}
          />
        </button>
      </div>
      {error ? <p className="mt-1.5 text-xs text-[var(--ink-muted)]" role="status">{error}</p> : null}
    </div>
  );
}
