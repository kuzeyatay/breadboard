"use client";

import { useEffect, useState } from "react";
import type { HistoryDays } from "@/lib/recall/history-retention";
import type { inspectVideoStorage, VideoDays } from "@/lib/recall/video-storage";

type Usage = Awaited<ReturnType<typeof inspectVideoStorage>>;
type Storage = { usage: Usage | null; days: VideoDays; historyDays: HistoryDays };
const endpoint = "/api/recall/storage";
const button = "neu-button rounded-lg border border-[var(--line)] bg-[var(--paper-raised)] px-3 py-1.5 text-xs text-[var(--ink)] disabled:opacity-50";
function size(bytes: number) {
  if (!bytes) return "0 MB";
  if (bytes < 1e6) return "<1 MB";
  return bytes >= 1e9 ? (bytes / 1e9).toFixed(2) + " GB" : Math.round(bytes / 1e6) + " MB";
}

export function RecallVideoStorage() {
  const [storage, setStorage] = useState<Storage | null>(null);
  const usage = storage?.usage;
  const [days, setDays] = useState<VideoDays>(0);
  const [history, setHistory] = useState<HistoryDays>(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function refresh(signal?: AbortSignal) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(endpoint, { cache: "no-store", signal });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error || "Storage is unavailable.");
      if (!signal?.aborted) { setStorage(value); setDays(value.days); setHistory(value.historyDays); }
    } catch (reason) {
      if (!signal?.aborted) setError(reason instanceof Error ? reason.message : "Could not check storage.");
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, []);

  async function save() {
    if (!storage) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ days, previous: storage.days, confirm: "video-only" }),
      });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error || "Could not save your video rule.");
      setStorage({ ...storage, days: value.days });
      setNotice(days ? "Saved. Cleanup runs in the background. Refresh to see the new sizes." : "Automatic video cleanup is off.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save your video rule.");
    } finally { setBusy(false); }
  }

  async function saveHistory() {
    if (!storage) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "history", days: history, previous: storage.historyDays, confirm: "history" }),
      });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error || "Could not save your history rule.");
      setStorage({ ...storage, historyDays: value.historyDays });
      setNotice(history ? "Saved. Older history is removed in the background. The database file shrinks during idle storage maintenance." : "Screen history is kept until you remove it.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save your history rule.");
    } finally { setBusy(false); }
  }

  const total = usage ? usage.videoBytes + usage.dbBytes + usage.imageBytes : 0;
  const share = (bytes: number) => ({ width: (100 * bytes / Math.max(1, total)) + "%" });
  const changing = storage && storage.days !== days;
  const changingHistory = storage && storage.historyDays !== history;
  return (
    <section className="space-y-3 rounded-2xl border border-[var(--line)] p-4 text-xs text-[var(--ink-muted)]" aria-busy={busy}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium text-[var(--ink-heading)]">Recording storage</h3>
        <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>
          {error ? "Retry" : "Refresh"}
        </button>
      </div>
      {usage && <>
        <div className="flex flex-wrap justify-between gap-1">
          <span className="font-medium tabular-nums text-[var(--ink)]">{size(total)} in screen video, stills and database</span>
          <span className={usage.freeBytes < 5 * 1024 ** 3 ? "text-[var(--danger)]" : ""}>{size(usage.freeBytes)} free on drive</span>
        </div>
        <div className="flex h-2 overflow-hidden rounded-full bg-[var(--line)]" aria-hidden>
          <span className="bg-[var(--botanical)]" style={share(usage.videoBytes)} />
          <span className="bg-[#73829c]" style={share(usage.dbBytes)} />
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
          <span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-[var(--botanical)]" />Video {size(usage.videoBytes)}</span>
          <span><span className="mr-1 inline-block h-2 w-2 rounded-full bg-[#73829c]" />Database {size(usage.dbBytes)}</span>
          <span>Still images {size(usage.imageBytes)}</span>
        </div>
      </>}
      {storage && <>
        {!usage && <p role="status">Sizes unavailable. You can still stop cleanup or refresh to try again.</p>}
        <label className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-3">
          <span className="font-medium text-[var(--ink-heading)]">Keep searchable history</span>
          <select className={button} value={history} disabled={busy} onChange={event => {
            setHistory(Number(event.target.value) as HistoryDays); setNotice("");
          }}>
            {[7, 14, 30, 90].map(n => <option key={n} value={n}>{n} days</option>)}
            <option value="0">Until I remove it</option>
          </select>
        </label>
        <p className="leading-5">Everything Recall captured, including searchable text, screen elements, typed input, and the video and stills from those moments. Breadboard removes older history every hour while open.</p>
        {changingHistory && <div className="space-y-2 rounded-xl bg-[var(--paper-surface)] p-3">
          <p className="leading-5 text-[var(--ink)]">
            {history ? "Saving permanently removes all screen history older than " + history + " days, including what is already recorded. Removed history cannot be searched or restored." :
              "Keep all screen history. The database grows for as long as Recall records."}
          </p>
          <div className="flex gap-2">
            <button type="button" disabled={busy} className={button} onClick={() => void saveHistory()}>{history ? "Confirm history limit" : "Keep everything"}</button>
            <button type="button" disabled={busy} className={button} onClick={() => setHistory(storage.historyDays)}>Cancel</button>
          </div>
        </div>}
        <label className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-3">
          <span className="font-medium text-[var(--ink-heading)]">Keep screen video</span>
          <select className={button} value={days} disabled={busy} onChange={event => {
            setDays(Number(event.target.value) as VideoDays); setNotice("");
          }}>
            <option value="0">Until I remove it</option>
            {[7, 14, 30].map(n => <option key={n} value={n} disabled={!usage}>{n} days</option>)}
          </select>
        </label>
        <p className="leading-5">Video can expire sooner than history. With a limit set, Breadboard checks for expired video every hour while open. Video cleanup preserves searchable text, notes, audio and still images.</p>
        {changing && <div className="space-y-2 rounded-xl bg-[var(--paper-surface)] p-3">
          <p className="leading-5 text-[var(--ink)]">
            {days && usage ? "Saving permanently removes video older than " + days + " days, including existing clips. Up to " + size(usage.estimates[days]) + " may be freed. Clips that include newer frames are kept." :
              "Stop removing older video. Previously removed clips cannot be restored."}
          </p>
          <div className="flex gap-2">
            <button type="button" disabled={busy} className={button} onClick={() => void save()}>{days ? "Confirm video limit" : "Stop cleanup"}</button>
            <button type="button" disabled={busy} className={button} onClick={() => setDays(storage.days)}>Cancel</button>
          </div>
        </div>}
      </>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="text-[var(--danger)]">{error}</p>}
    </section>
  );
}
