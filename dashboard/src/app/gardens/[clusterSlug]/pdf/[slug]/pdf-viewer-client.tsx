"use client";

import Link from "next/link";
import { Check, Pencil, X } from "lucide-react";
import { gardenDocumentHref } from "@/lib/garden-document-route";
import { pdfCitationPage } from "@/lib/garden-source-navigation";
import { isPrimaryShortcut } from "@/lib/keyboard-shortcuts";
import { installPdfFind } from "@/lib/pdf-find";
import { useRouter } from "next/navigation";
import { releaseCanvasPixels } from "@/app/components/canvas-resource";
import BreadboardLoader from "@/app/components/breadboard-loader";
import NavbarFlowerWind from "@/app/components/navbar-flower-wind";
import NavbarPath from "@/app/components/navbar-path";
import { GARDENS } from "@/lib/navbar-path";
import { startNavigationProgress } from "@/app/components/navigation-progress";
import { usePageLoading } from "@/app/components/use-page-loading";
import { useTabLifecycle } from "@/app/components/use-tab-lifecycle";
import { highlightsSettled } from "@/lib/text-highlight-client";
import { fastReturnEnabled, trimSleepingPdfCache } from "@/lib/resource-experiments";
import { trimSleepingPdfPages, type PdfPageCache } from "@/lib/pdf-page-cache";
import { beginInteraction } from "@/lib/performance/client";
import type { PendingStamp } from "@/app/components/pdf-tools-panel";
import { currentPdfDocumentBytes } from "@/lib/pdf-preparation";
import { pdfAssistantDocumentKey } from "@/lib/pdf-assistant";
import { usePublishGardenPdfView } from "@/app/garden/garden-pdf-view";
import { pdfBlob, pdfSaveQueue, PdfSaveSession } from "@/lib/pdf-save-client";
import { loadPdfReadingPosition, savePdfReadingPosition } from "@/lib/pdf-reading-position-client";
import { startPdfReadingDwell } from "@/lib/pdf-reading-dwell-client";
import {
  fetchFastReadNote,
  pdfTextToMarkdown,
  type FastReadNote,
  type PdfTextPageLike,
} from "@/lib/fastread-source";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ChatTextSelectionReference } from "@/lib/chat-text-selection";
import { FAILURE_EXPLANATIONS } from "@/lib/failure-explanations";
import type { PDFDocumentProxy } from "pdfjs-dist";
import {
  queueArtifactAiEdit,
  type ArtifactAiEditTarget,
} from "@/app/components/hermes/artifact-ai-edit";

const PdfAssistant = lazy(() => import("@/app/components/pdf-assistant"));
const PdfToolsPanel = lazy(() => import("@/app/components/pdf-tools-panel"));
const PdfPrintPreview = lazy(() => import("@/app/components/pdf-print-preview"));
const FastReadReader = lazy(() => import("@/app/components/fastread-reader"));

type PdfJsModule = typeof import("pdfjs-dist");
type PdfDocumentLoadingTask = ReturnType<PdfJsModule["getDocument"]>;
type PromiseResolver<T> = (value: T | PromiseLike<T>) => void;
type PromiseRejecter = (reason?: unknown) => void;
type PromiseWithResolvers<T> = {
  promise: Promise<T>;
  resolve: PromiseResolver<T>;
  reject: PromiseRejecter;
};
type PromiseConstructorWithResolvers = PromiseConstructor & {
  withResolvers?<T>(): PromiseWithResolvers<T>;
};
type PdfViewerMode = "select" | "highlight" | "text" | "draw";
type SaveState = "saved" | "dirty" | "saving" | "error";
type PdfOutlineItem = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number];

type EventBusLike = {
  on(eventName: string, listener: (event: Record<string, unknown>) => void): void;
  off(eventName: string, listener: (event: Record<string, unknown>) => void): void;
  dispatch(eventName: string, data: Record<string, unknown>): void;
};

type LinkServiceLike = {
  goToDestination(dest: string | unknown[]): Promise<void>;
  setDocument(pdfDocument: PDFDocumentProxy | null, baseUrl?: string | null): void;
  setViewer(viewer: PdfViewerLike): void;
};

type FindControllerLike = {
  setDocument(pdfDocument: PDFDocumentProxy | null): void;
};

type PdfViewerLike = PdfPageCache & {
  currentScale: number;
  currentScaleValue: string;
  pagesCount: number;
  annotationEditorMode: { mode: number };
  _layerProperties?: { annotationEditorUIManager?: { unselectAll(): void } | null };
  cleanup(): void;
  decreaseScale(): void;
  increaseScale(): void;
  /** Whole-document view rotation in degrees: 0, 90, 180 or 270. */
  pagesRotation: number;
  nextPage(): boolean;
  previousPage(): boolean;
  setDocument(pdfDocument: PDFDocumentProxy | null): void;
};

type PdfViewerModule = {
  RenderingStates?: { FINISHED: number };
  EventBus: new () => EventBusLike;
  PDFFindController: new (options: {
    updateMatchesCountOnProgress: boolean;
    eventBus: EventBusLike;
    linkService: LinkServiceLike;
  }) => FindControllerLike;
  PDFLinkService: new (options: { eventBus: EventBusLike }) => LinkServiceLike;
  PDFViewer: new (options: Record<string, unknown>) => PdfViewerLike;
};

const PROMISE_WITH_RESOLVERS_POLYFILL = `
if (!Promise.withResolvers) {
  Promise.withResolvers = function withResolvers() {
    var resolve;
    var reject;
    var promise = new Promise(function executor(promiseResolve, promiseReject) {
      resolve = promiseResolve;
      reject = promiseReject;
    });
    return { promise: promise, resolve: resolve, reject: reject };
  };
}
`;
const PDFJS_MODULE_URL = "/api/pdfjs/pdf.mjs";
const PDFJS_VIEWER_MODULE_URL = "/api/pdfjs/pdf_viewer.mjs";
const PDFJS_VIEWER_CSS_URL = "/api/pdfjs/pdf_viewer.css";
const PDFJS_WORKER_URL = "/api/pdfjs/pdf.worker.mjs";
const PDFJS_IMAGE_RESOURCES_PATH = "/api/pdfjs/images/";

interface Props {
  viewerUserId?: number;
  fileRevision?: number;
  clusterSlug?: string;
  clusterName?: string;
  assistantGardenSlug?: string;
  documentSlug?: string;
  title: string;
  browserTitle?: string;
  sourceUrl?: string;
  readOnly?: boolean;
  embeddedInBrowser?: boolean;
  /**
   * Whether this account asked for the Fast-read seat in its profile. Off is
   * the default, so a page that has not read the setting shows no button.
   */
  fastRead?: boolean;
  showNavbarFlowers?: boolean;
  /** Inside a Garden file view, which has its own header and Bread in the page corner: no header, no PDF assistant. */
  framed?: boolean;
  /** Enables the cross-page review handoff for an artifact-owned PDF. */
  aiEditArtifact?: ArtifactAiEditTarget;
  /** Keep highlights and assistant chats in memory only, never saved. */
  temporary?: boolean;
  /** A stable same-origin address naming this document when `sourceUrl` is not one (a blob: URL). */
  documentIdentity?: string;
  /** Extra controls at the start of the toolbar's action group (the Garden reader's View raw). */
  toolbarActions?: ReactNode;
  /** In a framed view, keeps the selection menu (Ask here, highlights) and sends Ask in chat here. */
  onAskInChat?: (selection: ChatTextSelectionReference) => void;
}

function Spinner({ className = "h-4 w-4" }: { className?: string }) {
  return <BreadboardLoader className={className} />;
}

function ensurePdfJsRuntime() {
  const promiseConstructor = Promise as PromiseConstructorWithResolvers;
  promiseConstructor.withResolvers ??= function withResolvers<T>() {
    let resolve: PromiseResolver<T> | undefined;
    let reject: PromiseRejecter | undefined;
    const promise = new Promise<T>((promiseResolve, promiseReject) => {
      resolve = promiseResolve;
      reject = promiseReject;
    });
    if (!resolve || !reject) throw new Error("Could not create PDF promise");
    return { promise, resolve, reject };
  };
}

function createPdfWorkerSrc(workerUrl: string): string {
  return URL.createObjectURL(
    new Blob(
      [
        PROMISE_WITH_RESOLVERS_POLYFILL,
        // Re-export the handler: when the real worker cannot start, pdf.js
        // falls back to importing this same URL on the main thread and reads
        // `WorkerMessageHandler` from it. Without the export that fallback
        // always failed with "Cannot read properties of undefined (reading
        // 'setup')".
        `\nconst pdfWorkerModule = await import(${JSON.stringify(workerUrl)});\n` +
          "export const WorkerMessageHandler = pdfWorkerModule.WorkerMessageHandler;\n",
      ],
      { type: "text/javascript" },
    ),
  );
}

function downloadBytes(bytes: Uint8Array, fileName: string) {
  const blob = pdfBlob(bytes);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

// Chromium's PDF viewer honours print() from inside a hidden iframe, which
// keeps the print flow on this page instead of opening the file in a tab.
function printBytes(bytes: Uint8Array): Promise<void> {
  const blob = pdfBlob(bytes);
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.style.position = "fixed";
    frame.style.right = "0";
    frame.style.bottom = "0";
    frame.style.width = "0";
    frame.style.height = "0";
    frame.style.border = "0";
    frame.style.opacity = "0";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("afterprint", onAfterPrint);
      // Chromium keeps using the frame until the print dialog closes.
      window.setTimeout(() => {
        frame.remove();
        URL.revokeObjectURL(url);
      }, 60_000);
      if (error) reject(error);
      else resolve();
    };
    const onAfterPrint = () => finish();
    window.addEventListener("afterprint", onAfterPrint);
    frame.onload = () => {
      try {
        const frameWindow = frame.contentWindow;
        if (!frameWindow) throw new Error("Could not open the print dialog.");
        frameWindow.focus();
        frameWindow.print();
        // The PDF plugin does not fire afterprint on the parent in every
        // build, so resolve once the dialog has had a chance to open.
        window.setTimeout(() => finish(), 1_500);
      } catch (printError) {
        finish(
          printError instanceof Error
            ? printError
            : new Error("Could not open the print dialog."),
        );
      }
    };
    frame.onerror = () => finish(new Error("Could not load the PDF for printing."));
    frame.src = url;
    document.body.append(frame);
  });
}

function fileNameFromTitle(value: string): string {
  const slug = value
    .toLowerCase()
    .trim()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "document"}-annotated.pdf`;
}

function outlineItemKey(item: PdfOutlineItem, indexPath: number[]) {
  return `${indexPath.join("-")}-${item.title}`;
}

// Keys of every outline entry that has children, so they can start collapsed.
function collectCollapsibleKeys(
  items: PdfOutlineItem[],
  indexPath: number[] = [],
): string[] {
  const keys: string[] = [];
  items.forEach((item, index) => {
    const path = [...indexPath, index];
    if (item.items.length > 0) {
      keys.push(outlineItemKey(item, path));
      keys.push(...collectCollapsibleKeys(item.items, path));
    }
  });
  return keys;
}

function OutlineItem({
  item,
  indexPath,
  collapsedKeys,
  onToggle,
  onNavigate,
}: {
  item: PdfOutlineItem;
  indexPath: number[];
  collapsedKeys: Set<string>;
  onToggle: (key: string) => void;
  onNavigate: (item: PdfOutlineItem) => void;
}) {
  const key = outlineItemKey(item, indexPath);
  const hasChildren = item.items.length > 0;
  const isCollapsed = collapsedKeys.has(key);

  return (
    <li>
      <div
        className="flex min-w-0 items-center gap-1"
        style={{ paddingLeft: `${Math.max(0, indexPath.length - 1) * 12}px` }}
      >
        <button
          type="button"
          onClick={() => onToggle(key)}
          disabled={!hasChildren}
          aria-label={isCollapsed ? "Expand outline section" : "Collapse outline section"}
          className="flex h-5 w-4 shrink-0 items-center justify-center text-[10px] text-gray-300 transition-colors hover:text-white disabled:cursor-default disabled:text-transparent"
        >
          {isCollapsed ? ">" : "v"}
        </button>
        <button
          type="button"
          onClick={() => onNavigate(item)}
          disabled={!item.dest}
          className="min-w-0 flex-1 truncate rounded px-1 py-0.5 text-left text-xs leading-5 text-gray-200 transition-colors hover:bg-gray-700 hover:text-white disabled:cursor-default disabled:text-gray-500 disabled:hover:bg-transparent"
          title={item.title}
        >
          {item.title}
        </button>
      </div>
      {hasChildren && !isCollapsed && (
        <ul>
          {item.items.map((child, childIndex) => (
            <OutlineItem
              key={outlineItemKey(child, [...indexPath, childIndex])}
              item={child}
              indexPath={[...indexPath, childIndex]}
              collapsedKeys={collapsedKeys}
              onToggle={onToggle}
              onNavigate={onNavigate}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export default function PdfViewerClient({
  viewerUserId,
  fileRevision,
  clusterSlug = "",
  clusterName,
  assistantGardenSlug,
  documentSlug = "",
  title,
  browserTitle,
  sourceUrl,
  readOnly = false,
  embeddedInBrowser = false,
  fastRead = false,
  showNavbarFlowers = true,
  framed = false,
  aiEditArtifact,
  temporary = false,
  documentIdentity,
  toolbarActions,
  onAskInChat,
}: Props) {
  const router = useRouter();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewerRef = useRef<HTMLDivElement | null>(null);
  const eventBusRef = useRef<EventBusLike | null>(null);
  const pdfViewerRef = useRef<PdfViewerLike | null>(null);
  const finishedPageState = useRef<number | undefined>(undefined);
  const pdfjsRef = useRef<PdfJsModule | null>(null);
  const pdfDocumentRef = useRef<PDFDocumentProxy | null>(null);
  const pendingReloadRef = useRef<PdfDocumentLoadingTask | null>(null);
  const linkServiceRef = useRef<LinkServiceLike | null>(null);
  const findControllerRef = useRef<FindControllerLike | null>(null);
  const saveSessionRef = useRef<PdfSaveSession | null>(null);
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerSaveTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(
    new Set(),
  );
  const saveEditedPdfRef = useRef<() => Promise<boolean>>(async () => true);
  const hasInMemoryUndoRef = useRef(false);
  const hasInMemoryRedoRef = useRef(false);
  const serverUndoRef = useRef<() => Promise<void>>(async () => {});
  const restoredPageRef = useRef(false);
  const restorePageRef = useRef<number | null>(null);
  const citationPageRef = useRef<number | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageNumberDraft, setPageNumberDraft] = useState<string | null>(null);
  const [scaleLabel, setScaleLabel] = useState("100%");
  // PDF-01: the viewer has several readinesses, not one. `documentReady` is
  // the document being open enough to drive the controls; `pageReady` is the
  // page the person asked for actually being on screen. Optional features
  // (outline, edit history) report their own state and never gate either.
  const [documentReady, setDocumentReady] = useState(false);
  const [pageReady, setPageReady] = useState(false);
  const [historyState, setHistoryState] = useState<"unknown" | "ready">("unknown");
  const loading = !documentReady;
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [outlineLoading, setOutlineLoading] = useState(false);
  const [outline, setOutline] = useState<PdfOutlineItem[]>([]);
  const [collapsedOutlineKeys, setCollapsedOutlineKeys] = useState<Set<string>>(new Set());
  // The default outline can have many collapsed nodes. Only custom expansion
  // state would be lost by reopening it from the document.
  const outlineChangedRef = useRef(false);
  const [exporting, setExporting] = useState(false);
  const [printPreviewBytes, setPrintPreviewBytes] = useState<Uint8Array | null>(null);
  const printPreparingRef = useRef(false);
  const printReturnFocusRef = useRef<HTMLElement | null>(null);
  const [error, setError] = useState("");
  const opening = !error && (!documentReady || !pageReady);
  usePageLoading(!embeddedInBrowser && opening);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [openFailed, setOpenFailed] = useState(false);
  // A restarting server (the watchdog, or a memory-pressure restart) is back within seconds: opening is tried
  // again on its own a few times before the Retry button is the only way.
  useEffect(() => {
    if (!openFailed || loadAttempt >= 6) return;
    const restarting = [FAILURE_EXPLANATIONS.server_unreachable, FAILURE_EXPLANATIONS.service_unavailable].includes(error);
    if (!restarting) return;
    const timer = window.setTimeout(() => setLoadAttempt(attempt => attempt + 1), 3_000);
    return () => window.clearTimeout(timer);
  }, [openFailed, error, loadAttempt]);
  const [mode, setMode] = useState<PdfViewerMode>("select");
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [lastSavedAt, setLastSavedAt] = useState("");
  const [serverHistoryCount, setServerHistoryCount] = useState(0);
  const [documentTitle, setDocumentTitle] = useState(title);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState(title);
  const [savingTitle, setSavingTitle] = useState(false);
  const [fastReadNote, setFastReadNote] = useState<FastReadNote | null>(null);
  const [fastReadLoading, setFastReadLoading] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [pinRequest, setPinRequest] = useState(0);
  const [pendingStamp, setPendingStamp] = useState<PendingStamp | null>(null);
  const [toolRunning, setToolRunning] = useState(false);
  const [artifactReviewOpen, setArtifactReviewOpen] = useState(false);
  const [artifactReview, setArtifactReview] = useState("");
  const canEditTitle = !readOnly && Boolean(clusterSlug && documentSlug);
  const artifactEditor = !readOnly && Boolean(sourceUrl);

  const pdfUrl = useMemo(() => {
    if (sourceUrl) return sourceUrl;
    const params = new URLSearchParams({ clusterSlug });
    return `/api/documents/${encodeURIComponent(documentSlug)}/source-pdf?${params.toString()}`;
  }, [clusterSlug, documentSlug, sourceUrl]);

  const identity = documentIdentity || pdfUrl;
  usePublishGardenPdfView(framed && documentReady && pageReady, documentTitle || browserTitle || title,
    pageNumber, pageCount, containerRef, pdfDocumentRef, !sourceUrl ? documentSlug : undefined);

  const saveQueue = useMemo(() => pdfSaveQueue(pdfUrl, title, fileRevision), [pdfUrl, title, fileRevision]);
  useTabLifecycle(viewerUserId && Number.isSafeInteger(viewerUserId) && viewerUserId > 0 &&
    !sourceUrl && !temporary && !embeddedInBrowser && !framed ? {
    snapshot() {
      const pdf = pdfDocumentRef.current;
      const viewer = pdfViewerRef.current;
      const container = containerRef.current;
      if (!pdf?.fingerprints?.[0] || !viewer || !container || !restoredPageRef.current ||
          opening || error || mode !== "select" || pageNumberDraft != null || saveState !== "saved" ||
          saveTimeoutRef.current || pointerSaveTimersRef.current.size || saveQueue.snapshot.state !== "saved" ||
          hasInMemoryUndoRef.current || hasInMemoryRedoRef.current || pendingStamp || toolsOpen || toolRunning || fastReadLoading ||
          fastReadNote || editingTitle || savingTitle || printPreparingRef.current || printPreviewBytes ||
          exporting || artifactReviewOpen || artifactReview || outlineChangedRef.current ||
          (!readOnly && (!saveSessionRef.current || saveSessionRef.current.dirty)) || !highlightsSettled() ||
          !document.querySelector('[data-pdf-assistant-idle="true"]')) return null;
      const page = viewer.currentPageNumber;
      const rendered = viewerRef.current?.querySelector(`.page[data-page-number="${page}"]`);
      if (!rendered) return null;
      const rotation = viewer.pagesRotation;
      const left = Math.round(container.scrollLeft);
      if (![0, 90, 180, 270].includes(rotation) || !Number.isSafeInteger(left) || Math.abs(left) >= 1e8) return null;
      return {
        version: 1, revision: `pdf:${viewerUserId}:${pdf.fingerprints.join(":")}`,
        panel: outlineOpen ? "outline" : "page", page, zoom: viewer.currentScale,
        ...(rotation || left ? { anchor: `${rotation}:${left}` } : {}),
        offset: rendered.getBoundingClientRect().top - container.getBoundingClientRect().top,
        ...(document.activeElement === container ? { focus: "viewer" } : {}),
      };
    },
    sleep() {
      if (!trimSleepingPdfCache) return;
      const pdf = pdfDocumentRef.current;
      const viewer = pdfViewerRef.current;
      const container = containerRef.current;
      const root = viewerRef.current;
      if (pdf && !pdf.isPureXfa && pdf.annotationStorage.size === 0 && viewer && container && root) {
        trimSleepingPdfPages(viewer, container, root, finishedPageState.current);
      }
    },
    restore(record) {
      const viewer = pdfViewerRef.current;
      const container = containerRef.current;
      const page = record.page;
      if (!viewer || !container || !page || page > viewer.pagesCount || record.zoom == null ||
          !["outline", "page"].includes(record.panel ?? "")) return false;
      const position = /^(0|90|180|270):(-?\d{1,8})$/.exec(record.anchor ?? "0:0");
      if (!position) return false;
      const target = viewerRef.current?.querySelector(`.page[data-page-number="${page}"]`);
      if (!target) return false;
      if (outlineOpen !== (record.panel === "outline")) {
        setOutlineOpen(record.panel === "outline");
        // The panel changes the width used for fitting a page. Measure the
        // final geometry on the next guarded probe, never in a late callback.
        return false;
      }
      if (viewer.pagesRotation !== Number(position[1])) viewer.pagesRotation = Number(position[1]);
      if (Math.abs(viewer.currentScale - record.zoom) > 0.0001) viewer.currentScaleValue = String(record.zoom);
      viewer.currentPageNumber = page;
      container.scrollLeft = Number(position[2]);
      if (record.offset != null) {
        container.scrollTop += target.getBoundingClientRect().top - container.getBoundingClientRect().top - record.offset;
      }
      if (record.focus === "viewer") container.focus({ preventScroll: true });
      return true;
    },
  } : null);

  const historyUrl = useMemo(() => {
    if (readOnly || sourceUrl) return null;
    const params = new URLSearchParams({ clusterSlug });
    return `/api/documents/${encodeURIComponent(documentSlug)}/source-pdf/history?${params.toString()}`;
  }, [clusterSlug, documentSlug, readOnly, sourceUrl]);

  const editedFileName = useMemo(
    () =>
      sourceUrl && browserTitle?.trim()
        ? browserTitle.trim()
        : fileNameFromTitle(documentTitle || documentSlug),
    [browserTitle, documentSlug, documentTitle, sourceUrl],
  );

  // Kept only to migrate positions from the old browser-only storage.
  const pageStorageKey = useMemo(
    () => `sb:pdf-last-page:${clusterSlug || "artifact"}:${documentSlug || browserTitle || title}`,
    [browserTitle, clusterSlug, documentSlug, title],
  );
  const readSavedPage = useCallback(
    () => loadPdfReadingPosition(identity, pageStorageKey),
    [identity, pageStorageKey],
  );
  const writeSavedPage = useCallback(
    (page: number) => savePdfReadingPosition(identity, page),
    [identity],
  );

  useEffect(() => {
    setDocumentTitle(title);
    setDraftTitle(title);
  }, [title]);

  // Time spent reading each page, so answers can tell what this reader has met.
  const readingTitleRef = useRef(title);
  readingTitleRef.current = browserTitle?.trim() || documentTitle || title;
  useEffect(() => {
    const container = containerRef.current;
    if (!documentReady || !container) return;
    return startPdfReadingDwell({
      source: identity,
      title: () => readingTitleRef.current,
      container,
      pdfDocument: () => pdfDocumentRef.current,
    });
  }, [documentReady, identity]);

  useEffect(() => {
    const nextTitle = browserTitle?.trim() || documentTitle || title || "PDF editor";
    document.title = nextTitle;
    return () => {
      document.title = "breadboard";
    };
  }, [browserTitle, documentTitle, title]);

  const clearScheduledSave = useCallback(() => {
    if (!saveTimeoutRef.current) return;
    clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = null;
  }, []);

  const saveEditedPdfToServer = useCallback(async (): Promise<boolean> => {
    if (readOnly) return true;
    clearScheduledSave();
    return saveSessionRef.current?.save() ?? true;
  }, [clearScheduledSave, readOnly]);

  useEffect(() => {
    if (readOnly) return;
    return saveQueue.subscribe(snapshot => {
      setSaveState(snapshot.state === "saved" && saveSessionRef.current?.dirty ? "dirty" : snapshot.state);
      setLastSavedAt(snapshot.savedAt);
      setError(snapshot.error);
    });
  }, [readOnly, saveQueue]);

  useEffect(() => {
    saveEditedPdfRef.current = saveEditedPdfToServer;
  }, [saveEditedPdfToServer]);

  const scheduleAutoSave = useCallback(() => {
    if (readOnly || !saveSessionRef.current?.dirty) return;
    clearScheduledSave();
    setSaveState("dirty");
    saveTimeoutRef.current = setTimeout(() => {
      void saveEditedPdfRef.current();
    }, artifactEditor ? 700 : 50);
  }, [artifactEditor, clearScheduledSave, readOnly]);

  const wireDocument = useCallback(
    (pdfDocument: PDFDocumentProxy) => {
      hasInMemoryUndoRef.current = false;
      hasInMemoryRedoRef.current = false;
      saveSessionRef.current = new PdfSaveSession(pdfDocument, saveQueue);
      pdfDocument.annotationStorage.onSetModified = () => {
        scheduleAutoSave();
      };
    },
    [saveQueue, scheduleAutoSave],
  );

  const loadOutline = useCallback(async (pdfDocument: PDFDocumentProxy) => {
    outlineChangedRef.current = false;
    setOutlineLoading(true);
    setCollapsedOutlineKeys(new Set());
    try {
      const nextOutline = await pdfDocument.getOutline();
      if (pdfDocumentRef.current !== pdfDocument) return;
      const items = nextOutline ?? [];
      setOutline(items);
      // Start with every section collapsed so only top-level entries show.
      setCollapsedOutlineKeys(new Set(collectCollapsibleKeys(items)));
    } catch {
      if (pdfDocumentRef.current === pdfDocument) setOutline([]);
    } finally {
      if (pdfDocumentRef.current === pdfDocument) setOutlineLoading(false);
    }
  }, []);

  // Only an unpublished replacement belongs to this slot. Once published,
  // its document (and any pending save) owns the same PDF.js worker.
  const cancelPendingReload = useCallback(() => {
    const task = pendingReloadRef.current;
    pendingReloadRef.current = null;
    void task?.destroy().catch(() => console.warn("Could not stop the discarded PDF worker."));
  }, []);

  const reloadFromBytes = useCallback(
    async (bytes: Uint8Array) => {
      const pdfjs = pdfjsRef.current;
      const pdfViewer = pdfViewerRef.current;
      const linkService = linkServiceRef.current;
      const findController = findControllerRef.current;
      if (!pdfjs || !pdfViewer || !linkService || !findController) return false;

      // Another edit can arrive after the initial flush while the history
      // or tool request is in flight. Its worker still owns serialization.
      const session = saveSessionRef.current;
      if (session && pdfDocumentRef.current) {
        pdfViewer._layerProperties?.annotationEditorUIManager?.unselectAll();
        if (session.dirty) {
          clearScheduledSave();
          void session.save();
          return false;
        }
        if (session.queue.snapshot.state !== "saved") return false;
      }

      cancelPendingReload();
      clearScheduledSave();
      setSaveState("saved");
      setError("");

      const reloadPage = pdfViewer.currentPageNumber;
      restorePageRef.current = reloadPage;
      restoredPageRef.current = false;
      const oldDoc = pdfDocumentRef.current;
      pdfDocumentRef.current = null;
      if (oldDoc) {
        saveSessionRef.current = null;
        oldDoc.annotationStorage.onSetModified = null;
        oldDoc.annotationStorage.onResetModified = null;
        linkService.setDocument(null, null);
        findController.setDocument(null);
        pdfViewer.setDocument(null);
        void oldDoc.destroy();
      }

      let pending: PdfDocumentLoadingTask | null = null;
      try {
        pending = pdfjs.getDocument({ data: bytes });
        pendingReloadRef.current = pending;
        const newDoc = await pending.promise;
        if (pendingReloadRef.current !== pending) return false;
        if (pdfViewerRef.current !== pdfViewer) {
          cancelPendingReload();
          return false;
        }
        pendingReloadRef.current = null;
        pending = null;
        pdfDocumentRef.current = newDoc;
        if (!readOnly) wireDocument(newDoc);
        linkService.setDocument(newDoc, null);
        findController.setDocument(newDoc);
        pdfViewer.setDocument(newDoc);
        setPageCount(newDoc.numPages);
        setPageNumber(reloadPage && reloadPage <= newDoc.numPages ? reloadPage : 1);
        await loadOutline(newDoc);
        return pdfDocumentRef.current === newDoc;
      } catch (loadError) {
        if (pending && pendingReloadRef.current !== pending) return false;
        if (pending) cancelPendingReload();
        setError(loadError instanceof Error ? loadError.message : "Could not reload PDF.");
        return false;
      }
    },
    [cancelPendingReload, clearScheduledSave, loadOutline, readOnly, wireDocument],
  );

  const serverUndo = useCallback(async () => {
    // PDF-02: undo may only reach back into saved versions once the history
    // read has actually answered. "Not loaded yet" is not "no history".
    if (!historyUrl || historyState !== "ready" || serverHistoryCount <= 0) return;
    const targetDocument = pdfDocumentRef.current;
    if (!targetDocument || !await saveEditedPdfToServer() || pdfDocumentRef.current !== targetDocument) return;
    setSaveState("saving");
    try {
      const response = await fetch(historyUrl, { method: "DELETE" });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(typeof body.error === "string" ? body.error : "Could not undo.");
      }
      // The server already consumed this history entry on success, even
      // if the replacement worker cannot render the returned bytes.
      if (pdfDocumentRef.current !== targetDocument) return;
      setServerHistoryCount((c) => Math.max(0, c - 1));
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (pdfDocumentRef.current !== targetDocument || !await reloadFromBytes(bytes)) return;
      setLastSavedAt(
        new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      );
    } catch (undoError) {
      if (pdfDocumentRef.current !== targetDocument) return;
      setSaveState("error");
      setError(undoError instanceof Error ? undoError.message : "Could not undo.");
    }
  }, [historyState, serverHistoryCount, historyUrl, reloadFromBytes, saveEditedPdfToServer]);

  useEffect(() => {
    serverUndoRef.current = serverUndo;
  }, [serverUndo]);

  const refreshHistoryCount = useCallback(async () => {
    if (!historyUrl) return;
    const response = await fetch(historyUrl).catch(() => null);
    if (!response?.ok) return;
    const body = await response.json().catch(() => ({ count: 0 }));
    setServerHistoryCount(typeof body.count === "number" ? body.count : 0);
  }, [historyUrl]);

  // The bytes of the document as it stands, pdf.js annotation edits included, so
  // a tool never operates on a stale copy of the file.
  const currentPdfBytes = useCallback(async (): Promise<Uint8Array> => {
    const pdfDocument = pdfDocumentRef.current;
    if (!pdfDocument) throw new Error("The PDF is still opening.");
    return currentPdfDocumentBytes(pdfDocument);
  }, []);

  // A tool result becomes the document: it is written back to the server (the
  // same path an annotation edit takes, so Undo still reaches it) and the viewer
  // reopens on the new bytes. A read-only PDF keeps the result in this tab only.
  const applyToolBytes = useCallback(
    async (bytes: Uint8Array) => {
      const targetDocument = pdfDocumentRef.current;
      setError("");
      if (!readOnly) {
        clearScheduledSave();
        // Flush the pre-tool annotations first so teardown cannot queue them
        // after the transformed PDF and overwrite the result.
        void saveSessionRef.current?.save();
        if (!await saveQueue.enqueue(() => Promise.resolve(bytes))) {
          throw new Error(saveQueue.snapshot.error);
        }
        setLastSavedAt(
          new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
        );
        await refreshHistoryCount();
      }
      if (pdfDocumentRef.current !== targetDocument) return;
      await reloadFromBytes(bytes);
    },
    [clearScheduledSave, readOnly, refreshHistoryCount, reloadFromBytes, saveQueue],
  );

  const downloadToolBytes = useCallback(
    (bytes: Uint8Array, suffix: string) => {
      downloadBytes(bytes, editedFileName.replace(/(\.pdf)?$/i, `-${suffix}.pdf`));
    },
    [editedFileName],
  );

  // Click-to-place: the reader picks the spot on the page they can see, and the
  // stamp is positioned in fractions of that page so pdf-tools can map it back
  // through any /Rotate the page carries.
  const placeStampAtClick = useCallback(
    async (event: React.MouseEvent<HTMLDivElement>) => {
      if (!pendingStamp || toolRunning) return;
      const target = event.target as HTMLElement | null;
      const pageElement = target?.closest?.(".page") as HTMLElement | null;
      if (!pageElement) return;

      event.preventDefault();
      event.stopPropagation();

      const pageIndex = Number(pageElement.dataset.pageNumber) - 1;
      if (!Number.isInteger(pageIndex) || pageIndex < 0) return;
      const rect = (pageElement.querySelector("canvas") ?? pageElement).getBoundingClientRect();
      const stampWidth = pendingStamp.relWidth * rect.width;
      const stampHeight = stampWidth / pendingStamp.aspect;
      const clamp = (value: number, span: number) =>
        Math.min(Math.max(value, 0), Math.max(0, 1 - span));

      setToolRunning(true);
      setPendingStamp(null);
      try {
        const { stampImage } = await import("@/lib/pdf-tools");
        const stamped = await stampImage(await currentPdfBytes(), pendingStamp.image, {
          pageIndex,
          relX: clamp(
            (event.clientX - rect.left - stampWidth / 2) / rect.width,
            stampWidth / rect.width,
          ),
          relY: clamp(
            (event.clientY - rect.top - stampHeight / 2) / rect.height,
            stampHeight / rect.height,
          ),
          relWidth: pendingStamp.relWidth,
          opacity: pendingStamp.opacity,
        });
        await applyToolBytes(stamped);
      } catch (stampError) {
        setError(
          stampError instanceof Error
            ? stampError.message
            : "Could not place that signature.",
        );
      } finally {
        setToolRunning(false);
      }
    },
    [applyToolBytes, currentPdfBytes, pendingStamp, toolRunning],
  );

  const saveStatusText = useMemo(() => {
    if (saveState === "saving") return "Saving changes";
    if (saveState === "dirty") return "Unsaved changes";
    if (saveState === "error") return "Save failed";
    return lastSavedAt ? `Saved ${lastSavedAt}` : "Saved";
  }, [lastSavedAt, saveState]);

  const startRenameTitle = useCallback(() => {
    setDraftTitle(documentTitle);
    setEditingTitle(true);
  }, [documentTitle]);

  const cancelRenameTitle = useCallback(() => {
    setDraftTitle(documentTitle);
    setEditingTitle(false);
  }, [documentTitle]);

  const saveDocumentTitle = useCallback(async () => {
    if (readOnly || !clusterSlug || !documentSlug) return;
    const nextTitle = draftTitle.trim().replace(/\s+/g, " ");
    if (!nextTitle) {
      setError("PDF name cannot be empty.");
      return;
    }
    if (nextTitle === documentTitle) {
      setEditingTitle(false);
      return;
    }

    setSavingTitle(true);
    setError("");
    try {
      const params = new URLSearchParams({ clusterSlug });
      const response = await fetch(
        `/api/documents/${encodeURIComponent(documentSlug)}?${params.toString()}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: nextTitle }),
        },
      );
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.success) {
        throw new Error(
          typeof body.error === "string" ? body.error : "Could not rename PDF.",
        );
      }
      setDocumentTitle(
        typeof body.title === "string" && body.title.trim()
          ? body.title
          : nextTitle,
      );
      setDraftTitle(
        typeof body.title === "string" && body.title.trim()
          ? body.title
          : nextTitle,
      );
      setEditingTitle(false);
      router.refresh();
    } catch (renameError) {
      setError(
        renameError instanceof Error
          ? renameError.message
          : "Could not rename PDF.",
      );
    } finally {
      setSavingTitle(false);
    }
  }, [clusterSlug, documentSlug, documentTitle, draftTitle, readOnly, router]);

  useEffect(() => {
    if (readOnly) return;
    const hasPendingSave = saveState === "dirty" || saveState === "saving" || saveState === "error";
    if (!hasPendingSave) return;

    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [readOnly, saveState]);

  useEffect(() => {
    if (!containerRef.current || !viewerRef.current) return;

    let cancelled = false;
    const viewerLifetime = new AbortController();
    let disposeFind: (() => void) | undefined;
    let loadingTask: PdfDocumentLoadingTask | null = null;
    let workerBlobUrl: string | null = null;
    let pdfDocument: PDFDocumentProxy | null = null;
    let initialPage: number | null = null;
    let optionalWork: (() => void) | null = null;
    let optionalFallback: number | undefined;
    const startOptionalWork = () => {
      if (cancelled || !optionalWork) return;
      window.clearTimeout(optionalFallback);
      const start = optionalWork;
      optionalWork = null;
      start();
    };
    citationPageRef.current = pdfCitationPage(window.location.hash);
    const savedPage = citationPageRef.current === null ? readSavedPage() : null;

    setDocumentReady(false);
    setOpenFailed(false);
    setPageReady(false);
    setHistoryState("unknown");
    // Measured from this load starting to the first page and then to the
    // page actually asked for (BASE-03).
    const firstPage = beginInteraction("pdf-input-to-first-page");
    const requestedPage = beginInteraction("pdf-input-to-requested-page");
    setError("");
    setPageCount(0);
    setPageNumber(1);
    setPageNumberDraft(null);
    setOutline([]);
    setCollapsedOutlineKeys(new Set());
    setMode("select");
    setSaveState(readOnly ? "saved" : saveQueue.snapshot.state);
    setLastSavedAt("");
    restoredPageRef.current = false;
    restorePageRef.current = null;
    clearScheduledSave();

    async function loadPdf() {
      try {
        ensurePdfJsRuntime();
        // Desktop chunks use breadboard-assets://. Native imports resolve
        // against that chunk URL, so anchor API modules to the page origin.
        // pdf.js caches a failed worker setup for the life of its module, so a
        // retry imports a fresh copy; otherwise Retry replayed the cached error.
        const moduleUrl = new URL(PDFJS_MODULE_URL, window.location.origin);
        if (loadAttempt > 0) moduleUrl.searchParams.set("attempt", String(loadAttempt));
        const pdfjs = (await import(
          /* webpackIgnore: true */ moduleUrl.href
        )) as PdfJsModule;
        (globalThis as typeof globalThis & { pdfjsLib?: PdfJsModule }).pdfjsLib =
          pdfjs;

        if (cancelled) return;
        workerBlobUrl = createPdfWorkerSrc(
          new URL(PDFJS_WORKER_URL, window.location.origin).toString(),
        );
        pdfjs.GlobalWorkerOptions.workerSrc = workerBlobUrl;
        pdfjsRef.current = pdfjs;

        const pendingBytes = saveQueue.pendingBytes();
        const pendingData = pendingBytes ? await pendingBytes : null;
        if (cancelled) return;
        // Start the worker and document request while the viewer module loads.
        loadingTask = pdfjs.getDocument(pendingData
          ? { data: pendingData }
          : { url: pdfUrl, withCredentials: true, disableAutoFetch: true });
        const [viewerModule, loadedDocument] = await Promise.all([
          import(/* webpackIgnore: true */ new URL(PDFJS_VIEWER_MODULE_URL, window.location.origin).href) as Promise<PdfViewerModule>,
          loadingTask.promise,
        ]);
        pdfDocument = loadedDocument;
        if (cancelled || !containerRef.current || !viewerRef.current) return;

        const eventBus = new viewerModule.EventBus();
        const onViewerEvent = (name: string, listener: (event: Record<string, unknown>) => void) => {
          eventBus.on(name, event => { if (!cancelled) listener(event); });
        };
        const linkService = new viewerModule.PDFLinkService({ eventBus });
        const findController = new viewerModule.PDFFindController({
          updateMatchesCountOnProgress: false,
          eventBus,
          linkService,
        });
        const pdfViewer = new viewerModule.PDFViewer({
          abortSignal: viewerLifetime.signal,
          annotationEditorHighlightColors:
            "yellow=#ffff98,green=#53ffbc,blue=#80ebff,pink=#ffcbe6",
          annotationEditorMode: pdfjs.AnnotationEditorType.NONE,
          annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS,
          container: containerRef.current,
          // The shared Breadboard palette owns selection actions, including Ask here.
          enableHighlightFloatingButton: false,
          eventBus,
          findController,
          imageResourcesPath: PDFJS_IMAGE_RESOURCES_PATH,
          linkService,
          removePageBorders: false,
          viewer: viewerRef.current,
        });

        linkService.setViewer(pdfViewer);
        eventBusRef.current = eventBus;
        pdfViewerRef.current = pdfViewer;
        finishedPageState.current = viewerModule.RenderingStates?.FINISHED;
        linkServiceRef.current = linkService;
        findControllerRef.current = findController;

        disposeFind = installPdfFind(eventBus);

        onViewerEvent("pagesloaded", (event) => {
          const count = Number(event.pagesCount);
          if (Number.isFinite(count)) setPageCount(count);
        });
        // PDF-03: the page the person asked for is on screen. A render from a
        // replaced document cannot satisfy this one — `cancelled` closes over
        // this load, and `onViewerEvent` drops events after cancellation.
        onViewerEvent("pagerendered", (event) => {
          const rendered = Number(event.pageNumber);
          const wanted = pdfViewerRef.current?.currentPageNumber ?? 1;
          if (!Number.isFinite(rendered)) return;
          firstPage.end("usable");
          if (rendered !== wanted) return;
          setPageReady(true);
          requestedPage.end("usable");
          startOptionalWork();
        });
        onViewerEvent("pagesinit", () => {
          const viewer = pdfViewerRef.current;
          if (!viewer) return;
          // PDF.js cannot resolve page-width until its page views exist.
          // Initializing it earlier leaves its internal scale at zero.
          viewer.currentScaleValue = "page-width";
          const total = viewer.pagesCount || 0;
          const saved = restorePageRef.current;
          const isCitation = citationPageRef.current !== null;
          citationPageRef.current = null;
          if (saved && total > 0 && saved <= total) {
            try {
              viewer.currentPageNumber = saved;
            } catch {
              // Page views may not be laid out yet; pdf.js clamps the value.
            }
            setPageNumber(saved);
          }
          // Initialization/scale events must not overwrite the stored page with 1.
          restoredPageRef.current = true;
          if (isCitation) writeSavedPage(viewer.currentPageNumber);
        });
        onViewerEvent("pagechanging", (event) => {
          const nextPage = Number(event.pageNumber);
          if (!Number.isFinite(nextPage)) return;
          setPageNumber(nextPage);
          // Scrolling does not blur the field; discard a draft when the visible
          // page changes so it cannot keep masking the current page number.
          setPageNumberDraft(null);
          if (restoredPageRef.current) writeSavedPage(nextPage);
        });
        onViewerEvent("scalechanging", (event) => {
          const scale = Number(event.scale);
          if (Number.isFinite(scale)) setScaleLabel(`${Math.round(scale * 100)}%`);
        });
        onViewerEvent("updateviewarea", () => {
          const scale = pdfViewerRef.current?.currentScale;
          if (typeof scale === "number") {
            setScaleLabel(`${Math.round(scale * 100)}%`);
          }
        });
        onViewerEvent("annotationeditormodechanged", (event) => {
          const nextMode = Number(event.mode);
          if (nextMode === pdfjs.AnnotationEditorType.HIGHLIGHT) {
            setMode("highlight");
          } else if (nextMode === pdfjs.AnnotationEditorType.FREETEXT) {
            setMode("text");
          } else if (nextMode === pdfjs.AnnotationEditorType.INK) {
            setMode("draw");
          } else {
            setMode("select");
          }
        });
        onViewerEvent("annotationeditorstateschanged", (event) => {
          // PDF.js dispatches these flags inside details. Selection-only
          // updates must not release an existing undo or redo stack.
          const flags = event.details && typeof event.details === "object"
            ? event.details as Record<string, unknown> : event;
          if (typeof flags.hasSomethingToUndo === "boolean") hasInMemoryUndoRef.current = flags.hasSomethingToUndo;
          if (typeof flags.hasSomethingToRedo === "boolean") hasInMemoryRedoRef.current = flags.hasSomethingToRedo;
          if (!readOnly) {
            // Ignore selection-only events; save actual annotation content changes.
            scheduleAutoSave();
          }
        });

        const storedPage = await savedPage;
        initialPage = citationPageRef.current ?? storedPage;
        if (cancelled) {
          void pdfDocument.destroy();
          return;
        }

        pdfDocumentRef.current = pdfDocument;
        restorePageRef.current = initialPage;
        if (!readOnly) wireDocument(pdfDocument);
        linkService.setDocument(pdfDocument, null);
        findController.setDocument(pdfDocument);
        pdfViewer.setDocument(pdfDocument);
        pdfViewer.currentScaleValue = "page-width";
        setPageCount(pdfDocument.numPages);
        setPageNumber(
          initialPage && initialPage <= pdfDocument.numPages ? initialPage : 1,
        );
        // The document is open: the toolbar, navigation, and search work now.
        firstPage.mark("document-open");
        requestedPage.mark("document-open");
        setDocumentReady(true);

        // Let the requested page have the worker first. Do not lose the
        // outline or history controls if the renderer never fires its event.
        const opened = pdfDocument;
        optionalWork = () => {
          if (pdfDocumentRef.current !== opened) return;
          void loadOutline(opened);
          if (!historyUrl) return;
          void fetch(historyUrl, { priority: "low" })
            .then((response) => (response.ok ? response.json() : null))
            .catch(() => null)
            .then((histData) => {
              if (cancelled) return;
              const count = typeof histData?.count === "number" ? histData.count : 0;
              setServerHistoryCount(count);
              // Undo may only reach back to saved versions once we know
              // there are some (PDF-02).
              setHistoryState("ready");
            });
        };
        if (fastReturnEnabled) optionalFallback = window.setTimeout(startOptionalWork, 2_000);
        else startOptionalWork();
      } catch (loadError: unknown) {
        firstPage.end(cancelled ? "cancelled" : "failed");
        requestedPage.end(cancelled ? "cancelled" : "failed");
        if (cancelled) return;
        setOpenFailed(true);
        setError(
          loadError instanceof Error
            ? loadError.message
            : "Could not open this PDF.",
        );
      } finally {
        // A failed open still has to release the controls, or the person is
        // left with a disabled toolbar and no way to retry.
        if (!cancelled) setDocumentReady(true);
      }
    }

    void loadPdf();

    // Document-level capture listeners so PDF.js stopPropagation() can't block them.
    // composedPath() is used instead of contains() so the check works even when
    // PDF.js places the drawing canvas inside a shadow root or a captured pointer
    // target that contains() cannot see.
    // pointerup: 50 ms delay gives PDF.js time to commit the stroke to annotationStorage
    //   in its own bubble-phase handler before we call saveDocument().
    // keyup: catches text edits and annotation deletions (Delete/Backspace).
    const container = containerRef.current;
    const viewerElement = viewerRef.current;
    const resizeObserver = new ResizeObserver(() => {
      const viewer = pdfViewerRef.current;
      if (viewer?.pagesCount && ["page-width", "page-fit", "auto"].includes(viewer.currentScaleValue)) {
        viewer.currentScaleValue = viewer.currentScaleValue;
      }
    });
    if (container) resizeObserver.observe(container);
    const pointerSaveTimers = pointerSaveTimersRef.current;
    const inContainer = (event: Event) =>
      container != null && event.composedPath().includes(container);
    const onPointerUp = (event: PointerEvent) => {
      if (!readOnly && inContainer(event)) {
        const timer = setTimeout(() => {
          pointerSaveTimers.delete(timer);
          void saveEditedPdfRef.current();
        }, 50);
        pointerSaveTimers.add(timer);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!readOnly && inContainer(event)) {
        void saveEditedPdfRef.current();
      }
    };
    document.addEventListener("pointerup", onPointerUp, { capture: true });
    document.addEventListener("keyup", onKeyUp, { capture: true });

    return () => {
      cancelled = true;
      cancelPendingReload();
      viewerLifetime.abort();
      window.clearTimeout(optionalFallback);
      optionalWork = null;
      // A document replaced or closed before its page arrived is a real
      // outcome for this measurement, not a missing sample.
      disposeFind?.();
      firstPage.end("cancelled");
      requestedPage.end("cancelled");
      resizeObserver.disconnect();
      document.removeEventListener("pointerup", onPointerUp, { capture: true });
      document.removeEventListener("keyup", onKeyUp, { capture: true });
      for (const timer of pointerSaveTimers) clearTimeout(timer);
      pointerSaveTimers.clear();
      // Commit the active text editor/drawing before PDF.js snapshots its storage.
      // Capture now; uploads and lease retries belong to the app-level queue.
      const viewer = pdfViewerRef.current;
      const currentDocument = pdfDocumentRef.current;
      const session = saveSessionRef.current;
      viewer?._layerProperties?.annotationEditorUIManager?.unselectAll();
      if (!readOnly) void session?.save();
      if (currentDocument) {
        currentDocument.annotationStorage.onSetModified = null;
        currentDocument.annotationStorage.onResetModified = null;
      }
      eventBusRef.current = null;
      viewerElement
        ?.querySelectorAll("canvas")
        .forEach((canvas) => releaseCanvasPixels(canvas));
      viewer?.setDocument(null);
      viewer?.cleanup();
      pdfViewerRef.current = null;
      finishedPageState.current = undefined;
      pdfDocumentRef.current = null;
      saveSessionRef.current = null;
      clearScheduledSave();
      linkServiceRef.current = null;
      findControllerRef.current = null;
      const release = async () => {
        await currentDocument?.destroy();
        if (loadingTask && !loadingTask.destroyed && (!currentDocument || pdfDocument !== currentDocument)) {
          await loadingTask.destroy();
        }
        if (workerBlobUrl) URL.revokeObjectURL(workerBlobUrl);
      };
      // Uploads and their retries own captured bytes. Only this viewer's
      // unfinished serialization (including a retry) needs its worker.
      void (session?.whenCaptured() ?? Promise.resolve()).then(release);
    };
  }, [
    cancelPendingReload,
    clearScheduledSave,
    historyUrl,
    loadOutline,
    loadAttempt,
    pdfUrl,
    readOnly,
    readSavedPage,
    saveQueue,
    scheduleAutoSave,
    wireDocument,
    writeSavedPage,
  ]);

  const askAiToEditArtifact = useCallback(async () => {
    if (!aiEditArtifact) return;
    if (saveState === "saving") {
      setError("Please wait for the PDF save to finish before sending the review.");
      return;
    }
    if (saveState === "dirty" || saveState === "error") {
      const saved = await saveEditedPdfToServer();
      if (!saved) return;
    }
    queueArtifactAiEdit({
      artifact: aiEditArtifact,
      prompt: [
        `Continue editing the existing PDF artifact "${aiEditArtifact.title}" (artifact ID: ${aiEditArtifact.id}).`,
        "Read the artifact first and preserve its version history. Treat PDF annotations already saved in the file as part of the human review.",
        artifactReview.trim() ? `Human review:\n${artifactReview.trim()}` : "Improve the PDF while preserving its purpose and native format.",
      ].join("\n\n"),
    });
    startNavigationProgress();
    router.back();
  }, [aiEditArtifact, artifactReview, router, saveEditedPdfToServer, saveState]);

  const goToPreviousPage = useCallback(() => {
    pdfViewerRef.current?.previousPage();
  }, []);

  const goToNextPage = useCallback(() => {
    pdfViewerRef.current?.nextPage();
  }, []);

  const goToPage = useCallback((value: string) => {
    const viewer = pdfViewerRef.current;
    const requestedPage = Number(value.trim());
    if (!viewer?.pagesCount || !/^\d+$/.test(value.trim()) || !Number.isSafeInteger(requestedPage)) return;
    viewer.currentPageNumber = Math.min(viewer.pagesCount, Math.max(1, requestedPage));
  }, []);

  const zoomOut = useCallback(() => {
    pdfViewerRef.current?.decreaseScale();
  }, []);

  const zoomIn = useCallback(() => {
    pdfViewerRef.current?.increaseScale();
  }, []);

  // View-only: turns every page a quarter clockwise without touching the file.
  const rotatePages = useCallback(() => {
    const pdfViewer = pdfViewerRef.current;
    if (!pdfViewer) return;
    pdfViewer.pagesRotation = (pdfViewer.pagesRotation + 90) % 360;
  }, []);

  const setEditorMode = useCallback((nextMode: PdfViewerMode) => {
    if (readOnly) return;
    const pdfViewer = pdfViewerRef.current;
    const pdfjs = pdfjsRef.current;
    if (!pdfViewer || !pdfjs) return;

    const type =
      nextMode === "highlight"
        ? pdfjs.AnnotationEditorType.HIGHLIGHT
        : nextMode === "text"
          ? pdfjs.AnnotationEditorType.FREETEXT
          : nextMode === "draw"
            ? pdfjs.AnnotationEditorType.INK
            : pdfjs.AnnotationEditorType.NONE;

    pdfViewer.annotationEditorMode = { mode: type };
    setMode(nextMode);
  }, [readOnly]);

  const toggleOutlineItem = useCallback((key: string) => {
    outlineChangedRef.current = true;
    setCollapsedOutlineKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const goToOutlineItem = useCallback((item: PdfOutlineItem) => {
    const destination = item.dest;
    if (!destination) return;
    void linkServiceRef.current?.goToDestination(destination);
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (readOnly) return;
      const eventBus = eventBusRef.current;
      if (!eventBus) return;
      const isInput =
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement;
      if (isInput) return;

      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        if (event.key === "z" && !event.shiftKey) {
          event.preventDefault();
          if (hasInMemoryUndoRef.current) {
            eventBus.dispatch("undo", {});
          } else {
            void serverUndoRef.current();
          }
        } else if (event.key === "y" || (event.key === "z" && event.shiftKey)) {
          event.preventDefault();
          eventBus.dispatch("redo", {});
        }
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [readOnly]);

  const exportEdited = useCallback(
    async (
      deliver: (bytes: Uint8Array) => void | Promise<void>,
      fallbackMessage: string,
      requireSaved = true,
    ) => {
      const pdfDocument = pdfDocumentRef.current;
      if (!pdfDocument) return;

      setExporting(true);
      setError("");
      try {
        if (requireSaved && saveState !== "saved") {
          const saved = await saveEditedPdfToServer();
          if (!saved) return;
        }
        pdfViewerRef.current?._layerProperties?.annotationEditorUIManager?.unselectAll();
        const data = await pdfDocument.saveDocument();
        await deliver(data);
      } catch (saveError) {
        setError(
          saveError instanceof Error ? saveError.message : fallbackMessage,
        );
      } finally {
        setExporting(false);
      }
    },
    [saveEditedPdfToServer, saveState],
  );

  const downloadEdited = useCallback(
    () =>
      exportEdited(
        (bytes) => downloadBytes(bytes, editedFileName),
        "Could not download the edited PDF.",
        false,
      ),
    [editedFileName, exportEdited],
  );

  const printEdited = useCallback(
    async () => {
      if (printPreparingRef.current || printPreviewBytes || exporting || loading) return;
      printPreparingRef.current = true;
      printReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const sourceDocument = pdfDocumentRef.current;
      try {
        // Commit an active text/drawing editor before taking the print snapshot.
        pdfViewerRef.current?._layerProperties?.annotationEditorUIManager?.unselectAll();
        await exportEdited(bytes => {
          if (pdfDocumentRef.current === sourceDocument) setPrintPreviewBytes(bytes);
        }, "Could not prepare the print preview.");
      } finally { printPreparingRef.current = false; }
    },
    [exportEdited, exporting, loading, printPreviewBytes],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isPrimaryShortcut(event, "p")) return;
      event.preventDefault();
      void printEdited();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [printEdited]);

  useEffect(() => { setPrintPreviewBytes(null); }, [pdfUrl]);

  // Ingest writes the PDF's text into a markdown note beside the file, so that
  // note is what Fast-read reads: it keeps the headings, figures, and equations
  // the reader stops on. A PDF with no note behind it — a chat artifact, or one
  // whose note was deleted — falls back to the file's own text layer.
  const openFastRead = useCallback(async () => {
    if (fastReadLoading) return;
    setFastReadLoading(true);
    setError("");

    try {
      if (clusterSlug && documentSlug) {
        try {
          setFastReadNote(await fetchFastReadNote(clusterSlug, documentSlug));
          return;
        } catch {
          // Fall through to the PDF itself.
        }
      }

      const pdfDocument = pdfDocumentRef.current;
      if (!pdfDocument) throw new Error("The PDF is still opening.");

      const pages: PdfTextPageLike[] = [];
      for (let page = 1; page <= pdfDocument.numPages; page += 1) {
        const loadedPage = await pdfDocument.getPage(page);
        pages.push(await loadedPage.getTextContent());
      }

      const content = pdfTextToMarkdown(pages);
      if (!content) {
        throw new Error(
          "This PDF has no text layer to read — it is scanned images only.",
        );
      }
      setFastReadNote({ title: documentTitle || title, content });
    } catch (fastReadError) {
      setError(
        fastReadError instanceof Error
          ? fastReadError.message
          : "Could not open Fast-read.",
      );
    } finally {
      setFastReadLoading(false);
    }
  }, [clusterSlug, documentSlug, documentTitle, fastReadLoading, title]);

  function renderPdfTitle(label: ReactNode) {
    if (!canEditTitle) return label;
    if (!editingTitle) {
      return <>
        {label}
        <button
          type="button"
          onClick={startRenameTitle}
          className="pointer-events-auto shrink-0 rounded p-1 text-gray-600 transition-colors hover:bg-gray-900 hover:text-white"
          title="Rename PDF"
          aria-label="Rename PDF"
        >
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </>;
    }

    return (
      <form
        className="pointer-events-auto flex min-w-0 items-center gap-1"
        onSubmit={event => {
          event.preventDefault();
          void saveDocumentTitle();
        }}
      >
        <input
          aria-label="PDF name"
          value={draftTitle}
          onChange={event => setDraftTitle(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Escape") {
              event.preventDefault();
              cancelRenameTitle();
            }
          }}
          autoFocus
          disabled={savingTitle}
          className="h-8 w-56 min-w-0 max-w-[42vw] rounded-md border border-gray-700 bg-gray-900 px-2 text-sm font-semibold text-white focus:border-gray-500 disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={savingTitle}
          className="flex h-8 w-8 items-center justify-center rounded-md border border-gray-800 text-gray-400 hover:border-gray-600 hover:text-white disabled:opacity-40"
          title="Save PDF name"
          aria-label="Save PDF name"
        >
          {savingTitle ? <Spinner className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" aria-hidden="true" />}
        </button>
        <button
          type="button"
          onClick={cancelRenameTitle}
          disabled={savingTitle}
          className="flex h-8 w-8 items-center justify-center rounded-md border border-gray-800 text-gray-500 hover:border-gray-600 hover:text-white disabled:opacity-40"
          title="Cancel rename"
          aria-label="Cancel rename"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </form>
    );
  }

  // Inside a browser tab the tab strip already names the file, so the title
  // bar is dropped and its actions (Print, Save...) join the page toolbar.
  const headerActions = (
    <>
          {!readOnly && (saveState === "error" || saveState === "dirty") ? (
            <span
              aria-live="polite"
              className={`px-1 text-xs ${
                saveState === "error" ? "text-red-300" : "text-yellow-300"
              }`}
            >
              {saveStatusText}
            </span>
          ) : null}
          {aiEditArtifact ? (
            <button
              type="button"
              onClick={() => setArtifactReviewOpen((open) => !open)}
              className="rounded-md border border-gray-800 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-600 hover:text-white"
              aria-pressed={artifactReviewOpen}
            >
              Ask AI to edit
            </button>
          ) : null}
          {!readOnly && serverHistoryCount > 0 && (
            <button
              type="button"
              onClick={() => void serverUndo()}
              disabled={loading || saveState === "saving"}
              className="rounded-md border border-gray-800 px-3 py-1.5 text-xs text-gray-400 transition-colors hover:border-gray-600 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              title={`${serverHistoryCount} saved version${serverHistoryCount !== 1 ? "s" : ""} available`}
            >
              Undo
            </button>
          )}
          {!readOnly && clusterSlug && documentSlug ? (
            <Link
              href={gardenDocumentHref(clusterSlug, {
                slug: documentSlug,
                type: "source-document",
              })}
              className="rounded-md border border-gray-800 px-3 py-1.5 text-xs text-gray-400 transition-colors hover:border-gray-600 hover:text-white"
            >
              Source note
            </Link>
          ) : null}
          {!readOnly ? (
            <button
              type="button"
              onClick={() => {
                void saveEditedPdfToServer();
              }}
              disabled={
                loading ||
                saveState === "saving" ||
                saveState === "saved" ||
                !pdfDocumentRef.current
              }
              className="rounded-md border border-gray-800 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-600 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              {saveState === "saving"
                ? "Saving"
                : saveState === "saved"
                  ? "Saved"
                  : "Save"}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => {
              void printEdited();
            }}
            disabled={
              loading ||
              exporting ||
              !pdfDocumentRef.current
            }
            className="rounded-md border border-gray-800 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-600 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            {exporting ? "Preparing" : "Print"}
          </button>
    </>
  );

  return (
    <main className="flex min-h-0 flex-1 flex-col" data-browser-pdf={embeddedInBrowser || undefined} aria-busy={opening}>
      <link rel="modulepreload" href={PDFJS_MODULE_URL} />
      <link rel="modulepreload" href={PDFJS_VIEWER_MODULE_URL} />
      <link rel="stylesheet" href={PDFJS_VIEWER_CSS_URL} />
      <style>{`
        :is(.annotationEditorLayer :is(.freeTextEditor,.inkEditor,.stampEditor,.highlightEditor,.signatureEditor),.textLayer) .editToolbar,
        .annotationEditorLayer .freeTextEditor,
        .annotationEditorLayer .inkEditor {
          --editor-toolbar-delete-image: url(/api/pdfjs/images/editor-toolbar-delete.svg);
          --editor-toolbar-highlight-image: url(/api/pdfjs/images/toolbarButton-editorHighlight.svg);
          --editor-toolbar-colorpicker-arrow-image: url(/api/pdfjs/images/toolbarButton-menuArrow.svg);
        }
        .annotationEditorLayer {
          --editorInk-editing-cursor: url(/api/pdfjs/images/cursor-editorInk.svg) 0 16, pointer;
          --editorFreeText-editing-cursor: url(/api/pdfjs/images/cursor-editorFreeText.svg) 0 16, text;
          --editorHighlight-editing-cursor: url(/api/pdfjs/images/cursor-editorTextHighlight.svg) 24 24, text;
          --editorFreeHighlight-editing-cursor: url(/api/pdfjs/images/cursor-editorFreeHighlight.svg) 1 18, pointer;
        }
      `}</style>

      {!framed && !embeddedInBrowser && <header className="breadboard-flower-navbar relative flex flex-wrap items-center justify-between gap-3 border-b border-gray-800 px-4 py-3">
        <NavbarFlowerWind showFlowers={showNavbarFlowers} />
        {embeddedInBrowser ? (
          <div className="relative z-10 flex min-w-0 items-center gap-1">
            {renderPdfTitle(<h1 className="truncate text-sm font-semibold text-white">{documentTitle}</h1>)}
          </div>
        ) : (
          <NavbarPath
            heading
            renderCurrentItem={renderPdfTitle}
            beforeLeave={readOnly ? undefined : saveEditedPdfToServer}
            onBack={hasHistory => {
              // A client transition keeps the background PDF save and retry queue alive.
              if (!readOnly) void saveEditedPdfToServer();
              startNavigationProgress();
              if (hasHistory) router.back();
              else router.push(clusterSlug ? `/gardens/${encodeURIComponent(clusterSlug)}` : "/terminal");
            }}
            items={[
              ...(clusterSlug ? [GARDENS, { label: clusterName || clusterSlug, href: `/gardens/${encodeURIComponent(clusterSlug)}` }] : []),
              { label: canEditTitle ? documentTitle : browserTitle || documentTitle, href: "" },
            ]}
          />
        )}
        <div className="relative z-10 flex flex-wrap items-center gap-2">
          {headerActions}
        </div>
      </header>}

      {aiEditArtifact && artifactReviewOpen ? (
        <div data-enter-submit-scope className="flex flex-wrap items-end gap-3 border-b border-gray-800 bg-gray-950 px-4 py-3">
          <label className="min-w-[18rem] flex-1 text-xs text-gray-400">
            Review for the AI
            <textarea
              value={artifactReview}
              onChange={(event) => setArtifactReview(event.target.value)}
              placeholder="Describe the text, layout, or annotations to change."
              rows={2}
              className="mt-1.5 w-full resize-y rounded-md border border-gray-700 bg-gray-900 px-3 py-2 text-sm text-white outline-none focus:border-gray-500"
            />
          </label>
          <button data-enter-submit
            type="button"
            onClick={() => void askAiToEditArtifact()}
            disabled={saveState === "saving"}
            className="rounded-md bg-emerald-700 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-600 disabled:opacity-40"
          >
            Send review
          </button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-800 bg-gray-900 px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setOutlineOpen((open) => !open)}
            disabled={loading}
            className={`rounded-md border px-3 py-1.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              outlineOpen
                ? "border-gray-600 bg-gray-800 text-white"
                : "border-gray-700 bg-gray-900 text-gray-300 hover:border-gray-500 hover:text-white"
            }`}
            aria-pressed={outlineOpen}
            aria-expanded={outlineOpen}
            aria-controls="pdf-document-outline"
          >
            Outline
          </button>
          <button
            type="button"
            onClick={() => {
              setToolsOpen((open) => !open);
              setPendingStamp(null);
            }}
            disabled={loading}
            title="Watermark, sign, number, rearrange or protect this PDF"
            className={`flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              toolsOpen
                ? "border-gray-600 bg-gray-800 text-white"
                : "border-gray-700 bg-gray-900 text-gray-300 hover:border-gray-500 hover:text-white"
            }`}
            aria-pressed={toolsOpen}
            aria-expanded={toolsOpen}
            aria-controls="pdf-tools-panel"
          >
            <svg
              className="h-3.5 w-3.5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={1.8}
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M11.42 15.17 17.25 21A2.652 2.652 0 0 0 21 17.25l-5.877-5.877M11.42 15.17l2.496-3.03c.317-.384.74-.626 1.208-.766M11.42 15.17l-4.655 5.653a2.548 2.548 0 1 1-3.586-3.586l6.837-5.63m5.108-.233c.55-.164 1.163-.188 1.743-.14a4.5 4.5 0 0 0 4.486-6.336l-3.276 3.277a3.004 3.004 0 0 1-2.25-2.25l3.276-3.276a4.5 4.5 0 0 0-6.336 4.486c.091 1.076-.071 2.264-.904 2.95l-.102.085m-1.745 1.437L5.909 7.5H4.5L2.25 3.75l1.5-1.5L7.5 4.5v1.409l4.26 4.26m-1.745 1.437 1.745-1.437m6.615 8.206L15.75 15.75M4.867 19.125h.008v.008h-.008v-.008Z"
              />
            </svg>
            Tools
          </button>
          <button
            type="button"
            onClick={() => setPinRequest((count) => count + 1)}
            disabled={loading}
            title="Pin a question to this page; drag the pin anywhere"
            className="flex items-center gap-1.5 rounded-md border border-gray-700 bg-gray-900 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 17v5M9 10.8V5h6v5.8l2.4 2.6c.4.4.1 1.1-.5 1.1H7.1c-.6 0-.9-.7-.5-1.1L9 10.8ZM8 2.5h8" />
            </svg>
            Pins
          </button>
          {fastRead && (
            <button
              type="button"
              onClick={() => void openFastRead()}
              disabled={loading || fastReadLoading}
              title="Speed-read this PDF one word at a time"
              className="flex items-center gap-1.5 rounded-md border border-gray-700 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              <svg
                className="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={1.8}
                aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M13 4 6 13h5l-1 7 7-9h-5z" />
              </svg>
              {fastReadLoading ? "Opening." : "Fast-read"}
            </button>
          )}
          <button
            type="button"
            onClick={goToPreviousPage}
            disabled={loading || pageNumber <= 1}
            className="rounded-md border border-gray-700 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            Previous
          </button>
          <div className="inline-flex shrink-0 items-baseline justify-center gap-1 whitespace-nowrap text-xs tabular-nums text-gray-500">
            {pageCount ? (
              <>
                <input
                  type="text"
                  inputMode="numeric"
                  enterKeyHint="go"
                  aria-label="Page number"
                  title={`Go to page (1–${pageCount}). Press Enter to open.`}
                  value={pageNumberDraft ?? String(pageNumber)}
                  disabled={loading}
                  onFocus={(event) => event.currentTarget.select()}
                  onChange={(event) => setPageNumberDraft(event.target.value)}
                  onBlur={() => setPageNumberDraft(null)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      goToPage(event.currentTarget.value);
                      event.currentTarget.blur();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      event.currentTarget.blur();
                    }
                  }}
                  style={{ width: `${Math.max(2, String(pageCount).length) + 1}ch` }}
                  className="h-6 min-w-0 shrink-0 rounded-none border-0 border-b border-gray-700 bg-transparent px-0 py-0 text-center text-xs text-gray-200 outline-none transition-colors hover:border-gray-500 focus:border-gray-500 disabled:cursor-not-allowed disabled:opacity-40"
                />
                <span>/ {pageCount}</span>
              </>
            ) : "— / —"}
          </div>
          <button
            type="button"
            onClick={goToNextPage}
            disabled={loading || pageNumber >= pageCount}
            className="rounded-md border border-gray-700 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            Next
          </button>
          <button
            type="button"
            onClick={zoomOut}
            disabled={loading}
            className="h-8 w-8 rounded-md border border-gray-700 text-sm text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="Zoom out"
          >
            -
          </button>
          <span className="w-14 text-center text-xs text-gray-500">{scaleLabel}</span>
          <button
            type="button"
            onClick={zoomIn}
            disabled={loading}
            className="h-8 w-8 rounded-md border border-gray-700 text-sm text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            onClick={rotatePages}
            disabled={loading}
            className="h-8 w-8 rounded-md border border-gray-700 text-sm text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            aria-label="Turn pages"
            title="Turn pages a quarter clockwise"
          >
            ↻
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {toolbarActions}
          {embeddedInBrowser && headerActions}
          <button
            type="button"
            onClick={downloadEdited}
            disabled={
              loading ||
              exporting ||
              saveState === "saving" ||
              !pdfDocumentRef.current
            }
            className="rounded-md border border-gray-700 px-3 py-1.5 text-xs text-gray-300 transition-colors hover:border-gray-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            {exporting ? "Preparing" : readOnly ? "Download PDF" : "Save PDF"}
          </button>
          {!readOnly ? (
            <div className="flex rounded-md border border-gray-800 bg-gray-950 p-0.5">
              {(["select", "highlight", "text", "draw"] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => setEditorMode(item)}
                  disabled={loading}
                  aria-pressed={mode === item}
                  className={`rounded px-2.5 py-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                    mode === item
                      ? "bg-gray-800 text-white shadow-sm"
                      : "text-gray-400 hover:bg-gray-900 hover:text-gray-200"
                  }`}
                >
                  {item === "select"
                    ? "Select"
                    : item === "highlight"
                      ? "Highlight"
                      : item === "text"
                        ? "Text"
                        : "Draw"}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <section className="relative flex min-h-0 flex-1 bg-gray-900">
        {error && (
          <div role="alert" className="absolute left-1/2 top-4 z-20 max-w-xl -translate-x-1/2 rounded-md border border-red-900 bg-red-950 px-4 py-3 text-sm text-red-200 shadow-lg">
            {error}
            {openFailed && <button type="button" className="ml-3 underline" onClick={() => setLoadAttempt(attempt => attempt + 1)}>Retry</button>}
          </div>
        )}
        {outlineOpen && (
        <aside
          id="pdf-document-outline"
          className="hidden w-64 shrink-0 border-r border-gray-800 bg-gray-950 text-gray-100 shadow-inner md:flex md:min-h-0 md:flex-col"
        >
          <div className="flex h-11 shrink-0 items-center gap-2 border-b border-gray-700/60 px-4">
            <svg
              className="h-4 w-4 text-gray-200"
              viewBox="0 0 20 20"
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M4 4h4v4H4V4Zm8 0h4v4h-4V4ZM4 12h4v4H4v-4Zm8 0h4v4h-4v-4Z" />
            </svg>
            <span className="truncate text-sm font-medium">Document outline</span>
            <button
              type="button"
              onClick={() => setOutlineOpen(false)}
              className="ml-auto flex h-7 w-7 items-center justify-center rounded text-gray-300 transition-colors hover:bg-gray-700 hover:text-white"
              aria-label="Close document outline"
              title="Close document outline"
            >
              <svg
                className="h-3.5 w-3.5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto overscroll-contain px-2 py-3">
            {opening ? null : outlineLoading ? (
              <div className="flex items-center gap-2 px-2 text-xs text-gray-300">
                <Spinner className="h-3.5 w-3.5" />
                Loading outline
              </div>
            ) : outline.length > 0 ? (
              <ul className="space-y-0.5">
                {outline.map((item, index) => (
                  <OutlineItem
                    key={outlineItemKey(item, [index])}
                    item={item}
                    indexPath={[index]}
                    collapsedKeys={collapsedOutlineKeys}
                    onToggle={toggleOutlineItem}
                    onNavigate={goToOutlineItem}
                  />
                ))}
              </ul>
            ) : (
              <p className="px-2 text-xs leading-5 text-gray-300">
                No document outline was found for this PDF.
              </p>
            )}
          </div>
        </aside>
        )}
        <div className="relative min-w-0 flex-1">
          <div
            id="viewerContainer"
            ref={containerRef}
            onClickCapture={placeStampAtClick}
            className={`absolute inset-0 overflow-auto bg-gray-900 [--page-border:1px_solid_#c7d8cc] [--page-margin:12px_auto_4px] [--pdfViewer-padding-bottom:24px] ${
              pendingStamp ? "cursor-crosshair" : ""
            }`}
          >
            <div ref={viewerRef} className="pdfViewer" />
          </div>
          {(pendingStamp || toolRunning) && (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center">
              <span className="pointer-events-auto flex items-center gap-2 rounded-full border border-gray-700 bg-gray-950/95 px-4 py-2 text-xs text-gray-200 shadow-lg">
                {toolRunning ? (
                  <>
                    <Spinner className="h-3.5 w-3.5" />
                    Applying to the PDF
                  </>
                ) : (
                  <>
                    Click the page where the signature should go
                    <button
                      type="button"
                      onClick={() => setPendingStamp(null)}
                      className="rounded border border-gray-700 px-2 py-0.5 text-[11px] text-gray-400 transition-colors hover:border-gray-500 hover:text-white"
                    >
                      Cancel
                    </button>
                  </>
                )}
              </span>
            </div>
          )}
        </div>

        <Suspense fallback={null}>
          {toolsOpen && (
            <div id="pdf-tools-panel" className="flex min-h-0">
              <PdfToolsPanel
                pageCount={pageCount}
                readOnly={readOnly}
                fileName={editedFileName}
                getBytes={currentPdfBytes}
                applyBytes={applyToolBytes}
                downloadBytes={downloadToolBytes}
                startPlacement={setPendingStamp}
                placementArmed={Boolean(pendingStamp)}
                onCancelPlacement={() => setPendingStamp(null)}
                onError={setError}
                onClose={() => {
                  setToolsOpen(false);
                  setPendingStamp(null);
                }}
              />
            </div>
          )}
        </Suspense>
        <Suspense fallback={null}>
          {(!framed || onAskInChat) && (!embeddedInBrowser || pageReady) && <PdfAssistant
            onAskInChat={onAskInChat}
            key={identity}
            documentKey={pdfAssistantDocumentKey(identity)}
            gardenSlug={assistantGardenSlug || clusterSlug || undefined}
            sourceUrl={identity}
            title={documentTitle}
            fileName={editedFileName}
            pageNumber={pageNumber}
            pageCount={pageCount}
            loading={loading}
            selectionEnabled={mode === "select" && !pendingStamp}
            containerRef={containerRef}
            pdfDocumentRef={pdfDocumentRef}
            getBytes={currentPdfBytes}
            temporary={temporary}
            pinRequest={pinRequest}
          />}
        </Suspense>
      </section>

      <Suspense fallback={null}>
        {fastReadNote && (
          <FastReadReader
            title={fastReadNote.title}
            content={fastReadNote.content}
            onClose={() => setFastReadNote(null)}
          />
        )}
        {printPreviewBytes && pdfjsRef.current && (
          <PdfPrintPreview
            bytes={printPreviewBytes}
            title={documentTitle}
            pdfjs={pdfjsRef.current}
            onPrint={() => printBytes(printPreviewBytes)}
            onClose={() => setPrintPreviewBytes(null)}
            returnFocusTo={printReturnFocusRef.current}
          />
        )}
      </Suspense>
    </main>
  );
}
