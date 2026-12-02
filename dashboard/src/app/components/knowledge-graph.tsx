'use client';

import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import Link from 'next/link';
import { RefreshCw } from 'lucide-react';
import LinkContextMenu from './link-context-menu';
import RailDivider from './hermes/rail-divider';
import ThoughtTopologyLoadingDots from './thought-topology-loading-dots';
import { useLoadingTextReveal } from './loading-text-reveal';
import { useRailResize } from './hermes/use-rail-resize';
import { useQuartzViewLease } from '@/app/garden/use-quartz-view-lease';
import {
  APP_THEME_CHANGE_EVENT,
  getStoredAppTheme,
  isAppTheme,
  type AppTheme,
} from '@/lib/app-theme';

// The map itself is drawn by the Quartz preview; this panel needs only counts.
interface GraphResponse {
  revision: string;
  nodeCount: number;
  stats: {
    documents: number;
    topics: number;
    textbookPages: number;
    conceptPages: number;
    conceptNodes: number;
    learningPages: number;
    generatedNotes: number;
    links: number;
    words: number;
  };
}

interface TopologyFreshnessResponse {
  hasPublishedTopology?: boolean;
  enabled?: boolean;
  mode?: string;
  stale?: boolean;
  autoUpdate?: boolean;
  retryAvailable?: boolean;
  topology?: {
    sourceRevision?: string;
    build?: {
      state?: string;
      generatedAt?: string;
      contentFingerprint?: string;
    };
  };
  status?: {
    state?: string;
    progress?: number;
  };
}

interface Props {
  clusterSlug: string;
  refreshKey: string;
  sourceLibrary?: ReactNode;
  showInternalConceptGraph?: boolean;
}

type PreviewStatus = 'loading' | 'ready' | 'error';

interface PreviewState {
  url: string;
  status: PreviewStatus;
}

const emptyResponse: GraphResponse = {
  revision: '',
  nodeCount: 0,
  stats: {
    documents: 0,
    topics: 0,
    textbookPages: 0,
    conceptPages: 0,
    conceptNodes: 0,
    learningPages: 0,
    generatedNotes: 0,
    links: 0,
    words: 0,
  },
};

function graphHref(clusterSlug: string): string {
  return `/garden/${clusterSlug}`;
}

function hashString(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function quartzMapPreviewUrl(
  clusterSlug: string,
  refreshKey: string,
  serverRefreshKey: string,
  theme: AppTheme,
): string {
  const params = new URLSearchParams({
    clusterSlug,
    refresh: hashString(`${refreshKey}:${serverRefreshKey}`),
    embed: 'graph',
    theme,
  });
  return `/api/quartz-graph-preview?${params.toString()}`;
}

const MAP_PANEL_DEFAULT = 384;
const MAP_PANEL_MIN = 300;
const MAP_PANEL_MAX = 600;
const MAP_PANEL_THRESHOLD = 180; // below this the panel collapses to a rail
const MAP_PANEL_RAIL = 48;
const MAP_PANEL_WIDTH_KEY = 'breadboard:garden-workspace:map-width';
const MAP_PREVIEW_DEFAULT_HEIGHT = 256;
const MAP_PREVIEW_MIN_HEIGHT = 176;
const MAP_PREVIEW_MAX_HEIGHT = 384;
const MAP_PREVIEW_HEIGHT_RATIO = 0.72;
const MAP_PREVIEW_VIEWPORT_RATIO = 0.42;
const MAP_PREVIEW_FRESHNESS_POLL_MS = 5_000;

function topologyFreshnessKey(payload: TopologyFreshnessResponse): string {
  if (payload.enabled !== true) return `links:${payload.mode ?? 'links'}`;
  const build = payload.topology?.build;
  return [
    payload.topology?.sourceRevision ?? 'pending',
    build?.generatedAt ?? 'pending',
    payload.status?.state ?? build?.state ?? 'ready',
  ].join(':');
}

function topologyIsCurrent(
  payload: TopologyFreshnessResponse,
  gardenRevision: string,
): boolean {
  if (payload.enabled !== true) return true;
  const build = payload.topology?.build;
  // A failed refresh can still serve the authorized, last complete snapshot.
  if (payload.status?.state === 'failed' && payload.hasPublishedTopology) return true;
  if (
    payload.status?.state === 'building' ||
    payload.status?.state === 'stale' ||
    build?.state === 'building'
  ) {
    return false;
  }
  return Boolean(gardenRevision && build?.contentFingerprint === gardenRevision);
}

function KnowledgeGraph({
  clusterSlug,
  refreshKey,
  sourceLibrary,
  showInternalConceptGraph = false,
}: Props) {
  const [data, setData] = useState<GraphResponse | null>(null);
  // Panel width is the single source of truth: the inner edge drags it to any
  // width and clicks it between the rail and the width it was last opened to.
  // Drag was all it had for a long time, which meant putting the map away took
  // a deliberate haul across most of the panel; the click came from the chat
  // rail on the other side of the page, along with the edge itself.
  const map = useRailResize({
    side: 'right',
    defaultWidth: MAP_PANEL_DEFAULT,
    min: MAP_PANEL_MIN,
    max: MAP_PANEL_MAX,
    railWidth: MAP_PANEL_RAIL,
    threshold: MAP_PANEL_THRESHOLD,
    storageKey: MAP_PANEL_WIDTH_KEY,
  });
  const panelWidth = map.width;
  const sidebarOpen = !map.collapsed;
  const previewHostRef = useRef<HTMLDivElement | null>(null);
  const previewFrameRef = useRef<HTMLIFrameElement | null>(null);
  const gardenRevisionRef = useRef('');
  const topologyRevisionRef = useRef('');
  const publishedRevisionRef = useRef('');
  const [previewTheme, setPreviewTheme] = useState<AppTheme | null>(null);
  const [previewHeight, setPreviewHeight] = useState(MAP_PREVIEW_DEFAULT_HEIGHT);
  const [gardenRevision, setGardenRevision] = useState('');
  const [topologyRevision, setTopologyRevision] = useState('pending');
  const [publishedRevision, setPublishedRevision] = useState('pending');
  const [serverPreviewCurrent, setServerPreviewCurrent] = useState(false);
  const [buildFailedWithoutMap, setBuildFailedWithoutMap] = useState(false);
  const [previewUpdateLabel, setPreviewUpdateLabel] = useState<string | null>(null);
  const [topologyRetryAvailable, setTopologyRetryAvailable] = useState(false);
  const [topologyRetryBusy, setTopologyRetryBusy] = useState(false);
  const [topologyRetryError, setTopologyRetryError] = useState<string | null>(null);
  const refreshTopologyRef = useRef<() => Promise<void>>(async () => {});
  const [previewState, setPreviewState] = useState<PreviewState>({
    url: '',
    status: 'loading',
  });
  const graph = data ?? emptyResponse;
  const loading = data === null;
  async function retryTopology() {
    if (topologyRetryBusy) return;
    setTopologyRetryBusy(true);
    setTopologyRetryError(null);
    try {
      const response = await fetch(`/api/thought-topology?clusterSlug=${encodeURIComponent(clusterSlug)}`, {
        method: 'POST',
      });
      if (!response.ok) throw new Error('Thought Topology update failed.');
      await refreshTopologyRef.current();
    } catch {
      setTopologyRetryError('Could not update the map. Please try again.');
    } finally {
      setTopologyRetryBusy(false);
    }
  }
  const previewFreshnessReady =
    gardenRevision !== '' &&
    topologyRevision !== 'pending' &&
    publishedRevision !== 'pending' &&
    serverPreviewCurrent;
  const serverRefreshKey = `${gardenRevision}:${topologyRevision}:${publishedRevision}`;
  const quartzLease = useQuartzViewLease(
    sidebarOpen && !loading && graph.nodeCount > 0 && previewTheme !== null && previewFreshnessReady,
  );

  // The edge sits on the panel's own left border rather than beside it in the
  // row, because the panel is the last thing in the layout and a sibling would
  // widen it by its own two pixels at every width.
  const resizeHandle = (
    <div className="absolute inset-y-0 left-0 z-20 flex -translate-x-1/2 items-stretch">
      <RailDivider
        collapsed={map.collapsed}
        onToggle={map.toggle}
        name="Toggle the learning map"
        moves="the learning map"
        onPointerDown={map.onPointerDown}
        dragging={map.dragging}
      />
    </div>
  );

  useEffect(() => {
    const syncTheme = (event?: Event) => {
      const announcedTheme = (event as CustomEvent<unknown> | undefined)?.detail;
      setPreviewTheme(
        isAppTheme(announcedTheme)
          ? announcedTheme
          : getStoredAppTheme(window.localStorage),
      );
    };

    syncTheme();
    window.addEventListener(APP_THEME_CHANGE_EVENT, syncTheme);
    return () => window.removeEventListener(APP_THEME_CHANGE_EVENT, syncTheme);
  }, []);

  useEffect(() => {
    gardenRevisionRef.current = '';
    topologyRevisionRef.current = '';
    publishedRevisionRef.current = '';
    setGardenRevision('');
    setTopologyRevision('pending');
    setPublishedRevision('pending');
    setServerPreviewCurrent(false);
    setBuildFailedWithoutMap(false);
    setPreviewUpdateLabel(null);
    setTopologyRetryAvailable(false);
    setTopologyRetryError(null);
    setData(null);
  }, [clusterSlug, showInternalConceptGraph]);

  useEffect(() => {
    if (!sidebarOpen) return;
    const host = previewHostRef.current;
    if (!host) return;

    const resizePreview = () => {
      const width = host.getBoundingClientRect().width;
      if (!width) return;
      const viewportLimit = Math.max(
        MAP_PREVIEW_MIN_HEIGHT,
        Math.floor(window.innerHeight * MAP_PREVIEW_VIEWPORT_RATIO),
      );
      const nextHeight = Math.round(
        Math.max(
          MAP_PREVIEW_MIN_HEIGHT,
          Math.min(
            MAP_PREVIEW_MAX_HEIGHT,
            viewportLimit,
            width * MAP_PREVIEW_HEIGHT_RATIO,
          ),
        ),
      );
      setPreviewHeight((current) => current === nextHeight ? current : nextHeight);
    };

    resizePreview();
    const observer = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(resizePreview);
    observer?.observe(host);
    window.addEventListener('resize', resizePreview);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resizePreview);
    };
  }, [sidebarOpen]);

  useEffect(() => {
    if (!sidebarOpen) return;
    let disposed = false;
    let inFlight = false;
    let needsSummary = true;
    const controller = new AbortController();
    const graphParams = new URLSearchParams({ clusterSlug, summary: '1' });
    if (showInternalConceptGraph) graphParams.set('includeInternalConcepts', '1');
    const graphUrl = `/api/knowledge-graph?${graphParams.toString()}`;
    const revisionParams = new URLSearchParams({ clusterSlug, revisionOnly: '1' });
    const revisionUrl = `/api/knowledge-graph?${revisionParams.toString()}`;
    const topologyUrl = `/api/thought-topology?clusterSlug=${encodeURIComponent(clusterSlug)}&summary=1`;
    const publishedParams = new URLSearchParams({
      clusterSlug,
      asset: 'revision',
    });
    const publishedUrl = `/api/quartz-graph-preview?${publishedParams.toString()}`;

    async function readGraph<T>(url: string, signal: AbortSignal): Promise<T> {
      const response = await fetch(url, { cache: 'no-store', signal });
      if (!response.ok) throw Object.assign(new Error('Garden read failed'), { status: response.status });
      return response.json();
    }

    async function updateGardenSummary(signal: AbortSignal): Promise<string | null> {
      const previous = gardenRevisionRef.current;
      try {
        if (!needsSummary) {
          const probe = await readGraph<{ revision: string }>(revisionUrl, signal);
          if (disposed || probe.revision === previous) return previous;
        }
        const summary = await readGraph<GraphResponse>(graphUrl, signal);
        if (disposed || !summary.stats || typeof summary.nodeCount !== 'number' || typeof summary.revision !== 'string') return previous;
        // Counts can paint even while Quartz is checking its published assets.
        setData(summary);
        needsSummary = false;
        if (summary.revision !== previous) {
          gardenRevisionRef.current = summary.revision;
          setGardenRevision(summary.revision);
          if (previous) setServerPreviewCurrent(false);
        }
        return summary.revision;
      } catch (error) {
        if (!disposed && [401, 403, 404].includes((error as { status: number }).status)) {
          setData(emptyResponse);
          setServerPreviewCurrent(false);
          needsSummary = true;
          return null;
        }
        return previous;
      }
    }

    const checkFreshness = async () => {
      if (disposed || inFlight || document.visibilityState === 'hidden') return;
      inFlight = true;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(190_000)]);
      try {
        const [gardenResult, topologyResult, publishedResult] = await Promise.allSettled([
          updateGardenSummary(signal),
          fetch(topologyUrl, { cache: 'no-store', signal }),
          fetch(publishedUrl, { cache: 'no-store', signal }),
        ]);
        const observedGardenRevision = gardenResult.status === 'fulfilled' ? gardenResult.value : gardenRevisionRef.current;
        if (disposed || observedGardenRevision === null) return;

        if (topologyResult.status === 'fulfilled' && topologyResult.value.ok) {
          const payload = await topologyResult.value.json() as TopologyFreshnessResponse;
          if (disposed) return;
          const revision = topologyFreshnessKey(payload);
          if (revision !== topologyRevisionRef.current) {
            topologyRevisionRef.current = revision;
            setTopologyRevision(revision);
          }
          const failedWithoutMap = payload.status?.state === 'failed' && payload.hasPublishedTopology === false;
          setServerPreviewCurrent(!failedWithoutMap && (payload.autoUpdate === false || topologyIsCurrent(payload, observedGardenRevision)));
          setBuildFailedWithoutMap(failedWithoutMap);
          setTopologyRetryAvailable(payload.retryAvailable === true);
          const progress = payload.status?.state === 'building'
            ? Math.max(0, Math.min(99, Math.floor(payload.status.progress ?? 0)))
            : null;
          setPreviewUpdateLabel(
            progress === null ? null : `Updating learning map · ${progress}%`,
          );
        } else if (!topologyRevisionRef.current) {
          topologyRevisionRef.current = 'unavailable';
          setTopologyRevision('unavailable');
          setServerPreviewCurrent(true);
        }

        if (publishedResult.status === 'fulfilled' && publishedResult.value.ok) {
          const payload = await publishedResult.value.json() as { revision?: unknown };
          if (disposed) return;
          const revision = typeof payload.revision === 'string' ? payload.revision : '';
          if (revision && revision !== publishedRevisionRef.current) {
            publishedRevisionRef.current = revision;
            setPublishedRevision(revision);
          }
        } else if (!publishedRevisionRef.current) {
          publishedRevisionRef.current = 'unavailable';
          setPublishedRevision('unavailable');
        }
      } catch {
        // Keep the last confirmed frame during a transient poll failure. The
        // next interval, focus, visibility or online event retries it.
      } finally {
        inFlight = false;
      }
    };

    const checkWhenVisible = () => {
      if (document.visibilityState === 'visible') void checkFreshness();
    };
    refreshTopologyRef.current = checkFreshness;
    void checkFreshness();
    const timer = window.setInterval(checkFreshness, MAP_PREVIEW_FRESHNESS_POLL_MS);
    window.addEventListener('focus', checkFreshness);
    window.addEventListener('online', checkFreshness);
    document.addEventListener('visibilitychange', checkWhenVisible);
    return () => {
      disposed = true;
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', checkFreshness);
      window.removeEventListener('online', checkFreshness);
      document.removeEventListener('visibilitychange', checkWhenVisible);
    };
  }, [clusterSlug, showInternalConceptGraph, refreshKey, sidebarOpen]);

  const quartzPreviewUrl = useMemo(
    () => quartzMapPreviewUrl(
      clusterSlug,
      refreshKey,
      serverRefreshKey,
      previewTheme ?? 'light',
    ),
    [clusterSlug, previewTheme, refreshKey, serverRefreshKey],
  );

  const previewStatus: PreviewStatus = quartzLease.failed || buildFailedWithoutMap
    ? 'error'
    : previewState.url === quartzPreviewUrl
      ? previewState.status
      : 'loading';
  const previewNoticeReveal = useLoadingTextReveal(loading || (graph.nodeCount > 0 && previewStatus === 'loading'));

  useEffect(() => {
    const handlePreviewMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== previewFrameRef.current?.contentWindow) return;
      if (!event.data || event.data.type !== 'breadboard:quartz-graph-preview') return;

      if (event.data.status === 'ready' || event.data.status === 'error') {
        setPreviewState({ url: quartzPreviewUrl, status: event.data.status });
      }
    };

    window.addEventListener('message', handlePreviewMessage);
    return () => window.removeEventListener('message', handlePreviewMessage);
  }, [quartzPreviewUrl]);

  useEffect(() => {
    if (
      !sidebarOpen ||
      loading ||
      graph.nodeCount === 0 ||
      !previewFreshnessReady ||
      !quartzLease.ready ||
      previewStatus === 'ready'
    ) return;

    const timer = window.setTimeout(() => {
      setPreviewState((current) =>
        current.url === quartzPreviewUrl && current.status === 'ready'
          ? current
          : { url: quartzPreviewUrl, status: 'error' },
      );
    }, 15000);

    return () => window.clearTimeout(timer);
  }, [
    graph.nodeCount,
    loading,
    previewFreshnessReady,
    previewStatus,
    quartzLease.ready,
    quartzPreviewUrl,
    sidebarOpen,
  ]);

  return (
    <>
      {sidebarOpen ? (
      <aside
        style={{ width: panelWidth } as CSSProperties}
        className={`bb-neu-sidebar-right neu-surface-subtle relative hidden lg:flex shrink-0 border-l border-gray-800 flex-col bg-gray-950 ${
          map.dragging ? '' : 'bb-rail-travel'
        }`}
      >
        {resizeHandle}
        {/* Stats */}
        <div className="px-4 pt-3 pb-1 border-b border-gray-800 shrink-0">
          <div className="grid grid-cols-4 gap-2 mb-3">
            {[
              { value: graph.stats.documents, label: 'Sources', detail: 'Uploaded source documents' },
              { value: graph.stats.textbookPages, label: 'Lessons', detail: 'Lessons published by Learn' },
              { value: graph.stats.conceptPages ?? 0, label: 'Concepts', detail: 'Source-derived concept pages' },
              { value: graph.stats.links, label: 'Connections', detail: 'Connections between Garden pages' },
            ].map(({ value, label, detail }) => (
              <div key={label} title={detail} aria-label={`${detail}: ${value}`}>
                <p className="text-lg font-semibold text-white tabular-nums">{value.toLocaleString('en')}</p>
                <p className="text-[11px] text-gray-600">{label}</p>
              </div>
            ))}
          </div>

          {/* Quartz graph preview */}
          <div
            ref={previewHostRef}
            className="bb-neu-recessed group relative mb-3 block w-full shrink-0 overflow-hidden rounded-lg border border-gray-800 bg-gray-900/30"
            style={{ height: previewHeight }}
          >
            {loading ? (
              <ThoughtTopologyLoadingDots label="Loading garden preview" />
            ) : graph.nodeCount === 0 ? (
              <div ref={previewNoticeReveal} className="h-full flex items-center justify-center text-xs text-gray-700 px-8 text-center">
                Upload a source to grow the map.
              </div>
            ) : (
              <>
                <iframe
                  ref={previewFrameRef}
                  key={quartzPreviewUrl}
                  src={quartzLease.ready && previewFreshnessReady ? quartzPreviewUrl : undefined}
                  title="Garden learning map preview"
                  className={`h-full w-full border-0 bg-gray-950 transition-opacity duration-300 ${
                    previewStatus === 'ready' ? 'opacity-100' : 'opacity-0'
                  }`}
                  style={{
                    colorScheme: previewTheme ?? 'light',
                    backgroundColor: 'var(--paper-bg)',
                  }}
                  loading="eager"
                  tabIndex={0}
                  onError={() => setPreviewState({ url: quartzPreviewUrl, status: 'error' })}
                />
                {previewStatus !== 'ready' ? (
                  previewStatus === 'error' ? (
                    <div ref={previewNoticeReveal} className="absolute inset-0 flex items-center justify-center px-8 text-center text-xs text-gray-600">
                      Preview unavailable.
                    </div>
                  ) : (
                    <ThoughtTopologyLoadingDots
                      label={previewUpdateLabel ?? 'Loading garden preview'}
                    />
                  )
                ) : null}
              </>
            )}
            <LinkContextMenu
              href={graphHref(clusterSlug)}
              label="Explore learning map"
            >
              <Link
                href={graphHref(clusterSlug)}
                prefetch
                className="absolute bottom-2 right-2"
                aria-label="Explore"
              >
                <span className="neu-button inline-flex rounded-md border border-gray-700 bg-gray-950/85 px-3 py-1.5 text-xs font-medium text-gray-300 shadow-sm transition-colors group-hover:text-white">
                  Explore
                </span>
              </Link>
            </LinkContextMenu>
            {topologyRetryAvailable && (
              <button
                type="button"
                onClick={retryTopology}
                disabled={topologyRetryBusy}
                aria-label="Retry Thought Topology update"
                title="Update Thought Topology"
                className="absolute left-2 top-2 z-10 flex h-7 w-7 items-center justify-center rounded-md bg-gray-950/85 text-gray-400 transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--botanical)] disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
          {topologyRetryError && <p role="alert" className="mt-1 text-xs text-red-400">{topologyRetryError}</p>}
        </div>

        {/* Source tree */}
        <div className="flex-1 overflow-y-auto">
          {sourceLibrary}
        </div>
      </aside>
      ) : (
        <aside
          style={{ width: panelWidth } as CSSProperties}
          className={`bb-neu-sidebar-right neu-surface-subtle relative hidden lg:flex shrink-0 border-l border-gray-800 flex-col items-center bg-gray-950 py-3 ${
            map.dragging ? '' : 'bb-rail-travel'
          }`}
        >
          {resizeHandle}
          {/* The icon is the rail's visible affordance, so it must open the map
              itself; the resize divider is only an eight-pixel edge target. */}
          <button
            type="button"
            onClick={map.toggle}
            aria-label="Open learning map"
            title="Open learning map"
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-transparent text-gray-700 transition-colors hover:border-gray-700 hover:bg-gray-900 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#8faf9a]"
          >
            <svg
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={1.5}
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 5.25h16.5M3.75 12h16.5M3.75 18.75h16.5M8.25 8.25 4.5 12l3.75 3.75" />
            </svg>
          </button>
        </aside>
      )}
    </>
  );
}

export default memo(KnowledgeGraph);
