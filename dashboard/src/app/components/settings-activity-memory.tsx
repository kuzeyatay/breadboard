"use client";

import { useCallback, useEffect, useState } from "react";
import type { ActivityNotePage, SavedActivityNote } from "@/lib/recall/activity-note-manager";

interface ActivityMemory extends ActivityNotePage {
  allowed: boolean;
  shortTermHours: number;
  shortTerm: {
    timeline: Array<{ from: string; to: string; app: string; window: string }>;
    digest: string[];
  };
}

type Action =
  | { kind: "edit"; note: SavedActivityNote; content: string }
  | { kind: "forget"; note: SavedActivityNote }
  | { kind: "clear" };

const endpoint = "/api/agent-memory/activity";
const emptyFilter = { query: "", day: "" };
const button = "rounded-lg px-2 py-1 text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink)] disabled:opacity-50";
const primary = "neu-button rounded-lg border border-[var(--line-strong)] bg-[var(--paper-raised)] px-2.5 py-1 text-[11px] text-[var(--ink)] disabled:opacity-50";
const field = "neu-inset min-w-0 rounded-lg border border-[var(--line)] bg-[var(--paper-strong)] px-2.5 py-1.5 text-xs text-[var(--ink)] outline-none focus:border-[var(--botanical)]";
const card = "neu-surface-subtle rounded-2xl border border-[var(--line)] bg-[var(--paper-surface)] px-3.5 py-3";

async function request<T>(method: "GET" | "POST" | "PATCH" | "DELETE", body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(endpoint, {
    method, cache: "no-store", signal,
    ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    throw new Error(response.status < 500 && result?.error || "Could not reach screen memory. Please try again.");
  }
  return result as T;
}

export function ActivityMemorySettings() {
  const [memory, setMemory] = useState<ActivityMemory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const [filter, setFilter] = useState(emptyFilter);
  const [applied, setApplied] = useState(emptyFilter);
  const [notice, setNotice] = useState("");

  const load = useCallback(async (signal?: AbortSignal) => {
    setBusy(true);
    setError(null);
    try {
      const initial = await request<ActivityMemory>("GET", undefined, signal);
      if (!signal?.aborted) setMemory(initial);
    } catch {
      if (!signal?.aborted) setError("Screen memory could not be loaded.");
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function search(criteria: typeof filter, page = 1) {
    setError(null);
    setNotice("");
    setBusy(true);
    try {
      const result = await request<ActivityNotePage>("POST", { ...criteria, page });
      setMemory((previous) => previous && { ...previous, ...result });
      setApplied(criteria);
      setFilter(criteria);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load notes.");
    } finally {
      setBusy(false);
    }
  }

  async function confirm(change: Action) {
    if (!memory) return;
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      if (change.kind === "clear") {
        await request("DELETE", { confirm: "clear-screen-memory" });
        setMemory({ ...memory, shortTerm: { timeline: [], digest: [] }, longTerm: [], page: 1, total: 0, pages: 1 });
        setFilter(emptyFilter);
        setApplied(emptyFilter);
        setAction(null);
        setNotice("Screen memory cleared.");
        return;
      }
      const { id, revision } = change.note;
      if (change.kind === "edit") {
        await request("PATCH", { id, revision, content: change.content });
      } else {
        await request("DELETE", { id, revision, confirm: "forget-note" });
      }
      setAction(null);
      // A failed refresh must never leave the forgotten text on screen.
      setMemory({ ...memory, longTerm: memory.longTerm.filter((note) => note.id !== id) });
      await search(applied, memory.page);
      setNotice(change.kind === "edit" ? "Correction saved." : "Note forgotten.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update screen memory.");
    } finally {
      setBusy(false);
    }
  }

  const locked = busy || !!action;
  const filtered = !!(applied.query || applied.day);

  return (
    <section className="space-y-3 border-t border-[var(--line)] pt-4" aria-labelledby="activity-memory-heading" aria-busy={busy}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 id="activity-memory-heading" className="text-sm font-medium text-[var(--ink-heading)]">Screen memory</h3>
        {memory && (
          <button type="button" className={button} disabled={locked} onClick={() => setAction({ kind: "clear" })}>
            Clear screen memory
          </button>
        )}
      </div>
      <p className="text-xs leading-5 text-[var(--ink-muted)]">
        Breadboard turns activity seen on screen into dated notes. They can be wrong. Your preferences and profile are separate.
        Changes here affect these notes and their search index. Recordings, transcripts, chats and other indexes stay intact.
      </p>
      {action?.kind === "clear" && (
        <div className={card}>
          <p className="text-xs leading-5 text-[var(--ink)]">
            Permanently remove all your screen notes, including hidden results, recent activity and hourly summaries?
            New activity can still be saved when capture and agent access are on.
          </p>
          <div className="mt-2 flex gap-1">
            <button type="button" className={primary} disabled={busy} onClick={() => void confirm(action)}>Clear all screen memory</button>
            <button type="button" className={button} disabled={busy} onClick={() => setAction(null)}>Cancel</button>
          </div>
        </div>
      )}
      {error && (
        <div className="flex flex-wrap items-center gap-1 text-xs text-[var(--danger)]" role="alert">
          {error}
          {!action && <button type="button" className={button} disabled={busy} onClick={() => void (memory ? search(applied, memory.page) : load())}>Retry</button>}
        </div>
      )}
      {notice && <p role="status" className="text-xs text-[var(--ink-muted)]">{notice}</p>}
      {memory && (memory.allowed ? (
        <details className={card}>
          <summary className="cursor-pointer text-xs font-medium text-[var(--ink-heading)]">
            Recent activity · last {memory.shortTermHours} hours
          </summary>
          {memory.shortTerm.digest.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-[var(--ink)]">
              {memory.shortTerm.digest.map((line, index) => <li key={index}>{line}</li>)}
            </ul>
          )}
          <ul className="mt-2 space-y-0.5 text-[11px] text-[var(--ink-muted)]">
            {memory.shortTerm.timeline.map((entry, index) => (
              <li key={index} className="truncate">{entry.from}–{entry.to} · {entry.app} · {entry.window}</li>
            ))}
          </ul>
          {!memory.shortTerm.timeline.length && !memory.shortTerm.digest.length && (
            <p className="text-xs text-[var(--ink-muted)]">No recent activity.</p>
          )}
        </details>
      ) : (
        <p className="text-xs text-[var(--ink-muted)]">
          Screen memory is off. You can still manage saved notes here without granting agent access.
        </p>
      ))}
      {memory && (
        <div className={card}>
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-medium text-[var(--ink-heading)]">Saved notes</h4>
            <span className="text-[11px] text-[var(--ink-muted)]" role="status">
              {memory.total} {filtered ? "matching" : "saved"} {memory.total === 1 ? "note" : "notes"}
            </span>
          </div>
          <form className="mt-2 flex flex-wrap items-center gap-1.5" onSubmit={(event) => {
            event.preventDefault();
            if (!locked) void search({ ...filter, query: filter.query.trim() });
          }}>
            <input type="search" aria-label="Search saved screen notes" placeholder="Search notes" maxLength={120}
              disabled={locked} value={filter.query} className={field + " flex-1 basis-36"}
              onChange={(event) => setFilter({ ...filter, query: event.target.value })} />
            <input type="date" aria-label="Filter by note date" className={field} disabled={locked} value={filter.day}
              onChange={(event) => setFilter({ ...filter, day: event.target.value })} />
            <button type="submit" className={primary} disabled={locked}>Search</button>
            {(filtered || filter.query || filter.day) && (
              <button type="button" className={button} disabled={locked} onClick={() => void search(emptyFilter)}>Reset</button>
            )}
          </form>
          {!memory.longTerm.length && (
            <p className="mt-3 text-xs text-[var(--ink-muted)]">
              {filtered ? "No notes match this search." : "Dated notes appear here after earlier activity is summarized."}
            </p>
          )}
          <ul className="mt-2 divide-y divide-[var(--line)]">
            {memory.longTerm.map((note) => {
              const selected = action && action.kind !== "clear" && action.note.id === note.id ? action : null;
              return (
                <li key={note.id} className="space-y-1 py-2 text-xs text-[var(--ink)]">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <time className="text-[11px] text-[var(--ink-muted)]" dateTime={note.day}>{note.day}</time>
                    {!selected && (
                      <div>
                        <button type="button" className={button} disabled={locked} onClick={() => setAction({ kind: "edit", note, content: note.content })}>Edit</button>
                        <button type="button" className={button} disabled={locked} onClick={() => setAction({ kind: "forget", note })}>Forget</button>
                      </div>
                    )}
                  </div>
                  {selected?.kind === "edit" ? (
                    <textarea aria-label="Correct this screen note" rows={3} maxLength={400} className={field + " w-full resize-y"}
                      value={selected.content} disabled={busy} onChange={(event) => setAction({ ...selected, content: event.target.value })} />
                  ) : (
                    <p className="leading-5 [overflow-wrap:anywhere]">{note.redacted ? "Sensitive text hidden." : note.content}</p>
                  )}
                  {selected && (
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="mr-auto text-[11px] text-[var(--ink-muted)]">
                        {selected.kind === "edit" ? "One line, up to 400 characters." : "Permanently remove this note?"}
                      </span>
                      <button type="button" className={primary} disabled={busy || (selected.kind === "edit" && !selected.content.trim())}
                        onClick={() => void confirm(selected)}>{selected.kind === "edit" ? "Save correction" : "Forget note"}</button>
                      <button type="button" className={button} disabled={busy} onClick={() => { setAction(null); setError(null); }}>Cancel</button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {memory.pages > 1 && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-1 text-[11px] text-[var(--ink-muted)]">
              <button type="button" className={button} disabled={locked || memory.page === 1} onClick={() => void search(applied, memory.page - 1)}>Previous</button>
              Page {memory.page} of {memory.pages}
              <button type="button" className={button} disabled={locked || memory.page === memory.pages} onClick={() => void search(applied, memory.page + 1)}>Next</button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
