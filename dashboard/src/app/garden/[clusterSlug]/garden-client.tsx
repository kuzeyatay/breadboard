'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useGardenTitle } from '@/app/components/use-garden-title';
import GardenAssistantSwitch from '@/app/components/hermes/garden-assistant-switch';
import { Toaster, useToast } from '@/app/components/toast';
import { quartzUrlFromBase, quartzUrlWithAppTheme } from '@/lib/quartz-url';
import { normalizeDocumentPath } from '@/lib/garden-document-path';
import { requestGardenDocumentWrite } from '@/lib/garden-document-request';
import { exportFolderPdf, type FolderPdfExportMessage } from '@/lib/folder-pdf-export-client';
import {
  quartzAssistantSelectionRequest,
  quartzInlineAnswerStopRequest,
  type QuartzAssistantSelectionRequest,
  type QuartzInlineAnswerStopRequest,
  type QuartzInlineAnswerUpdate,
} from '@/lib/quartz-assistant-selection';
import {
  quartzTopologyInvestigationRequest,
  type QuartzTopologyInvestigationRequest,
} from '@/lib/quartz-topology-investigation';
import { useCanonicalQuartzDocument } from '../use-canonical-quartz-document';
import { useCanonicalGardenFolders } from '../use-canonical-garden-folders';
import { useQuartzViewLease } from '../use-quartz-view-lease';
import { useQuartzReaderLayout } from '../use-quartz-reader-layout';
import { useQuartzNavigationProgress } from '../use-quartz-navigation-progress';
import GardenDocumentEditorBridge from '../garden-document-editor-bridge';
import GardenFilesBridge from '../garden-files-bridge';
import { GardenPdfProvider } from '../garden-pdf-view';
import GardenMarkdownArtifacts from '../garden-markdown-artifacts';

interface Props {
  readerOwner?: number;
  clusterSlug: string;
  clusterName: string;
  /**
   * Server-resolved Quartz base URL. The client bundle only knows the
   * build-time NEXT_PUBLIC_QUARTZ_URL, which is not the port Runtime V2 gave
   * Quartz on this launch, so the Server Component must pass the live value.
   */
  quartzBaseUrl: string;
  /** View lease already held by the Server Component; null if it could not lease Quartz. */
  quartzViewId?: string | null;
  note?: string;
  initialChatOpen?: boolean;
  trackPublicView?: boolean;
}

interface ActiveMarkdown {
  cluster: string;
  slug: string;
  title?: string;
  content?: string;
  loading?: boolean;
}

interface QuartzMessage {
  action?: string;
  type?: string;
  snapshot?: boolean;
  open?: boolean;
  slug?: string;
  title?: string;
  body?: string;
  tags?: unknown[];
  path?: string;
  flagColor?: string;
  content?: string;
  fileName?: string;
  mimeType?: string;
  dataUrl?: string;
  file?: File;
  url?: string;
  cluster?: string;
  toFolder?: string;
  folder?: string;
  requestId?: string;
  clusterSlug?: string;
  folderTitle?: string;
  documents?: FolderPdfExportMessage['documents'];
  images?: Array<{
    fileName?: string;
    mimeType?: string;
    dataUrl?: string;
  }>;
}

function decodeQuartzSlug(slug: string): string {
  try {
    return decodeURIComponent(slug);
  } catch {
    return slug;
  }
}

function noteSlugFromQuartzSlug(slug: string, fallbackClusterSlug: string): string {
  const decoded = decodeQuartzSlug(slug);
  const segments = decoded
    .replace(/^\/+|\/+$/g, '')
    .trim()
    .split('/')
    .filter(Boolean);
  if (segments[0] === 'garden' && segments[1] === fallbackClusterSlug) {
    return segments.slice(2).join('/');
  }
  if (segments[0] === fallbackClusterSlug && segments.length > 1) {
    return segments.slice(1).join('/');
  }
  return segments.join('/');
}

function clusterFromQuartzSlug(slug: string, fallbackClusterSlug: string): string {
  const decoded = decodeQuartzSlug(slug).replace(/^\/+|\/+$/g, '');
  const parts = decoded.split('/').filter(Boolean);
  if (parts[0] === 'garden' && parts[1]) return parts[1];
  if (parts[0] === fallbackClusterSlug) return fallbackClusterSlug;
  if (parts.length === 1) return fallbackClusterSlug;
  return parts[0] || '';
}

function isMarkdownDocumentSlug(slug: string, clusterSlug: string): boolean {
  const clean = slug
    .replace(/^\/+|\/+$/g, '')
    .trim()
    .toLowerCase();
  return !clean.startsWith('tags/') && normalizeDocumentPath(clusterSlug, slug) !== null;
}

function quartzUrlWithRefresh(baseUrl: string, ...segments: string[]): string {
  const url = new URL(quartzUrlWithAppTheme(quartzUrlFromBase(baseUrl, ...segments)));
  url.searchParams.set('refresh', Date.now().toString());
  return url.toString();
}

// Assigning `iframe.src` navigates the frame *and* stacks an entry on the
// top-level session history, so every folder edit costs the user another press
// of Back before they can leave the garden. `location.replace` is allowed
// cross-origin and reloads the frame in place instead.
function replaceQuartzLocation(iframe: HTMLIFrameElement | null, url: string): void {
  if (!iframe) return;
  try {
    const frameWindow = iframe.contentWindow;
    if (frameWindow) {
      frameWindow.location.replace(url);
      return;
    }
  } catch {
    // A frame we cannot reach still needs reloading; fall through.
  }
  iframe.src = url;
}

export default function GardenClient({
  readerOwner,
  clusterSlug,
  clusterName,
  quartzBaseUrl,
  quartzViewId = null,
  note,
  initialChatOpen = false,
  trackPublicView = false,
}: Props) {
  useGardenTitle(clusterSlug, clusterName);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  useQuartzNavigationProgress(iframeRef, quartzBaseUrl);
  const { toasts, dismissToast } = useToast();
  const quartzDocumentReadyRef = useRef(false);
  const quartzLastMessageAtRef = useRef(0);
  const quartzRetryTimerRef = useRef<number | null>(null);
  const quartzLease = useQuartzViewLease(true, quartzViewId);
  const [activeCluster, setActiveCluster] = useState(clusterSlug);
  const [activeMarkdown, setActiveMarkdown] = useState<ActiveMarkdown | null>(() =>
    note && isMarkdownDocumentSlug(note, clusterSlug)
      ? { cluster: clusterSlug, slug: note, loading: true } : null,
  );
  // The page on screen names the Assistant's history: a Garden file over it, else the Quartz note ('' = garden home).
  const [pageSlug, setPageSlug] = useState(() => note && note !== 'index' ? note : '');
  const [openFileId, setOpenFileId] = useState<string | null>(null);
  const [assistantSelection, setAssistantSelection] = useState<QuartzAssistantSelectionRequest | null>(null);
  const [topologyInvestigation, setTopologyInvestigation] =
    useState<QuartzTopologyInvestigationRequest | null>(null);
  const [assistantInlineStop, setAssistantInlineStop] = useState<QuartzInlineAnswerStopRequest | null>(null);
  const [markdownEditorOpen, setMarkdownEditorOpen] = useState(false);
  const quartzOrigin = useMemo(() => {
    try {
      return new URL(quartzBaseUrl).origin;
    } catch {
      return '';
    }
  }, [quartzBaseUrl]);
  const { readerLayoutStyle, setAssistantWidth } = useQuartzReaderLayout(iframeRef, quartzOrigin);

  function postInlineAnswer(update: QuartzInlineAnswerUpdate) {
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'second-brain:assistant-inline-answer', ...update },
      quartzOrigin || '*',
    );
  }

  useEffect(() => {
    if (!trackPublicView) return;

    fetch(`/api/clusters/${encodeURIComponent(clusterSlug)}/view`, {
      method: 'POST',
    }).catch(() => {
      // Popularity is best-effort and should not interrupt reading.
    });
  }, [clusterSlug, trackPublicView]);

  useEffect(() => {
    const writes = new AbortController();
    const revisions = new Map<string, string>();
    function handleMessage(event: MessageEvent) {
      const data = event.data as QuartzMessage;
      if (!data || !data.type) return;
      const fromQuartz =
        event.source === iframeRef.current?.contentWindow &&
        (!quartzOrigin || event.origin === quartzOrigin);
      if (fromQuartz) {
        quartzDocumentReadyRef.current = true;
        quartzLastMessageAtRef.current = Date.now();
        if (quartzRetryTimerRef.current !== null) {
          window.clearTimeout(quartzRetryTimerRef.current);
          quartzRetryTimerRef.current = null;
        }
      }
      if (data.type === 'breadboard:thought-topology-request') {
        if (event.source !== iframeRef.current?.contentWindow) return;
        if (!quartzOrigin || event.origin !== quartzOrigin) return;
        if (typeof data.requestId !== 'string' || data.requestId.length > 128 || data.clusterSlug !== clusterSlug)
          return;
        const requestId = data.requestId;
        void fetch(`/api/thought-topology?clusterSlug=${encodeURIComponent(clusterSlug)}`, {
          method: data.action === 'retry' ? 'POST' : 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        })
          .then(async (response) => {
            const payload = await response.json().catch(() => ({ enabled: false, mode: 'links' }));
            iframeRef.current?.contentWindow?.postMessage(
              {
                type: 'breadboard:thought-topology-response',
                requestId,
                ok: response.ok,
                payload,
              },
              quartzOrigin,
            );
          })
          .catch(() => {
            iframeRef.current?.contentWindow?.postMessage(
              {
                type: 'breadboard:thought-topology-response',
                requestId,
                ok: false,
                payload: { enabled: false, mode: 'links' },
              },
              quartzOrigin,
            );
          });
        return;
      }
      if (quartzOrigin && event.origin !== quartzOrigin && event.source !== iframeRef.current?.contentWindow) {
        return;
      }

      if (data.type === 'second-brain:markdown-editor-state') {
        if (event.source !== iframeRef.current?.contentWindow) return;
        setMarkdownEditorOpen(data.open === true);
        return;
      }

      if (data.type === 'second-brain:quartz-ready') return;

      const selectionRequest = quartzAssistantSelectionRequest(data);
      if (selectionRequest) {
        if (event.source !== iframeRef.current?.contentWindow) return;
        setAssistantSelection(selectionRequest);
        return;
      }

      const investigationRequest = quartzTopologyInvestigationRequest(data);
      if (investigationRequest) {
        if (event.source !== iframeRef.current?.contentWindow) return;
        if (!quartzOrigin || event.origin !== quartzOrigin) return;
        if (investigationRequest.clusterSlug !== clusterSlug) return;
        setActiveCluster(investigationRequest.clusterSlug);
        setTopologyInvestigation(investigationRequest);
        return;
      }

      const stopRequest = quartzInlineAnswerStopRequest(data);
      if (stopRequest) {
        if (event.source !== iframeRef.current?.contentWindow) return;
        setAssistantInlineStop(stopRequest);
        return;
      }

      if (data.type === 'second-brain:navigate' && data.slug) {
        if (!fromQuartz) return;
        if (data.snapshot !== true) setMarkdownEditorOpen(false);
        const cluster = clusterFromQuartzSlug(data.slug, clusterSlug);
        const slug = noteSlugFromQuartzSlug(data.slug, cluster);
        const nextActiveCluster = cluster || clusterSlug;
        const isMarkdownDocument = isMarkdownDocumentSlug(slug, nextActiveCluster);
        // The frame navigates independently of Next. Keep a reloadable parent
        // URL without adding another history entry or reloading the frame.
        const readerUrl = new URL(window.location.href);
        readerUrl.pathname = `/garden/${encodeURIComponent(nextActiveCluster)}`;
        if (slug && slug !== 'index') readerUrl.searchParams.set('note', slug);
        else readerUrl.searchParams.delete('note');
        if (readerUrl.href !== window.location.href) {
          readerUrl.hash = '';
          window.history.replaceState(window.history.state, '', readerUrl);
        }
        setPageSlug(slug && slug !== 'index' ? slug : '');
        if (cluster) {
          setActiveCluster(cluster);
          window.dispatchEvent(new CustomEvent('sb:active-cluster', { detail: { cluster } }));
        }
        setActiveMarkdown(current => {
          if (!isMarkdownDocument) return null;
          // Replayed navigation must retain the canonical content already loaded.
          if (current?.cluster === nextActiveCluster && current.slug === slug) return current;
          return { cluster: nextActiveCluster, slug, title: data.title, loading: true };
        });
        window.dispatchEvent(
          new CustomEvent('sb:active-note', {
            detail: {
              cluster: nextActiveCluster,
              slug,
              isMarkdownDocument,
            },
          }),
        );
        return;
      }

      if (
        data.type === 'second-brain:move-note' ||
        data.type === 'second-brain:create-folder' ||
        data.type === 'second-brain:delete-folder'
      ) {
        const postToQuartz = (message: object) => {
          iframeRef.current?.contentWindow?.postMessage(message, quartzOrigin || '*');
        };
        const folderCluster = (typeof data.cluster === 'string' && data.cluster) || clusterSlug;
        const reloadGarden = () => {
          window.setTimeout(() => {
            replaceQuartzLocation(iframeRef.current, quartzUrlWithRefresh(quartzBaseUrl, folderCluster));
          }, 700);
        };

        if (data.type === 'second-brain:delete-folder') {
          const folder = typeof data.folder === 'string' ? data.folder : '';
          if (!folder) return;
          fetch('/api/folders', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clusterSlug: folderCluster, folder }),
          })
            .then(async (response) => {
              const responseBody = await response.json().catch(() => ({}));
              const ok = response.ok && responseBody.success;
              postToQuartz({
                type: 'second-brain:delete-folder-result',
                folder,
                ok,
                error: responseBody.error,
              });
              if (ok) reloadGarden();
            })
            .catch(() => {
              postToQuartz({
                type: 'second-brain:delete-folder-result',
                folder,
                ok: false,
                error: 'Could not delete folder',
              });
            });
          return;
        }

        if (data.type === 'second-brain:move-note') {
          // The shared folder hook persists moves and refreshes the live tree.
          return;
        }

        const folder = typeof data.folder === 'string' ? data.folder : '';
        if (!folder) return;
        fetch('/api/folders', {
          method: 'POST',
          signal: AbortSignal.timeout(15_000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clusterSlug: folderCluster, folder }),
        })
          .then(async (response) => {
            const body = await response.json().catch(() => ({}));
            const ok = response.ok && body.success;
            postToQuartz({
              type: 'second-brain:create-folder-result',
              cluster: folderCluster,
              folder,
              normalizedFolder: body.folder,
              ok,
              error: body.error,
              retryable: body.retryable === true,
              retryAfterMs: body.retryAfterMs,
            });
          })
          .catch(() => {
            postToQuartz({
              type: 'second-brain:create-folder-result',
              cluster: folderCluster,
              folder,
              ok: false,
              error: 'Could not confirm folder creation. Try again; an existing folder will be reused.',
            });
          });
        return;
      }

      if (data.type === 'second-brain:export-folder-pdf') {
        void exportFolderPdf(data, clusterSlug).then((result) => {
          iframeRef.current?.contentWindow?.postMessage(result, quartzOrigin || '*');
        });
        return;
      }

      if (!data.slug) return;

      const documentSlug = data.slug;
      const effectiveCluster = clusterFromQuartzSlug(documentSlug, clusterSlug) || clusterSlug;
      const slug = noteSlugFromQuartzSlug(documentSlug, effectiveCluster);
      const postToQuartz = (message: object) => {
        iframeRef.current?.contentWindow?.postMessage(message, quartzOrigin || '*');
      };

      if (data.type === 'second-brain:set-flag-color') {
        const flagColor = typeof data.flagColor === 'string' ? data.flagColor : '';

        fetch(`/api/documents/${encodeURIComponent(slug)}?clusterSlug=${encodeURIComponent(effectiveCluster)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ flagColor }),
        })
          .then((response) => {
            const ok = response.ok;
            postToQuartz({
              type: 'second-brain:flag-color-result',
              slug: data.slug,
              ok,
            });
            if (ok) {
              window.setTimeout(() => {
                iframeRef.current?.contentWindow?.location.reload();
              }, 900);
            }
          })
          .catch(() => {
            postToQuartz({
              type: 'second-brain:flag-color-result',
              slug: data.slug,
              ok: false,
            });
          });
      }

      if (data.type === 'second-brain:get-markdown') {
        fetch(`/api/documents/${encodeURIComponent(slug)}?clusterSlug=${encodeURIComponent(effectiveCluster)}`)
          .then(async (response) => {
            const body = await response.json().catch(() => ({}));
            if (response.ok && typeof body.revision === 'string') revisions.set(documentSlug, body.revision);
            postToQuartz({
              type: 'second-brain:markdown-content-result',
              slug: data.slug,
              ok: response.ok && body.success,
              content: typeof body.content === 'string' ? body.content : '',
              title: typeof body.title === 'string' ? body.title : '',
              tags: Array.isArray(body.tags) ? body.tags : [],
              body: typeof body.body === 'string' ? body.body : '',
              error: body.error,
            });
          })
          .catch(() => {
            postToQuartz({
              type: 'second-brain:markdown-content-result',
              slug: data.slug,
              ok: false,
              error: 'Could not open markdown',
            });
          });
      }

      if (data.type === 'second-brain:save-markdown') {
        // The Quartz editor now sends title/tags/body separately so hidden
        // frontmatter (date, knowledge_type, …) is preserved. Fall back to the
        // legacy full-content payload if an older editor build sends it.
        const patch: Record<string, unknown> =
          typeof data.body === 'string' || typeof data.title === 'string' || Array.isArray(data.tags)
            ? {
                ...(typeof data.title === 'string' ? { title: data.title } : {}),
                ...(Array.isArray(data.tags)
                  ? {
                      tags: data.tags.filter((tag: unknown) => typeof tag === 'string'),
                    }
                  : {}),
                ...(typeof data.body === 'string' ? { body: data.body } : {}),
              }
            : { content: typeof data.content === 'string' ? data.content : '' };

        patch.baseRevision = revisions.get(documentSlug);
        requestGardenDocumentWrite(`/api/documents/${encodeURIComponent(slug)}?clusterSlug=${encodeURIComponent(effectiveCluster)}`, {
          method: 'PATCH',
          signal: writes.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch),
        })
          .then(async (response) => {
            const body = await response.json().catch(() => ({}));
            const ok = response.ok && body.success;
            if (ok && typeof body.revision === 'string') revisions.set(documentSlug, body.revision);
            postToQuartz({
              type: 'second-brain:markdown-save-result',
              slug: data.slug,
              ok,
              error: body.error,
            });
            if (ok) {
              window.dispatchEvent(new CustomEvent('sb:markdown-updated', {
                detail: { cluster: effectiveCluster, slug },
              }));
            }
          })
          .catch(() => {
            postToQuartz({
              type: 'second-brain:markdown-save-result',
              slug: data.slug,
              ok: false,
              error: 'Could not save markdown',
            });
          });
      }

      if (data.type === 'second-brain:upload-markdown-image' || data.type === 'second-brain:upload-markdown-images') {
        fetch('/api/markdown-images', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clusterSlug: effectiveCluster,
            noteSlug: slug,
            fileName: data.fileName,
            mimeType: data.mimeType,
            dataUrl: data.dataUrl,
            images: data.images,
          }),
        })
          .then(async (response) => {
            const body = await response.json().catch(() => ({}));
            postToQuartz({
              type: 'second-brain:markdown-image-result',
              slug: data.slug,
              ok: response.ok && body.success,
              markdown: typeof body.markdown === 'string' ? body.markdown : '',
              count: typeof body.count === 'number' ? body.count : undefined,
              error: body.error,
            });
          })
          .catch(() => {
            postToQuartz({
              type: 'second-brain:markdown-image-result',
              slug: data.slug,
              ok: false,
              error: 'Could not add image',
            });
          });
      }

      // Video uploads stream as a raw body so a large file is never turned into
      // a data URL (the image path) or buffered as a multipart part. The File
      // itself crosses the frame boundary by structured clone, so no copy of
      // the bytes is made on the way here either.
      if (data.type === 'second-brain:upload-markdown-video') {
        const file = data.file;
        if (!(file instanceof File)) {
          postToQuartz({
            type: 'second-brain:markdown-video-result',
            slug: data.slug,
            ok: false,
            error: 'Could not read that video file',
          });
          return;
        }

        const uploadUrl =
          `/api/markdown-videos?clusterSlug=${encodeURIComponent(effectiveCluster)}` +
          `&noteSlug=${encodeURIComponent(slug)}` +
          `&fileName=${encodeURIComponent(file.name)}`;

        const request = new XMLHttpRequest();
        request.open('POST', uploadUrl);
        request.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
        request.upload.addEventListener('progress', (event) => {
          if (!event.lengthComputable) return;
          postToQuartz({
            type: 'second-brain:markdown-video-progress',
            slug: data.slug,
            percent: Math.round((event.loaded / event.total) * 100),
          });
        });
        request.addEventListener('load', () => {
          let body: { markdown?: string; error?: string } = {};
          try {
            body = JSON.parse(request.responseText);
          } catch {
            // A non-JSON response is reported as a generic failure below.
          }
          postToQuartz({
            type: 'second-brain:markdown-video-result',
            slug: data.slug,
            ok: request.status >= 200 && request.status < 300 && Boolean(body.markdown),
            markdown: body.markdown ?? '',
            error: body.error ?? 'Could not add video',
          });
        });
        request.addEventListener('error', () => {
          postToQuartz({
            type: 'second-brain:markdown-video-result',
            slug: data.slug,
            ok: false,
            error: 'Could not add video',
          });
        });
        request.send(file);
        return;
      }

      if (data.type === 'second-brain:add-markdown-youtube') {
        fetch('/api/markdown-videos', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clusterSlug: effectiveCluster,
            noteSlug: slug,
            youtubeUrl: typeof data.url === 'string' ? data.url : '',
          }),
        })
          .then(async (response) => {
            const body = await response.json().catch(() => ({}));
            postToQuartz({
              type: 'second-brain:markdown-video-result',
              slug: data.slug,
              ok: response.ok && body.success,
              markdown: typeof body.markdown === 'string' ? body.markdown : '',
              error: body.error ?? 'Could not add video',
            });
          })
          .catch(() => {
            postToQuartz({
              type: 'second-brain:markdown-video-result',
              slug: data.slug,
              ok: false,
              error: 'Could not add video',
            });
          });
        return;
      }

      if (data.type === 'second-brain:delete-markdown') {
        requestGardenDocumentWrite(`/api/documents/${encodeURIComponent(slug)}?clusterSlug=${encodeURIComponent(effectiveCluster)}`, {
          method: 'DELETE',
          signal: writes.signal,
        })
          .then(async (response) => {
            const body = await response.json().catch(() => ({}));
            const ok = response.ok && body.success;
            postToQuartz({
              type: 'second-brain:markdown-delete-result',
              slug: data.slug,
              ok,
              error: body.error,
            });
            if (ok) {
              window.setTimeout(() => {
                replaceQuartzLocation(iframeRef.current, quartzUrlWithRefresh(quartzBaseUrl, effectiveCluster));
              }, 700);
            }
          })
          .catch(() => {
            postToQuartz({
              type: 'second-brain:markdown-delete-result',
              slug: data.slug,
              ok: false,
              error: 'Could not delete markdown',
            });
          });
      }
    }

    window.addEventListener('message', handleMessage);
    return () => {
      writes.abort();
      window.removeEventListener('message', handleMessage);
      if (quartzRetryTimerRef.current !== null) {
        window.clearTimeout(quartzRetryTimerRef.current);
        quartzRetryTimerRef.current = null;
      }
    };
  }, [clusterSlug, quartzOrigin, quartzBaseUrl]);

  function handleQuartzLoad() {
    setMarkdownEditorOpen(false);
    const loadedAt = Date.now();
    // Quartz can announce navigation just before the iframe's load event.
    // Preserve that signal for this document, but not one from an older page.
    quartzDocumentReadyRef.current = quartzLastMessageAtRef.current >= loadedAt - 1_500;
    if (quartzRetryTimerRef.current !== null) {
      window.clearTimeout(quartzRetryTimerRef.current);
    }
    const loadedSource = iframeRef.current?.src;
    quartzRetryTimerRef.current = window.setTimeout(() => {
      quartzRetryTimerRef.current = null;
      const iframe = iframeRef.current;
      if (!iframe || quartzDocumentReadyRef.current || iframe.src !== loadedSource) return;

      // Quartz's static server can briefly return its "garden is being
      // prepared" 404 while a publication swaps in. That document sends no
      // bridge messages, unlike every real Quartz page. Reload until the
      // requested page publishes instead of leaving the iframe on that 404.
      replaceQuartzLocation(
        iframe,
        note
          ? quartzUrlWithRefresh(quartzBaseUrl, clusterSlug, ...note.split('/').filter(Boolean))
          : quartzUrlWithRefresh(quartzBaseUrl, clusterSlug),
      );
    }, 2_500);
  }

  const canonicalReader = useCanonicalQuartzDocument(iframeRef, quartzOrigin, activeMarkdown, setActiveMarkdown, quartzLease.ready);
  useCanonicalGardenFolders(iframeRef, quartzOrigin, clusterSlug);


  return (
    <div
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-gray-950 lg:pr-[var(--garden-assistant-space)]"
      style={readerLayoutStyle}
    >
      {quartzLease.ready && canonicalReader.error ? <p role="alert" className="absolute left-3 top-3 z-20 rounded-lg border border-[var(--line)] bg-[var(--paper-surface)] px-3 py-2 text-sm text-[var(--danger)]">{canonicalReader.error}<button type="button" className="ml-2 underline" onClick={() => void canonicalReader.retry()}>Retry</button></p> : null}
      {quartzLease.failed && (
        <div className="absolute left-3 top-3 z-10 flex items-center gap-3 rounded-lg border border-[var(--line)] bg-[var(--paper-surface)] px-3 py-2 text-sm" role="alert">
          <span>Garden did not respond</span>
          <button type="button" className="underline disabled:opacity-50" disabled={quartzLease.retrying}
            onClick={async () => {
              if (!await quartzLease.retry()) return;
              replaceQuartzLocation(iframeRef.current, note
                ? quartzUrlWithRefresh(quartzBaseUrl, clusterSlug, ...note.split('/').filter(Boolean))
                : quartzUrlWithRefresh(quartzBaseUrl, clusterSlug));
            }}>{quartzLease.retrying ? 'Retrying.' : 'Retry'}</button>
        </div>
      )}

      <iframe
        data-quartz-reader
        ref={iframeRef}
        src={
          quartzLease.ready
            ? note
              ? quartzUrlWithAppTheme(quartzUrlFromBase(quartzBaseUrl, clusterSlug, ...note.split('/').filter(Boolean)))
              : quartzUrlWithAppTheme(quartzUrlFromBase(quartzBaseUrl, clusterSlug))
            : undefined
        }
        className="h-full min-w-0 flex-1 border-0 bg-gray-950"
        title={`${clusterName} garden`}
        onLoad={handleQuartzLoad}
      />

      <GardenPdfProvider>
      <GardenAssistantSwitch
        activeClusterSlug={activeCluster}
        activeClusterName={activeCluster === clusterSlug ? clusterName : activeCluster}
        activeMarkdown={activeMarkdown}
        selectedTextRequest={assistantSelection}
        topologyInvestigationRequest={topologyInvestigation}
        inlineAnswerStopRequest={assistantInlineStop}
        onInlineAnswerUpdate={postInlineAnswer}
        initialOpen={initialChatOpen}
        launcherHidden={markdownEditorOpen}
        onPanelWidthChange={setAssistantWidth}
        quartzIframeRef={iframeRef}
        quartzOrigin={quartzOrigin}
        pageKey={openFileId ? `file:${openFileId}` : pageSlug}
      />

      <Toaster toasts={toasts} onDismiss={dismissToast} />
      <GardenDocumentEditorBridge iframeRef={iframeRef} quartzOrigin={quartzOrigin} />
      <GardenFilesBridge key={readerOwner && readerOwner + "/" + clusterSlug} readerOwner={readerOwner} iframeRef={iframeRef} quartzOrigin={quartzOrigin} initialCluster={clusterSlug} onSelectCluster={setActiveCluster} onSelectDocument={setActiveMarkdown} onSelectFile={setOpenFileId} onAsk={setAssistantSelection} />
      </GardenPdfProvider>
      <GardenMarkdownArtifacts iframeRef={iframeRef} quartzOrigin={quartzOrigin} />
    </div>
  );
}
