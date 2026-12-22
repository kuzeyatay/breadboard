"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, LockKeyhole, Paperclip } from "lucide-react";
import { Composer } from "./composer";
import { MessageMarkdown } from "./message-markdown";
import { ReplyCodeReview } from "@/app/components/hermes/turn-edit-review";
import { ORGANIZATION_INTELLIGENCE } from "./composer-intelligence";
import { useAssistantIntelligence } from "@/app/components/use-assistant-intelligence";
import { isSuperAgentEnabled } from "@/app/components/use-agent-mode";
import { isDirectModeEnabled } from "@/app/components/use-direct-mode";
import { isYoloModeEnabled } from "@/app/components/use-yolo-mode";
import AttachmentPreviewDialog, { storedFilePreviewSource } from "@/app/components/attachment-preview-dialog";
import type { RoomAttachment } from "../use-room";
import type { ChatFile } from "@/lib/crumbs/chat-files";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";
import { UserAvatar } from "../ui/UserAvatar";
import { requestJson } from "../lib/message-state";
import { shortHandle } from "@/lib/crumbs/handle";
import type { CrumbsPerson } from "@/lib/crumbs/core";
import type { DirectMessage } from "@/lib/crumbs/direct-messages";

export const dmName = (person: CrumbsPerson) => person.displayName || shortHandle(person.handle) || person.did;
export const dmAction = <T,>(body: Record<string, unknown>) => requestJson<T>("/api/crumbs", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const problem = (e: unknown) => e instanceof Error ? e.message : "The private chat could not be loaded.";

export function DmPicker({ onClose, onPick }: { onClose: () => void; onPick: (person: CrumbsPerson) => void }) {
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<CrumbsPerson[]>([]);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState(false);
  useEffect(() => {
    if (query.trim().length < 2) return;
    const request = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const result = await requestJson<{ people: CrumbsPerson[] }>(`/api/crumbs?view=dm-people&q=${encodeURIComponent(query.trim())}`, { signal: request.signal });
        if (!request.signal.aborted) { setPeople(result.people); setSearched(true); }
      } catch (e) { if (!request.signal.aborted) setError(problem(e)); }
    }, 180);
    return () => { clearTimeout(timer); request.abort(); };
  }, [query]);
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-w-md" aria-describedby={undefined}>
      <DialogTitle>New direct message</DialogTitle>
      <input aria-label="Search users" placeholder="Search by name or handle" value={query} autoFocus
        className="h-10 rounded-lg border border-border bg-background px-3 text-sm"
        onChange={e => { setQuery(e.target.value); setPeople([]); setError(""); setSearched(false); }} />
      {error && <p role="alert" className="text-sm">{error} <button type="button" className="underline"
        onClick={() => window.location.assign("/settings#crumbs")}>Open account settings</button></p>}
      {searched && !people.length && <p className="text-sm text-muted-foreground">No matching users.</p>}
      {people.map(p => <button key={p.did} type="button" onClick={() => onPick(p)}
        className="flex items-center gap-3 rounded-lg p-2 text-left hover:bg-muted">
        <UserAvatar avatarUrl={p.avatar} displayName={dmName(p)} /><span>{dmName(p)}<small className="block text-muted-foreground">@{p.handle}</small></span>
      </button>)}
    </DialogContent>
  </Dialog>;
}

interface Mention { id: string; kind: "human" | "agent"; displayName: string; handle: string; respondTo: "mention" }
interface Turn { trigger: string; agent: string; state: string; notice: string | null }
interface Page { messages: DirectMessage[]; before: string | null; agents?: Mention[]; turns?: Turn[]; sender?: string }

function DirectFile({ file, onError }: { file: ChatFile; onError: (message: string) => void }) {
  const [blobId, setBlobId] = useState("");
  const [loading, setLoading] = useState(false);
  const label = <><Paperclip size={14} />{file.name}</>;
  const style = "my-1 mr-2 inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-sm";
  async function open() {
    setLoading(true);
    try {
      const local = await dmAction<{ blobId: string }>({ action: "dm-file", file });
      setBlobId(local.blobId);
    } catch (e) { onError(problem(e)); }
    finally { setLoading(false); }
  }
  return blobId
    ? <AttachmentPreviewDialog defaultOpen source={storedFilePreviewSource({ name: file.name, blobId })} className={style}>{label}</AttachmentPreviewDialog>
    : <button type="button" className={style} onClick={() => void open()} disabled={loading} aria-busy={loading}>{label}</button>;
}

export function DirectChatView({ person, onBack, onChanged }: { person: CrumbsPerson; onBack: () => void; onChanged: () => void }) {
  const [messages, setMessages] = useState<DirectMessage[]>([]);
  const [before, setBefore] = useState<string | null>(null);
  const [sender, setSender] = useState("");
  const [agents, setAgents] = useState<Mention[]>([]);
  const [turns, setTurns] = useState<Turn[]>([]);
  const { model, reasoningEffort } = useAssistantIntelligence(ORGANIZATION_INTELLIGENCE);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const operation = useRef({ key: "", id: "" });
  const activeSender = useRef("");
  const lastRead = useRef("");
  const loadedOlder = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToEnd = useRef(true);
  const changed = useRef(onChanged);
  useEffect(() => { changed.current = onChanged; }, [onChanged]);
  const url = `/api/crumbs?view=dm-messages&peer=${encodeURIComponent(person.did)}`;
  const merge = useCallback((page: Page) => {
    setMessages(previous => {
      const byId = new Map(previous.map(m => [m.id, m]));
      for (const m of page.messages) byId.set(m.id, m);
      return [...byId.values()].sort((a,b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    });
  }, []);
  useEffect(() => {
    const request = new AbortController();
    let running = false;
    async function load() {
      if (running || document.hidden) return;
      running = true;
      try {
        const page = await requestJson<Page>(url, { signal: request.signal });
        if (request.signal.aborted) return;
        if (activeSender.current !== page.sender) {
          activeSender.current = page.sender ?? "";
          setMessages([]); loadedOlder.current = false; lastRead.current = "";
          operation.current = { key: "", id: "" };
        }
        merge(page); setLoaded(true);
        setAgents(page.agents ?? []); setTurns(page.turns ?? []); setSender(page.sender ?? "");
        if (!loadedOlder.current) setBefore(page.before);
        const newest = page.messages.at(-1)?.id;
        if (newest && newest !== lastRead.current) {
          await dmAction({ action: "dm-read", peer: person.did, through: newest });
          if (!request.signal.aborted) { lastRead.current = newest; changed.current(); }
        }
      } catch (e) { if (!request.signal.aborted) setError(problem(e)); }
      finally { running = false; }
    }
    void load();
    const timer = setInterval(load, 5000);
    document.addEventListener("visibilitychange", load);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", load); request.abort(); };
  }, [url, person.did, merge, refresh]);
  useEffect(() => { if (stickToEnd.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; }, [messages]);
  async function send(text: string, attachments?: RoomAttachment[]) {
    if (sending) return false;
    setSending(true); setError("");
    const key = JSON.stringify([text, attachments]);
    if (operation.current.key !== key) operation.current = { key, id: crypto.randomUUID() };
    try {
      await dmAction({ action: "dm-send", sender, peer: person.did, text, attachments, requestId: operation.current.id,
        model, reasoningEffort, superAgent: isSuperAgentEnabled(), adhdMode: isDirectModeEnabled(), yoloMode: isYoloModeEnabled() });
      operation.current = { key: "", id: "" }; stickToEnd.current = true; setRefresh(n => n+1); changed.current();
      return true;
    } catch (e) { setError(problem(e)); return false; }
    finally { setSending(false); }
  }
  async function earlier() {
    if (!before) return;
    const account = activeSender.current;
    try {
      const page = await requestJson<Page>(url + "&before=" + encodeURIComponent(before));
      if (activeSender.current !== account) return;
      loadedOlder.current = true; stickToEnd.current = false; merge(page); setBefore(page.before);
    } catch (e) { setError(problem(e)); }
  }
  const name = dmName(person);
  const members: Mention[] = [...agents];
  if (person.handle) {
    const short = shortHandle(person.handle);
    const handle = agents.some(agent => agent.handle === short) ? person.handle : short;
    members.push({ id: person.did, kind: "human", handle, displayName: name, respondTo: "mention" });
  }
  async function retry(trigger: string) {
    try { await dmAction({ action: "dm-retry", peer: person.did, trigger }); setRefresh(n => n+1); }
    catch (e) { setError(problem(e)); }
  }
  return <section className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-3 px-5 py-4" aria-label="Private chat">
    <header className="flex items-center gap-3 border-b border-border/60 pb-3">
      <button type="button" aria-label="Back to inbox" onClick={onBack} className="rounded-full p-2 hover:bg-muted"><ChevronLeft size={17} /></button>
      <UserAvatar avatarUrl={person.avatar} displayName={name} />
      <div><h2 className="font-semibold">{name}</h2><p className="text-xs text-muted-foreground">@{person.handle || person.did}</p></div>
      <LockKeyhole className="ml-auto size-4 text-muted-foreground" aria-label="Private" />
    </header>
    <div ref={scroller} onScroll={e => { const el = e.currentTarget; stickToEnd.current = el.scrollHeight-el.scrollTop-el.clientHeight < 48; }}
      className="buzz-content-scrollbar min-h-0 flex-1 overflow-y-auto" aria-label="Messages">
      {before && <button className="p-2 text-xs underline" onClick={() => void earlier()}>Earlier messages</button>}
      {loaded && !messages.length && <p className="py-4 text-sm text-muted-foreground">Start a private chat with {name}.</p>}
      {messages.map(m => {
        const agent = m.agent ?? (m.kind !== "human" ? "Bread" : null);
        const author = agent ? `${m.own ? "Your" : name + "'s"} ${agent}` : m.own ? "You" : name;
        const turn = turns.find(t => t.trigger === m.id);
          const prompt = m.replyTo && m.readable ? messages.find(item => item.id === m.replyTo && item.readable)?.body : undefined;
        return <article key={m.id} className="my-3 flex items-start gap-2">
        <UserAvatar size="sm" avatarUrl={agent === "Bread" ? "/avatars/bread.svg" : agent || m.own ? null : person.avatar} displayName={author} />
        <div className="min-w-0"><span className="text-sm font-semibold">{author}</span>
          <time className="ml-2 text-xs text-muted-foreground" dateTime={m.createdAt}>{new Date(m.createdAt).toLocaleString()}</time>
          {m.body && <MessageMarkdown body={m.body} members={members} className="break-words text-sm" />}
          {m.files?.map((file, i) => <DirectFile key={i} file={file} onError={setError} />)}
            {prompt ? <ReplyCodeReview request={prompt.replace(/^\s*(?:@[\w.-]+\s+)+/, "")} answer={m.body} /> : null}
          {turn && <div role="status" className="mt-1 text-xs text-muted-foreground">{turn.notice || `${turn.agent} is replying.`}
            {["permission", "failed", "delivery"].includes(turn.state) && <button className="ml-2 underline" onClick={() => void retry(turn.trigger)}>{turn.state === "permission" ? "Allow for this response" : "Retry response"}</button>}
          </div>}
        </div>
      </article>; })}
    </div>
    {error && <p role="alert" className="text-sm">{error} <button className="underline" onClick={() => { setError(""); setRefresh(n => n+1); }}>Refresh chat</button></p>}
    <div className="-mx-4 -mb-4"><Composer key={sender} members={members} placeholder={`Message ${name}`} maxLength={8000} direct
      draftKey={sender ? `buzz:dm:${sender}:${person.did}` : undefined} disabled={!sender || sending} files="linked" onSend={send} /></div>
  </section>;
}
