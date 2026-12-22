"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  CHAT_MODEL_SENTINEL,
  DECISIONS_MODEL,
  DEFAULT_MODEL,
  GLOBAL_MODEL_SENTINEL,
  NO_MODEL_SENTINEL,
  formatAssistantModelName,
  groupAssistantModels,
  normalizeAssistantModelId,
} from "@/lib/ai-models";
import {
  loadAssistantPreferences,
  invalidateAssistantPreferences,
  patchAssistantPreferences,
} from "@/lib/assistant-bootstrap-client";
import {
  ASSISTANT_REASONING_EFFORTS,
  DEFAULT_ASSISTANT_REASONING_EFFORT,
  PROFILE_REASONING_EFFORTS,
  type AssistantReasoningEffort,
} from "@/lib/assistant-reasoning";
import { toIntelligenceModes } from "@/lib/intelligence-modes";
import {
  applySavedAssistantIntelligence,
  ASSISTANT_EFFORT_STORAGE_KEY,
  ASSISTANT_MODEL_STORAGE_KEY,
  ASSISTANT_FALLBACK_MODEL_STORAGE_KEY,
  ASSISTANT_INTELLIGENCE_EVENT,
} from "@/app/components/use-assistant-intelligence";
import { useAssistantModels } from "@/app/components/use-assistant-models";

export default function DefaultModelPanel() {
  return <ModelPreferencePanel kind="default" />;
}

export function FallbackModelPanel() {
  return <ModelPreferencePanel kind="fallback" />;
}

function ModelPreferencePanel({ kind }: { kind: "default" | "fallback" }) {
  const isFallback = kind === "fallback";
  const title = isFallback ? "Fallback/Background model" : "Default model";
  const modelLabel = title.toLowerCase();
  const field = isFallback ? "fallbackModel" : "model";
  const [model, setModel] = useState(DEFAULT_MODEL);
  const { models, modelsLoading } = useAssistantModels({ eager: true });
  const [ready, setReady] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveInFlight = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const storageKey = isFallback ? ASSISTANT_FALLBACK_MODEL_STORAGE_KEY : ASSISTANT_MODEL_STORAGE_KEY;
    const syncSaved = () => {
      try {
        const selected = normalizeAssistantModelId(window.localStorage.getItem(storageKey));
        if (selected) setModel(selected);
      } catch { /* The confirmed response still works without browser storage. */ }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== storageKey) return;
      invalidateAssistantPreferences();
      syncSaved();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(ASSISTANT_INTELLIGENCE_EVENT, syncSaved);
    void loadAssistantPreferences()
      .then((data) => {
        if (cancelled) return;
        const selected = normalizeAssistantModelId(data?.[field]);
        if (!data || !selected) {
          throw new Error(`The ${modelLabel} could not be loaded.`);
        }
        setModel(selected);
        applySavedAssistantIntelligence(data);
        setReady(true);
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : `The ${modelLabel} could not be loaded.`);
        }
      });
    return () => {
      cancelled = true;
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(ASSISTANT_INTELLIGENCE_EVENT, syncSaved);
    };
  }, [field, isFallback, modelLabel, loadAttempt]);

  const options = useMemo(() => {
    const ids = models.includes(model) ? models : [model, ...models];
    const available = isFallback ? ids.filter(id => id !== DECISIONS_MODEL) : [...new Set([DECISIONS_MODEL, ...ids])];
    return groupAssistantModels(available.filter(
      (id) => id !== CHAT_MODEL_SENTINEL && id !== GLOBAL_MODEL_SENTINEL && id !== NO_MODEL_SENTINEL,
    ));
  }, [models, model, isFallback]);

  async function choose(value: string) {
    const normalized = normalizeAssistantModelId(value);
    if (!normalized || normalized === model || !ready || saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const data = await patchAssistantPreferences({ [field]: normalized });
      const selected = normalizeAssistantModelId(data[field]);
      if (!selected) throw new Error(`The saved ${modelLabel} could not be read. Please retry.`);
      setModel(selected);
      applySavedAssistantIntelligence(data);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : `The ${modelLabel} could not be saved.`);
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <section className="neu-surface-raised rounded-2xl border border-gray-800 p-5">
      <header className="mb-4">
        <h2 className="text-sm font-semibold text-white">{title}</h2>
        <p id={`${kind}-model-description`} className="mt-0.5 text-xs text-gray-500">
          {isFallback
            ? "Used when a model fails, for background tasks, or when no model is selected. Choose “No fallback/background model” to turn this off."
            : "The model selected when Breadboard starts. Changes apply on the next start; your current model selection stays as it is."}
        </p>
      </header>
      <label className="block">
        <span className="sr-only">{title}</span>
        <select
          aria-label={title}
          aria-describedby={`${kind}-model-description`}
          aria-busy={saving || (!ready && !error)}
          value={model}
          disabled={saving || !ready}
          onChange={(event) => void choose(event.target.value)}
          className="neu-button w-full rounded-xl border border-gray-800 bg-transparent px-3 py-2 text-sm text-gray-200 disabled:opacity-40"
        >
          <option value={NO_MODEL_SENTINEL}>No {modelLabel}</option>
          {options.map((group) => (
            <optgroup key={group.vendorId} label={group.vendorLabel}>
              {group.models.map((id) => (
                <option key={id} value={id}>{formatAssistantModelName(id)}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <p role="status" className="mt-2 text-xs text-gray-400">
        {saving ? "Saving." : ready
          ? `${saved ? "Saved. " : ""}${model === NO_MODEL_SENTINEL
            ? isFallback ? "Fallback/background model is disabled." : "No model will be selected at startup."
            : `${formatAssistantModelName(model)} is your ${modelLabel}.`}`
          : error ? `${title} unavailable.` : "Loading."}
      </p>
      {error ? (
        <div className="mt-2 text-xs text-[#a45f56]">
          <p role="alert">{error}</p>
          {!ready ? (
            <button
              type="button"
              className="mt-1 underline underline-offset-2"
              onClick={() => { setError(null); setLoadAttempt((attempt) => attempt + 1); }}
            >
              Retry
            </button>
          ) : null}
        </div>
      ) : null}
      {modelsLoading ? (
        <p className="mt-2 text-[10px] text-gray-600">Refreshing the model list.</p>
      ) : null}
    </section>
  );
}

function isEffort(value: unknown): value is AssistantReasoningEffort {
  return typeof value === "string" && ASSISTANT_REASONING_EFFORTS.includes(value as AssistantReasoningEffort);
}

/**
 * The effort every chat starts on. Saved on the account rather than in the
 * browser, so it outlives restarts and the desktop's per-launch origin.
 */
export function DefaultEffortPanel() {
  const [effort, setEffort] = useState<AssistantReasoningEffort>(DEFAULT_ASSISTANT_REASONING_EFFORT);
  const [ready, setReady] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveInFlight = useRef(false);
  // A level saved before this control existed (legacy 'none') stays visible
  // rather than being shown as something it is not.
  const modes = useMemo(() => toIntelligenceModes(
    (PROFILE_REASONING_EFFORTS as readonly string[]).includes(effort)
      ? PROFILE_REASONING_EFFORTS : [effort, ...PROFILE_REASONING_EFFORTS],
  ), [effort]);
  const label = modes.find((mode) => mode.value === effort)?.label ?? effort;

  useEffect(() => {
    let cancelled = false;
    // Choosing a default model can restore the effort last used with it.
    const syncSaved = () => {
      try {
        const stored = window.localStorage.getItem(ASSISTANT_EFFORT_STORAGE_KEY);
        if (isEffort(stored)) setEffort(stored);
      } catch { /* The confirmed response still works without browser storage. */ }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== ASSISTANT_EFFORT_STORAGE_KEY) return;
      invalidateAssistantPreferences();
      syncSaved();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(ASSISTANT_INTELLIGENCE_EVENT, syncSaved);
    void loadAssistantPreferences()
      .then((data) => {
        if (cancelled) return;
        if (!data || !isEffort(data.reasoningEffort)) throw new Error("The default effort could not be loaded.");
        setEffort(data.reasoningEffort);
        applySavedAssistantIntelligence(data);
        setReady(true);
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "The default effort could not be loaded.");
      });
    return () => {
      cancelled = true;
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(ASSISTANT_INTELLIGENCE_EVENT, syncSaved);
    };
  }, [loadAttempt]);

  async function choose(value: string) {
    if (!isEffort(value) || value === effort || !ready || saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const data = await patchAssistantPreferences({ reasoningEffort: value });
      if (!isEffort(data.reasoningEffort)) throw new Error("The saved default effort could not be read. Please retry.");
      setEffort(data.reasoningEffort);
      applySavedAssistantIntelligence(data);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The default effort could not be saved.");
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <section className="neu-surface-raised rounded-2xl border border-gray-800 p-5">
      <header className="mb-4">
        <h2 className="text-sm font-semibold text-white">Default effort</h2>
        <p id="default-effort-description" className="mt-0.5 text-xs text-gray-500">
          How hard the model thinks when Breadboard starts. Changes apply on the next start; your current selection stays as it is. Models without this level use the closest one they have.
        </p>
      </header>
      <label className="block">
        <span className="sr-only">Default effort</span>
        <select
          aria-label="Default effort"
          aria-describedby="default-effort-description"
          aria-busy={saving || (!ready && !error)}
          value={effort}
          disabled={saving || !ready}
          onChange={(event) => void choose(event.target.value)}
          className="neu-button w-full rounded-xl border border-gray-800 bg-transparent px-3 py-2 text-sm text-gray-200 disabled:opacity-40"
        >
          {modes.map((mode) => (
            <option key={mode.value} value={mode.value}>
              {mode.value === DEFAULT_ASSISTANT_REASONING_EFFORT ? `${mode.label} (default)` : mode.label}
            </option>
          ))}
        </select>
      </label>
      <p role="status" className="mt-2 text-xs text-gray-400">
        {saving ? "Saving." : ready
          ? `${saved ? "Saved. " : ""}${label} is your default effort.`
          : error ? "Default effort unavailable." : "Loading."}
      </p>
      {error ? (
        <div className="mt-2 text-xs text-[#a45f56]">
          <p role="alert">{error}</p>
          {!ready ? (
            <button
              type="button"
              className="mt-1 underline underline-offset-2"
              onClick={() => { setError(null); setLoadAttempt((attempt) => attempt + 1); }}
            >
              Retry
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
