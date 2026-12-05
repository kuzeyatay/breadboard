"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { quartzSourceNote } from "@/lib/quartz-source-note";
import dynamic from "next/dynamic";
import { Captions, Clapperboard, Download, FileText, X } from "lucide-react";
import { gardenDocumentNoteSlug } from "@/lib/garden-document-route";
import { audioAttachmentFormat } from "@/lib/audio-attachments";
import { videoAttachmentFormat } from "@/lib/video-attachments";
import type { QuartzAssistantSelectionRequest } from "@/lib/quartz-assistant-selection";
import type { GardenFileEntry } from "@/lib/garden-files/types";
import styles from "./garden-files.module.css";

const loadFileViewer = () => import("./garden-file-viewer");
const loadPdfViewer = () => import("@/app/gardens/[clusterSlug]/pdf/[slug]/pdf-viewer-client");
const FileViewer = dynamic(loadFileViewer, { ssr: false });
const PdfViewer = dynamic(loadPdfViewer, { ssr: false });
const ChatMarkdown = dynamic(() => import("@/app/components/chat-markdown"));

interface SourceDoc { slug: string; relPath: string; type: string; title: string; sourceType: string; sourceFile: string; sourcePdf: string; sourceMedia: string }
type Source = { cluster: string; doc: SourceDoc; kind: "pdf" | "audio" | "video" | "word"; file?: GardenFileEntry };

function kindOf(doc: SourceDoc): Source["kind"] | null {
  if (doc.type !== "source-document") return null;
  if (doc.sourcePdf) return "pdf";
  if (!doc.sourceMedia) return null;
  const type = doc.sourceType.toLowerCase();
  if (type.includes("audio") || audioAttachmentFormat(doc.sourceFile)) return "audio";
  if (type.includes("video") || type === "youtube" || videoAttachmentFormat(doc.sourceFile)) return "video";
  return null;
}

/** Resolve an original once per selected Quartz page. A late response belongs only to that page. */
export function useGardenSource(page: string) {
  const note = useMemo(() => quartzSourceNote(page), [page]);
  const [result, setResult] = useState<{ page: string; source: Source | null; raw: boolean } | null>(null);
  useEffect(() => {
    setResult(null);
    if (!note) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { cluster, slug } = note;
    async function readOriginal(): Promise<Source | null> {
      const query = new URLSearchParams({ clusterSlug: cluster, sourceNote: slug });
      const response = await fetch(`/api/documents?${query}`, { cache: "no-store", signal });
      if (!response.ok) return null;
      const { document: doc }: { document?: SourceDoc } = await response.json();
      if (!doc) return null;
      const kind = kindOf(doc);
      if (kind) {
        if (kind === "pdf") void loadPdfViewer().catch(() => {});
        return { cluster, doc, kind };
      }
      if (doc.type !== "source-document" || !/\.docx$/i.test(doc.sourceFile)) return null;
      void loadFileViewer().catch(() => {});
      const word = await fetch(`/api/documents/${encodeURIComponent(doc.slug)}/word-file?clusterSlug=${encodeURIComponent(cluster)}`, { method: "POST", cache: "no-store", signal });
      const file: GardenFileEntry | undefined = word.ok ? (await word.json()).file : undefined;
      return file?.id ? { cluster, doc, kind: "word", file } : null;
    }
    void readOriginal().catch(() => null).then(source => {
      if (!signal.aborted) setResult({ page, source, raw: false });
    });
    return () => controller.abort();
  }, [note, page]);

  const setRaw = useCallback((raw: boolean) => setResult(current => current?.source && current.raw !== raw ? { ...current, raw } : current), []);
  const updateFile = (file: GardenFileEntry) => setResult(current => current?.source?.file?.id === file.id
    ? { ...current, source: { ...current.source, file } } : current);
  const current = result?.page === page ? result : null;
  return { source: current?.source, pending: Boolean(note && !current), raw: current?.raw ?? false, setRaw, updateFile };
}

export default function GardenSourceView({ source, onRaw, onAsk, onFileChanged, post }: {
  source: Source; onRaw: () => void; onAsk: (request: QuartzAssistantSelectionRequest) => void;
  onFileChanged: (file: GardenFileEntry) => void; post: (message: object) => void;
}) {
  const [transcriptOpen, setTranscriptOpen] = useState(false), [editing, setEditing] = useState(false);
  const [transcript, setTranscript] = useState("");
  const { cluster, doc, kind } = source;
  useEffect(() => {
    if (kind !== "video" && kind !== "audio") return;
    const controller = new AbortController();
    void fetch(`/api/documents/${encodeURIComponent(doc.slug)}?clusterSlug=${encodeURIComponent(cluster)}`, { signal: controller.signal, cache: "no-store" })
      .then(response => response.ok ? response.json() : null).then(body => { if (!controller.signal.aborted && body?.body) setTranscript(String(body.body)); }).catch(() => {});
    return () => controller.abort();
  }, [cluster, doc.slug, kind]);
  const viewRaw = <button type="button" className={styles.labeled} onClick={onRaw} title="Show this page's text"><FileText size={15} />View raw</button>;
  const name = doc.sourceFile || doc.title;
  const media = `/api/gardens/${encodeURIComponent(cluster)}/media/${encodeURIComponent(doc.slug)}`;
  const editHref = `/spaces/edit?${new URLSearchParams({ app: "video", garden: cluster, title: (doc.title || "Recording").replace(/\.(mp4|webm|mov|m4v|mkv)$/i, "").slice(0, 100), media, embed: "1" })}`;
  return <section className={styles.viewer} aria-label={name}>
    {(kind === "audio" || kind === "video") && <header className={styles.toolbar}>
      <div className={styles.title}><strong title={name}>{doc.title || name}</strong><span>{kind === "video" ? "Video" : "Recording"} · {name}</span></div>
      {viewRaw}
      <button type="button" className={styles.labeled} aria-pressed={transcriptOpen} onClick={() => setTranscriptOpen(open => !open)}><Captions size={15} />Transcript</button>
      {kind === "video" && <button type="button" className={styles.labeled} aria-pressed={editing} onClick={() => setEditing(open => !open)}><Clapperboard size={15} />{editing ? "Back to video" : "Edit video"}</button>}
      <a href={media} download={name} aria-label="Download original" title="Download"><Download size={17} /></a>
    </header>}
    <div className={styles.content}>
      {editing && kind === "video"
        ? <iframe className={styles.frame} title={`Edit video: ${name}`} src={editHref} allow="clipboard-read; clipboard-write; fullscreen; autoplay; microphone; camera; cross-origin-isolated" />
        : kind === "word" && source.file
        ? <FileViewer key={source.file.id} file={source.file} onChanged={onFileChanged} onClose={onRaw} />
        : kind === "pdf"
        ? <div className={styles.pdf}><PdfViewer key={doc.slug} clusterSlug={cluster} documentSlug={doc.slug} title={doc.title || name} browserTitle={name} showNavbarFlowers={false} framed
          onAskInChat={selection => onAsk({ requestId: `pdf-${Date.now()}`, highlightId: selection.id, mode: "chat", text: selection.quote, prefix: selection.prefix, suffix: selection.suffix, pageSlug: gardenDocumentNoteSlug(doc) })}
          toolbarActions={<button type="button" onClick={onRaw} title="Show this page's text" className="flex items-center gap-1.5 rounded-md border border-gray-700 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-white"><FileText size={13} aria-hidden="true" />View raw</button>} /></div>
        : <MediaSource key={doc.slug} kind={kind === "audio" ? "audio" : "video"} src={media} body={transcript} transcriptOpen={transcriptOpen} onCloseTranscript={() => setTranscriptOpen(false)}
          onOpenNote={path => post({ type: "second-brain:open-library-note", cluster, path })} />}
    </div>
  </section>;
}

export interface TranscriptCue { time: number; text: string }

/**
 * A recording's note splits in two: the generated notes, and the transcript (`**[hh:mm:ss]** words` lines
 * under `## Transcript`). Wikilinks become `#bb-note:` links the view opens in the reader.
 */
export function splitMediaNote(body: string): { notes: string; cues: TranscriptCue[] } {
  const at = body.search(/^## Transcript\s*$/m);
  const notes = (at < 0 ? body : body.slice(0, at)).replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g,
    (_, target: string, label?: string) => `[${(label ?? target.split("/").at(-1) ?? target).trim()}](#bb-note:${encodeURIComponent(target.trim())})`);
  const cues: TranscriptCue[] = [];
  if (at >= 0) for (const match of body.slice(at).matchAll(/^\*\*\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\]\*\*\s*(.+)$/gm)) {
    cues.push({ time: Number(match[1] ?? 0) * 3600 + Number(match[2]) * 60 + Number(match[3]), text: match[4].trim() });
  }
  return { notes: notes.trim(), cues };
}

const clock = (seconds: number) => {
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = Math.floor(seconds % 60);
  return `${h ? `${h}:` : ""}${h ? String(m).padStart(2, "0") : m}:${String(s).padStart(2, "0")}`;
};

/** The player, the generated notes under it, and a transcript tab from the left that follows and seeks the player. */
function MediaSource({ kind, src, body, transcriptOpen, onCloseTranscript, onOpenNote }: {
  kind: "audio" | "video"; src: string; body: string; transcriptOpen: boolean; onCloseTranscript: () => void; onOpenNote: (path: string) => void;
}) {
  const player = useRef<HTMLVideoElement & HTMLAudioElement>(null), list = useRef<HTMLOListElement>(null);
  const [now, setNow] = useState(0);
  const { notes, cues } = useMemo(() => splitMediaNote(body), [body]);
  let current = -1;
  for (let index = 0; index < cues.length && cues[index].time <= now; index++) current = index;
  useEffect(() => {
    if (transcriptOpen) list.current?.querySelector<HTMLElement>(`[data-cue="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current, transcriptOpen]);
  const seek = (time: number) => { const media = player.current; if (!media) return; media.currentTime = time; void media.play().catch(() => {}); };
  const media = { ref: player, controls: true, preload: "metadata", src, onTimeUpdate: () => setNow(player.current?.currentTime ?? 0) } as const;
  return <div className={styles.mediaSource}>
    <aside className={styles.transcriptTab} data-open={transcriptOpen || undefined} aria-hidden={!transcriptOpen} aria-label="Transcript">
      <header><strong>Transcript</strong><button type="button" onClick={onCloseTranscript} aria-label="Close transcript"><X size={15} /></button></header>
      {cues.length ? <ol ref={list}>{cues.map((cue, index) => <li key={index} data-cue={index}>
        <button type="button" aria-current={index === current || undefined} tabIndex={transcriptOpen ? 0 : -1} onClick={() => seek(cue.time)}>
          <time>{clock(cue.time)}</time><span>{cue.text}</span>
        </button>
      </li>)}</ol> : <p>{body ? "This recording has no timed transcript." : "Loading the transcript."}</p>}
    </aside>
    <div className={styles.prose} onClick={event => {
      const link = (event.target as Element).closest<HTMLAnchorElement>("a[href^='#bb-note:']");
      if (!link) return;
      event.preventDefault();
      onOpenNote(`${decodeURIComponent(link.getAttribute("href")!.slice("#bb-note:".length))}.md`);
    }}>
      <div className={styles.sourcePlayer}>{kind === "video" ? <video {...media} onLoadedMetadata={event => { const v = event.currentTarget; if (v.videoWidth && v.videoHeight) v.style.setProperty("--video-ratio", `${v.videoWidth} / ${v.videoHeight}`); }} /> : <audio {...media} />}</div>
      {notes && <ChatMarkdown content={notes} />}
    </div>
  </div>;
}

