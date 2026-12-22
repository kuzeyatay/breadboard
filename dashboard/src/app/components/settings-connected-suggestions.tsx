"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { sourceEnabled, type InitiativeSource } from "../../lib/initiative/gate";

const SOURCES = [
  ["chats","Chats"], ["memory","Memory"], ["projects","Projects and Gardens"],
  ["tasks","Tasks"], ["calendar","Calendar"], ["mail","Email"],
  ["recall","Recall activity in desktop apps and websites"], ["web","Public web research"],
] as const;

const DETAILS = [
  ["appIdeas","projects","Suggest ways to use my connected tools for a current project"],
  ["mailFiles","mail","Read Gmail and Outlook messages and attachments"],
  ["outlookWeb","mail","If Outlook isn’t connected, check visible inbox previews in an open Breadboard browser tab"],
  ["drive","projects","Read shared Google Drive files, linked documents and unresolved comments"],
  ["github","projects","Check GitHub issues, review requests and failed checks on my latest code"],
  ["teamMessages","chats","Check recent direct requests in Slack and Microsoft Teams"],
  ["connectedTasks","tasks","Compare open Google Tasks and Todoist tasks with my plans"],
  ["outlookCalendar","calendar","Check upcoming events in Outlook Calendar"],
] as const;

type Choices = Partial<Record<InitiativeSource,boolean>>;
type Change = (key:InitiativeSource, enabled:boolean)=>void;

export function suggestionSourcesChanged() {
  const name = "breadboard:recommendations:refresh";
  window.dispatchEvent(new Event(name));
  // Other Breadboard tabs may have a cached board too. Never share settings.
  try { localStorage.setItem(name, String(Date.now())); } catch { /* Storage is optional. */ }
}

export function SuggestionSources({sources,busy,change}: {sources:Choices; busy:boolean; change:Change}) {
  return <div className="space-y-3 text-xs leading-5 text-[var(--ink-muted)]">
    <fieldset>
      <legend className="mb-1 font-medium text-[var(--ink-heading)]">What Bread can use</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {SOURCES.map(([key,label])=><label key={key} className="flex items-center gap-2">
          <input type="checkbox" checked={sourceEnabled(sources,key)} disabled={busy}
            onChange={event=>change(key,event.target.checked)} />
          {label}
        </label>)}
      </div>
    </fieldset>
    <fieldset className="space-y-1.5">
      <legend className="font-medium text-[var(--ink-heading)]">Check details in connected apps</legend>
      <p>These read-only checks help Bread suggest a next step in chat or send a discovery. Connecting an app doesn’t turn on extra reads.</p>
      {DETAILS.map(([key,parent,label])=>{
        const disabled = sources[parent]===false ? SOURCES.find(([name])=>name===parent)?.[1] :
          key==="outlookWeb" && sources.web===false ? "web research" : null;
        return <label key={key} className="flex items-start gap-2">
          <input type="checkbox" className="mt-1 shrink-0" checked={sourceEnabled(sources,key)}
            disabled={busy || Boolean(disabled)} onChange={event=>change(key,event.target.checked)} />
          <span>{label}{disabled ? ` (enable ${disabled} above)` : ""}</span>
        </label>;
      })}
    </fieldset>
  </div>;
}

function ChoicesPanel() {
  const [values,setValues] = useState<Choices>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState(false);
  const current = useRef<AbortController|null>(null);
  const load = useCallback(async (key?:InitiativeSource,enabled?:boolean)=>{
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    setError(false);
    try {
      const response = await fetch("/api/recommendations/sources",{
        method:key?"PATCH":"GET", signal:key?undefined:controller.signal, cache:"no-store",
        ...(key && {headers:{"content-type":"application/json"},body:JSON.stringify({key,enabled})}),
      });
      if (!response.ok) throw Error();
      const {sources} = await response.json();
      if (!sources || typeof sources!=="object") throw Error();
      if (key) suggestionSourcesChanged();
      if (controller.signal.aborted) return;
      setValues(sources);
    } catch { if (!controller.signal.aborted) setError(true); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  },[]);
  useEffect(()=>{
    void load();
    return ()=>current.current?.abort();
  },[load]);
  return <div className="space-y-2 border-t border-[var(--line)] px-3 py-3" aria-busy={busy}>
    {busy && !values && <p className="text-xs text-[var(--ink-muted)]" role="status">Loading your choices…</p>}
    {values && <SuggestionSources sources={values} busy={busy} change={load} />}
    {error && <p role="alert" className="text-xs text-[var(--ink)]">
      {values ? "Bread couldn’t save that choice." : "Bread couldn’t read your preferences."}{" "}
      <button type="button" className="underline" onClick={()=>void load()}>Reload settings</button>
    </p>}
  </div>;
}

export function ConnectionSuggestionSettings() {
  const [open,setOpen]=useState(false);
  return <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-raised)]">
    <button type="button" onClick={()=>setOpen(value=>!value)} aria-expanded={open}
      className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left hover:bg-[var(--paper-strong)]">
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-[var(--ink-heading)]">Suggestions from Bread</span>
        <span className="mt-0.5 block text-xs leading-5 text-[var(--ink-muted)]">Choose what Bread can compare, like a revised lab sheet and your class schedule.</span>
      </span>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        className={open ? "rotate-180 text-[var(--ink-muted)]" : "text-[var(--ink-muted)]"}>
        <path d="m4 6 4 4 4-4" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
    </button>
    {open && <ChoicesPanel />}
  </div>;
}
