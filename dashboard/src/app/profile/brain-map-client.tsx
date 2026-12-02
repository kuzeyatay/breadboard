"use client";

import dynamic from "next/dynamic";
import { useStartupLoading } from "@/app/components/startup-readiness";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

import type { BrainGraphResponse } from "@/lib/profile/brain-graph-types.ts";
import { fetchBrainGraph } from "@/lib/profile/fetch-brain-graph.ts";
import BrainMapSkeleton from "./brain-map-skeleton.tsx";

const GardenAssistant = dynamic(() => import("../garden/garden-assistant"), { ssr: false });

type CanvasComponent = typeof import("./brain-map-canvas.tsx").default;

const KNOWLEDGE_REFRESH_INTERVAL_MS = 30_000;

function normalizedScope(scopeKey: string): string {
  return !scopeKey || scopeKey === "personal" ? "all" : scopeKey;
}

function scopeQuery(scopeKey: string): URLSearchParams {
  const query = new URLSearchParams();
  if (scopeKey === "all") {
    query.set("scope", "all");
  } else {
    query.set("scope", "organization");
    query.set("organization", scopeKey);
  }
  return query;
}

function rememberScope(scopeKey: string): void {
  const url = new URL(window.location.href);
  if (scopeKey === "all") {
    url.searchParams.set("scope", "all");
    url.searchParams.delete("organization");
  } else {
    url.searchParams.set("scope", "organization");
    url.searchParams.set("organization", scopeKey);
  }
  window.history.replaceState(window.history.state, "", url);
}

export default function BrainMapClient({ initialScope, userId }: { initialScope: string; userId: number }) {
  const router = useRouter();
  const workspaceRef = useRef<HTMLDivElement>(null);
  const setDrawerWidth = useCallback((width: number) => {
    workspaceRef.current?.style.setProperty("--knowledge-drawer-width", `${width}px`);
  }, []);
  const [scopeKey, setScopeKey] = useState(() => normalizedScope(initialScope));
  const [graph, setGraph] = useState<BrainGraphResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rendererFailed, setRendererFailed] = useState(false);
  const [BrainMapCanvas, setCanvas] = useState<CanvasComponent | null>(null);
  const [canvasAttempt, setCanvasAttempt] = useState(0);
  useStartupLoading(loading || Boolean(graph && !BrainMapCanvas && !rendererFailed));
  const fetchRef = useRef<AbortController | null>(null);
  const revisionRef = useRef<string | null>(null);

  const load = useCallback(async (nextScope: string, background = false) => {
    // A poll should never cancel the foreground request that owns the loading
    // state. Focus and visibility events can otherwise leave the canvas stuck
    // on "Updating..." even though the background request succeeded.
    if (background && fetchRef.current) return;
    fetchRef.current?.abort();
    const controller = new AbortController();
    fetchRef.current = controller;
    if (!background) {
      setLoading(true);
      setError(null);
    }
    try {
      const payload = background && revisionRef.current
        ? await fetchBrainGraph(scopeQuery(nextScope), controller.signal, revisionRef.current)
        : await fetchBrainGraph(scopeQuery(nextScope), controller.signal);
      if (payload && !controller.signal.aborted) {
        setError(null);
        revisionRef.current = payload.revision;
        setGraph((current) => current?.revision === payload.revision ? current : payload);
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      const status = (cause as { status?: number } | null)?.status;
      const accessLost = status === 401 || status === 403 || status === 404;
      if (accessLost) {
        revisionRef.current = null;
        setGraph(null);
      }
      if (!background || accessLost) {
        setError(cause instanceof Error ? cause.message : "Thought Topology could not be loaded.");
      }
    } finally {
      if (!background && !controller.signal.aborted) setLoading(false);
      if (fetchRef.current === controller) fetchRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (BrainMapCanvas) return;
    let active = true;
    // Load the renderer in parallel with the graph and route a chunk failure
    // to the same retry control as a graphics failure.
    void import("./brain-map-canvas.tsx").then(
      module => { if (active) setCanvas(() => module.default); },
      () => { if (active) setRendererFailed(true); },
    );
    return () => { active = false; };
  }, [BrainMapCanvas, canvasAttempt, scopeKey]);

  useEffect(() => {
    void load(scopeKey);
    const refresh = () => {
      if (document.visibilityState === "visible") void load(scopeKey, true);
    };
    const timer = window.setInterval(refresh, KNOWLEDGE_REFRESH_INTERVAL_MS);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      fetchRef.current?.abort();
    };
  }, [load, scopeKey]);

  const changeScope = useCallback((nextScope: string) => {
    if (nextScope === scopeKey) return;
    fetchRef.current?.abort();
    rememberScope(nextScope);
    setError(null);
    setLoading(true);
    setRendererFailed(false);
    revisionRef.current = null;
    setGraph(null);
    setDrawerWidth(0);
    setScopeKey(nextScope);
  }, [scopeKey, setDrawerWidth]);

  function renderMap() {
    if (loading && !graph) return <BrainMapSkeleton />;
    if (error && !graph) {
      return (
        <div className="rounded-lg border border-red-900/50 bg-red-950/20 p-8 text-center">
          <p className="text-sm text-red-300">{error}</p>
          <button
            type="button"
            onClick={() => void load(scopeKey)}
            className="mt-4 rounded-lg border border-red-800 px-3 py-2 text-xs text-red-200 hover:bg-red-950"
          >
            Try again
          </button>
        </div>
      );
    }
    if (!graph) return null;

    const scopeOptions = graph.scopeOptions.filter((option) => option.kind !== "personal");

    if (rendererFailed) {
      return (
        <div className="rounded-lg border border-amber-800/50 p-8 text-center">
          <p className="text-sm text-amber-700">Thought Topology could not be rendered.</p>
          <button
            type="button"
            onClick={() => {
              setRendererFailed(false);
              if (!BrainMapCanvas) setCanvasAttempt(attempt => attempt + 1);
            }}
            className="mt-4 rounded-lg border border-gray-700 px-3 py-2 text-xs text-gray-500 hover:text-gray-900"
          >
            Try again
          </button>
        </div>
      );
    }

    if (!BrainMapCanvas) return <BrainMapSkeleton />;
    return (
      <BrainMapCanvas
        graph={graph}
        scopeKey={scopeKey}
        scopeOptions={scopeOptions}
        loading={loading}
        onScopeChange={changeScope}
        onOpen={(href) => router.push(href)}
        onFailure={() => setRendererFailed(true)}
      />
    );
  }
  return <div ref={workspaceRef} className="knowledge-assistant-workspace" style={{ '--knowledge-drawer-width': '0px' } as React.CSSProperties}>
    {renderMap()}
    <GardenAssistant key={scopeKey} activeClusterSlug={null} onPanelWidthChange={setDrawerWidth}
      knowledge={{ userId, scope: scopeKey === 'all' ? 'all' : 'organization', organization: scopeKey === 'all' ? undefined : scopeKey,
        title: graph?.scopeOptions.find(option => option.organizationId === scopeKey)?.label ?? 'Knowledge' }} />
  </div>;
}
