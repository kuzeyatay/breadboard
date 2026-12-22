"use client";

import { useEffect, useId, useState } from "react";
import { loadAssistantPreferences, patchAssistantPreferences } from "@/lib/assistant-bootstrap-client";
import { pickComposerSwitches } from "@/lib/hermes/composer-switches";
import { saveCodeChangeWidgets, useCodeChangeWidgets } from "./use-code-change-widgets";

export default function SettingsInteractiveUi() {
  const [interactiveAnswers, setInteractiveAnswers] = useState(true);
  const codeChangeWidgets = useCodeChangeWidgets();

  useEffect(() => {
    let cancelled = false;
    void loadAssistantPreferences()
      .then((payload) => {
        if (!cancelled && payload) setInteractiveAnswers(pickComposerSwitches(payload.switches)?.interactiveAnswers !== false);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <section aria-labelledby="settings-interactive-ui-heading" className="mb-5 space-y-2">
      <h3 id="settings-interactive-ui-heading" className="text-sm font-medium text-[var(--ink-heading)]">Interactive UI</h3>
      <InteractiveUiSwitch
        label="Interactive answers"
        description="Most replies stay text. When you ask to see or try something, or a reply has numbers worth changing or charting, your fallback model adds a view you can use. Replies about places, dishes or other things with a look get photos, and a tool you ask for becomes a gadget you can keep."
        on={interactiveAnswers}
        save={async (next) => {
          await patchAssistantPreferences({ switches: { interactiveAnswers: next } });
          setInteractiveAnswers(next);
        }}
      />
      <InteractiveUiSwitch
        label="Code change widgets"
        description="Show live file changes above the composer and code reviews beneath replies."
        on={codeChangeWidgets}
        save={saveCodeChangeWidgets}
      />
    </section>
  );
}

function InteractiveUiSwitch({ label, description, on, save }: {
  label: string;
  description: string;
  on: boolean;
  save: (next: boolean) => Promise<void>;
}) {
  const descriptionId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    setError(null);
    try {
      await save(!on);
    } catch {
      setError("Could not save this setting. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="flex items-start justify-between gap-4 rounded-xl bg-[var(--paper-strong)] px-3 py-2.5">
        <div className="min-w-0">
          <p className="text-xs font-medium text-[var(--ink)]">{label}</p>
          <p id={descriptionId} className="mt-0.5 text-[10px] leading-4 text-[var(--ink-muted)]">{description}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label={label}
          aria-describedby={descriptionId}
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
