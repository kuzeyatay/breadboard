"use client";

import { useCallback, useEffect, useState } from "react";

interface ActivityMemory {
  allowed: boolean;
  shortTermHours: number;
  shortTerm: {
    timeline: Array<{ from: string; to: string; app: string; window: string }>;
    digest: string[];
  };
  longTerm: Array<{ id: number; day: string; content: string }>;
}

/**
 * Settings → Memory: what Breadboard remembers from the screen. Short-term
 * memory is the last hours of Recall activity; once a day is more than a day
 * old it is consolidated into long-term notes and the raw text is deleted.
 */
export function ActivityMemorySettings() {
  const [memory, setMemory] = useState<ActivityMemory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/agent-memory/activity", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setMemory(await response.json() as ActivityMemory);
      setError(null);
    } catch {
      setError("Screen memory could not be loaded.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const clear = async () => {
    setClearing(true);
    try {
      const response = await fetch("/api/agent-memory/activity", { method: "DELETE" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      await load();
    } catch {
      setError("Screen memory could not be cleared.");
    } finally {
      setClearing(false);
    }
  };

  const days = new Map<string, string[]>();
  for (const note of memory?.longTerm ?? []) {
    if (!days.has(note.day)) days.set(note.day, []);
    days.get(note.day)!.push(note.content);
  }
  const dayList = [...days.entries()];
  const shownDays = showAll ? dayList : dayList.slice(0, 3);
  const empty = memory && !memory.shortTerm.timeline.length && !memory.longTerm.length;

  return (
    <section className="space-y-3 border-t border-[var(--line)] pt-4" aria-labelledby="activity-memory-heading">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 id="activity-memory-heading" className="text-sm font-medium text-[var(--ink-heading)]">
            Screen memory
          </h3>
          <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
            Short-term memory is what Recall saw on your screen in the last few hours. After a day it moves to long-term notes and the captured text is deleted.
          </p>
        </div>
        {memory && !empty ? (
          <button
            type="button"
            onClick={() => void clear()}
            disabled={clearing}
            className="shrink-0 rounded-lg px-2 py-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--danger)] disabled:opacity-50"
          >
            {clearing ? "Clearing." : "Clear screen memory"}
          </button>
        ) : null}
      </div>

      {error ? <p className="text-xs text-[var(--danger)]">{error}</p> : null}
      {memory && !memory.allowed ? (
        <p className="text-xs text-[var(--ink-muted)]">
          Off. Turn on Recall capture and agent access in Settings → Recall to use it.
        </p>
      ) : null}

      {memory && memory.allowed ? (
        <div className="space-y-3">
          <div className="neu-surface-subtle rounded-2xl border border-[var(--line)] bg-[var(--paper-surface)] px-3.5 py-3">
            <p className="text-xs font-medium text-[var(--ink-heading)]">
              Short-term · last {memory.shortTermHours} hours
            </p>
            {memory.shortTerm.digest.length ? (
              <ul className="mt-2 space-y-1 text-xs text-[var(--ink)]">
                {memory.shortTerm.digest.map((line, index) => <li key={index}>{line}</li>)}
              </ul>
            ) : null}
            {memory.shortTerm.timeline.length ? (
              <ul className="mt-2 space-y-0.5 text-[11px] text-[var(--ink-muted)]">
                {memory.shortTerm.timeline.slice(-12).map((entry, index) => (
                  <li key={index} className="truncate">
                    {entry.from}–{entry.to} · {entry.app} · {entry.window}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-[11px] text-[var(--ink-muted)]">Nothing captured in this time.</p>
            )}
          </div>

          <div className="neu-surface-subtle rounded-2xl border border-[var(--line)] bg-[var(--paper-surface)] px-3.5 py-3">
            <p className="text-xs font-medium text-[var(--ink-heading)]">Long-term · from earlier days</p>
            {shownDays.length ? (
              <div className="mt-2 space-y-2">
                {shownDays.map(([day, notes]) => (
                  <div key={day}>
                    <p className="text-[11px] text-[var(--ink-muted)]">{day}</p>
                    <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-xs text-[var(--ink)]">
                      {notes.map((note, index) => <li key={index}>{note}</li>)}
                    </ul>
                  </div>
                ))}
                {dayList.length > 3 ? (
                  <button
                    type="button"
                    onClick={() => setShowAll(!showAll)}
                    className="text-[11px] text-[var(--botanical)] hover:underline"
                  >
                    {showAll ? "Show fewer days" : `Show all ${dayList.length} days`}
                  </button>
                ) : null}
              </div>
            ) : (
              <p className="mt-1 text-[11px] text-[var(--ink-muted)]">Nothing yet. A day moves here once it is a day old.</p>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
