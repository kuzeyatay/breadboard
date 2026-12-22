"use client";

// Settings for Breadboard writing first on Telegram: whether it does, how
// often, when it stays quiet, and what it has said or would have said.

import { useCallback, useEffect, useState } from "react";
import { SuggestionSources, suggestionSourcesChanged } from "./settings-connected-suggestions";

type Mode = "off" | "practice" | "on";

interface InitiativeView {
  settings: {
    mode: Mode;
    quietStart: string;
    quietEnd: string;
    sources: Record<string, boolean>;
    pausedUntil: number | null;
    morningBrief: boolean;
    briefOnActivity: boolean;
    callFirst: boolean;
  };
  recent: Array<{
    id: number;
    status: string;
    message: string;
    createdAt: number;
    sentAt: number | null;
    feedback: string | null;
  }>;
  watching: Array<{ key: string; title: string }>;
  lastRun: { startedAt: number; outcome: string; reason: string | null } | null;
  /** A "Look now" pass is running. */
  looking: boolean;
}

const MODES: Array<{ value: Mode; label: string; hint: string }> = [
  { value: "off", label: "Off", hint: "Breadboard only answers and reminds." },
  {
    value: "practice",
    label: "Practice",
    hint: "It looks for things worth telling you and lists what it would have sent below, without texting you.",
  },
  { value: "on", label: "On", hint: "Suggestions appear in Bread and reach your phone when it’s linked." },
];


const QUIET_REASONS: Record<string, string> = {
  quiet_hours: "it is inside your quiet hours",
  daily_cap: "the previous daily suggestion limit was reached",
  min_gap: "it wrote to you recently",
  owner_active: "you were in the middle of a chat",
  allowance_low: "your model allowance is nearly used up",
  nothing_new: "nothing new had come up",
  resting: "it looked not long ago",
  daily_budget: "it has done its research for today",
  no_telegram: "your private phone chat is not connected",
  turn_not_started: "the research turn could not start and is queued to retry",
  delivery_failed: "the phone message could not be delivered and will be tried again",
  brief_incomplete: "the morning brief did not produce a usable answer",
  brief_not_started: "the morning brief could not start",
  brief_delivery_failed: "the morning brief could not be delivered",
  sources_changed: "you changed which sources Bread may use",
  judgment_incomplete: "Bread couldn’t finish checking the suggestion",
  research_incomplete: "the research turn ended without a usable result and is queued to retry",
  runtime_off: "the assistant was not running",
  paused: "you asked it to stay quiet for now",
  nothing_worth_saying: "nothing it found was worth a message",
  no_subject: "there was nothing worth looking into",
};

function when(at: number): string {
  return new Date(at).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function SettingsTelegramInitiative() {
  const [view, setView] = useState<InitiativeView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/telegram/initiative", { cache: "no-store" });
      if (response.ok) setView((await response.json()) as InitiativeView);
    } catch {
      // The panel keeps what it has; the next change retries.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // A "Look now" pass researches for minutes; follow it until it is done.
  const looking = view?.looking === true;
  useEffect(() => {
    if (!looking) return;
    const timer = window.setInterval(() => void load(), 5_000);
    return () => window.clearInterval(timer);
  }, [looking, load]);

  const lookNow = useCallback(async () => {
    setError(null);
    try {
      const response = await fetch("/api/telegram/initiative", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "look" }),
      });
      if (!response.ok) {
        setError("It could not start looking.");
        return;
      }
      setView((await response.json()) as InitiativeView);
    } catch {
      setError("It could not start looking.");
    }
  }, []);

  const save = useCallback(async (patch: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/telegram/initiative", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!response.ok) {
        setError("That setting could not be saved.");
        return;
      }
      setView((await response.json()) as InitiativeView);
      if ("sources" in patch) suggestionSourcesChanged();
      if ("callFirst" in patch || "mode" in patch) {
        window.dispatchEvent(new Event("breadboard:initiative-settings"));
        if (typeof BroadcastChannel !== "undefined") {
          const updates = new BroadcastChannel("breadboard:initiative-settings");
          updates.postMessage("refresh");
          updates.close();
        }
      }
    } catch {
      setError("That setting could not be saved.");
    } finally {
      setBusy(false);
    }
  }, []);

  if (view === null) return null;
  const { settings } = view;
  const mode = MODES.find((entry) => entry.value === settings.mode) ?? MODES[0];

  return (
    <div className="space-y-3 rounded-xl border border-[var(--line)] bg-[var(--paper-raised)] px-4 py-3">
      <div>
        <p className="text-sm font-medium text-[var(--ink-heading)]">Suggestions from Bread</p>
        <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
          Bread looks for useful developments in the sources you choose. Ask what it saw,
          tell it something is already handled, or ask it to check again later.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {MODES.map((entry) => (
          <button
            key={entry.value}
            type="button"
            aria-pressed={settings.mode === entry.value}
            onClick={() => void save({ mode: entry.value })}
            disabled={busy}
            className={`neu-button rounded-lg border px-3 py-1.5 text-sm disabled:opacity-60 ${
              settings.mode === entry.value
                ? "border-[var(--ink-heading)] text-[var(--ink-heading)]"
                : "border-[var(--line)] text-[var(--ink-muted)]"
            }`}
          >
            {entry.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-[var(--ink-muted)]">{mode.hint}</p>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void lookNow()}
          disabled={busy || looking}
          className="neu-button rounded-lg border border-[var(--line)] px-3 py-1.5 text-sm text-[var(--ink)] disabled:opacity-60"
        >
          {looking ? "Looking…" : "Look now"}
        </button>
        <span className="text-xs text-[var(--ink-muted)]">
          {looking
            ? "Checking what is worth telling you. This takes a few minutes."
            : "One pass right now. It shows below what it would send and does not text you."}
        </span>
      </div>

      {settings.mode !== "off" ? (
        <>
          <label className="flex items-start gap-2 text-xs text-[var(--ink-muted)]">
            <input type="checkbox" className="mt-0.5" checked={settings.callFirst}
              onChange={event => void save({ callFirst: event.target.checked })} disabled={busy} />
            <span>Call me in Breadboard first
              <span className="block">Read suggestions aloud when I answer. If I miss the call, send the usual message.</span>
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-[var(--ink-muted)]">
            <label className="flex items-center gap-2">
              Quiet from
              <input
                type="time"
                defaultValue={settings.quietStart}
                key={`start-${settings.quietStart}`}
                onBlur={(event) => {
                  if (event.target.value && event.target.value !== settings.quietStart) {
                    void save({ quietStart: event.target.value });
                  }
                }}
                disabled={busy}
                className="rounded-lg border border-[var(--line)] bg-transparent px-2 py-1 text-sm text-[var(--ink)]"
              />
              to
              <input
                type="time"
                defaultValue={settings.quietEnd}
                key={`end-${settings.quietEnd}`}
                onBlur={(event) => {
                  if (event.target.value && event.target.value !== settings.quietEnd) {
                    void save({ quietEnd: event.target.value });
                  }
                }}
                disabled={busy}
                className="rounded-lg border border-[var(--line)] bg-transparent px-2 py-1 text-sm text-[var(--ink)]"
              />
            </label>
          </div>

          <label className="flex items-center gap-2 text-xs text-[var(--ink-muted)]">
            <input
              type="checkbox"
              checked={settings.morningBrief}
              onChange={(event) => void save({ morningBrief: event.target.checked })}
              disabled={busy}
            />
            Send a morning brief when I start my day
          </label>
          {settings.morningBrief && (
            <label className="flex items-start gap-2 pl-5 text-xs text-[var(--ink-muted)]">
              <input
                type="checkbox"
                checked={settings.briefOnActivity}
                onChange={(event) => void save({ briefOnActivity: event.target.checked })}
                disabled={busy}
              />
              <span>
                Wait for my first chat or a couple of minutes of computer use, even during quiet hours.
                <span className="block">
                  {settings.sources.chats === false && settings.sources.recall === false
                    ? "Allow chats or Recall below so Bread can tell when you start."
                    : "Only the morning brief can arrive early. Other suggestions stay quiet."}
                </span>
              </span>
            </label>
          )}

          <SuggestionSources sources={settings.sources} busy={busy}
            change={(key, enabled) => void save({ sources: { [key]: enabled } })} />

          {view.lastRun ? (
            <p className="text-xs text-[var(--ink-muted)]">
              Last looked {when(view.lastRun.startedAt)}
              {view.lastRun.outcome === "raised"
                ? " and texted you."
                : view.lastRun.outcome === "practice"
                  ? " and found something it would have sent."
                  : view.lastRun.reason
                    ? `; stayed quiet because ${QUIET_REASONS[view.lastRun.reason] ?? "nothing was worth a message"}.`
                    : "; stayed quiet."}
            </p>
          ) : null}
        </>
      ) : null}

      {view.watching.length > 0 ? (
        <div>
          <p className="text-xs font-medium text-[var(--ink-muted)]">Keeping an eye on</p>
          <ul className="mt-1.5 space-y-1">
            {view.watching.map((item) => (
              <li key={item.key} className="flex items-center justify-between gap-3 text-xs text-[var(--ink)]">
                <span className="min-w-0 truncate">{item.title}</span>
                <button
                  type="button"
                  onClick={() => void save({ stopWatching: item.key })}
                  disabled={busy}
                  className="shrink-0 text-[var(--ink-muted)] underline disabled:opacity-60"
                >
                  Stop
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {view.recent.length > 0 ? (
        <div>
          <p className="text-xs font-medium text-[var(--ink-muted)]">
            {settings.mode === "on" ? "What it told you" : "What it would have sent"}
          </p>
          <ul className="mt-1.5 space-y-2">
            {view.recent.slice(0, 6).map((entry) => (
              <li key={entry.id} className="rounded-lg border border-[var(--line)] px-3 py-2">
                <p className="whitespace-pre-wrap text-xs text-[var(--ink)]">{entry.message}</p>
                <p className="mt-1 text-[11px] text-[var(--ink-muted)]">
                  {when(entry.sentAt ?? entry.createdAt)}
                  {entry.sentAt ? "" : " · not sent"}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {error ? <p className="text-xs text-red-600">{error}</p> : null}
    </div>
  );
}
