"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import type { OpenUiAnswerResource } from "@/lib/generative-ui/contracts";
import type { PresentedArtifact } from "@/lib/hermes/artifact-types";
import type { ActivityItem } from "./use-agent-session";

import PlacedInAnswer from "./placed-in-answer";
const OpenUiAnswer = dynamic(() => import("./openui-answer"), { ssr: false });
const InlineGadget = dynamic(() => import("./inline-gadget"), { ssr: false });

// Same name as ARTIFACT_BROWSER_EVENT in artifact-viewer.tsx, which is not
// imported so this small module does not pull the whole viewer in.
const ARTIFACT_EVENT = "breadboard:artifact-event";

export interface InteractiveAnswerSnapshot {
  status: "routing" | "waiting" | "generating" | "ready" | "none" | "failed" | "unknown";
  kind?: "view" | "gadget";
  partial?: string;
  resource?: OpenUiAnswerResource;
  artifactId?: string;
  artifact?: PresentedArtifact;
}

const POLL_MS = 900;
const MAX_POLL_MS = 6 * 60_000;

function settled(snapshot: InteractiveAnswerSnapshot | null): boolean {
  return snapshot?.status === "ready" || snapshot?.status === "none" || snapshot?.status === "failed";
}

/**
 * Follows the fallback model's companion for one turn, from the moment the
 * question is sent: routing, a gadget built alongside the answer, a view drawn
 * from the finished answer (streamed as it arrives), then the result.
 */
export function useInteractiveAnswer(input: {
  conversationPublicId: string | null | undefined;
  clientMessageId: string | null | undefined;
  /** Stop asking: the turn failed, or this surface has no companions. */
  disabled?: boolean;
  completedAt?: string;
  /** The answer has finished, even if its completion time is not known here. */
  answerDone?: boolean;
  gardenSlug?: string | null;
}): InteractiveAnswerSnapshot | null {
  const { conversationPublicId, clientMessageId, disabled, completedAt, gardenSlug } = input;
  const [state, setState] = useState<{ key: string; snapshot: InteractiveAnswerSnapshot } | null>(null);
  const key = conversationPublicId && clientMessageId ? `${conversationPublicId}:${clientMessageId}` : "";
  const answerDone = input.answerDone ?? Boolean(completedAt);

  useEffect(() => {
    if (!key || disabled || !conversationPublicId || !clientMessageId) return;
    let stopped = false;
    let timer = 0;
    const started = Date.now();
    const finishedAt = completedAt ? Date.parse(completedAt) : Number.NaN;
    // An answer that finished long ago has its result saved or never will.
    const old = Number.isFinite(finishedAt) && Date.now() - finishedAt > 5 * 60_000;
    let unknownStreak = 0;
    const poll = async () => {
      try {
        const response = await fetch(
          `/api/generative-ui/interactive?conversation=${encodeURIComponent(conversationPublicId)}&message=${encodeURIComponent(clientMessageId)}`,
          { cache: "no-store" },
        );
        if (stopped) return;
        const next = (await response.json()) as InteractiveAnswerSnapshot;
        if (stopped) return;
        setState({ key, snapshot: next });
        if (next.status === "ready" && next.kind === "gadget") {
          window.dispatchEvent(new CustomEvent(ARTIFACT_EVENT, {
            detail: { conversationId: conversationPublicId, gardenId: gardenSlug ?? null },
          }));
        }
        unknownStreak = next.status === "unknown" ? unknownStreak + 1 : 0;
        // Routing is recorded the moment the turn is reserved; an answer the
        // server never heard about (an older turn) stops after a few looks.
        if (settled(next) || old || (answerDone && unknownStreak >= 4) || unknownStreak >= 12 ||
            Date.now() - started > MAX_POLL_MS) return;
      } catch {
        if (Date.now() - started > MAX_POLL_MS) return;
      }
      if (stopped) return;
      if (document.visibilityState !== "hidden") {
        timer = window.setTimeout(poll, POLL_MS);
      } else {
        const resume = () => {
          document.removeEventListener("visibilitychange", resume);
          if (!stopped) void poll();
        };
        document.addEventListener("visibilitychange", resume);
      }
    };
    void poll();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
    // answerDone restarts polling for a turn that settled as "unknown" early.
  }, [key, disabled, conversationPublicId, clientMessageId, completedAt, answerDone, gardenSlug]);

  return state?.key === key ? state.snapshot : null;
}

/**
 * The thinking row's live label while a companion is still on its way after
 * the answer: it takes the place of "Thought" instead of a separate line.
 */
export function interactiveAnswerActivity(
  snapshot: InteractiveAnswerSnapshot | null,
  answerComplete: boolean,
  startedAt: string | undefined,
): ActivityItem | null {
  if (!snapshot || !answerComplete || settled(snapshot)) return null;
  const label =
    snapshot.status === "routing" || !snapshot.kind ? "Thinking"
      : snapshot.kind === "gadget" ? "Building a gadget…"
        : snapshot.status === "generating" || snapshot.status === "waiting" ? "Building an interactive view…"
          : null;
  if (!label) return null;
  return {
    id: "interactive-answer",
    kind: "artifact",
    label,
    status: "running",
    startedAt: startedAt ?? new Date().toISOString(),
  };
}

/** The companion itself: the view (streaming, then final) or the running gadget. */
export function InteractiveAnswerContent({
  snapshot,
  clientMessageId,
  existingResourceIds,
  onFollowUp,
}: {
  snapshot: InteractiveAnswerSnapshot | null;
  clientMessageId: string;
  existingResourceIds: readonly string[];
  onFollowUp?: (text: string) => void;
}) {
  const streamingResource = useMemo<OpenUiAnswerResource | null>(() => {
    if (snapshot?.status !== "generating" || snapshot.kind !== "view" || !snapshot.partial?.trim()) return null;
    return {
      schemaVersion: 1,
      kind: "openui-answer",
      renderer: "openui-answer",
      id: `openui:live-${clientMessageId}`,
      title: "Interactive answer",
      createdAt: new Date(0).toISOString(),
      actions: [],
      data: { program: snapshot.partial },
    };
  }, [snapshot, clientMessageId]);

  if (!snapshot) return null;
  if (snapshot.status === "ready" && snapshot.resource) {
    if (existingResourceIds.includes(snapshot.resource.id)) return null;
    return (
      <PlacedInAnswer anchor={snapshot.resource.data.placeAfter}>
        <OpenUiAnswer resource={snapshot.resource} onFollowUp={onFollowUp} />
      </PlacedInAnswer>
    );
  }
  if (snapshot.status === "ready" && snapshot.artifact?.status === "ready") {
    return <InlineGadget artifact={snapshot.artifact} />;
  }
  if (streamingResource) return <OpenUiAnswer resource={streamingResource} streaming onFollowUp={onFollowUp} />;
  return null;
}

/** Self-contained watcher for surfaces without a thinking row (Ask here popups). */
export default function InteractiveAnswerWatcher({
  conversationPublicId,
  clientMessageId,
  existingResourceIds,
  completedAt,
  gardenSlug,
  onFollowUp,
}: {
  conversationPublicId: string;
  clientMessageId: string;
  existingResourceIds: readonly string[];
  completedAt?: string;
  gardenSlug?: string | null;
  onFollowUp?: (text: string) => void;
}) {
  const snapshot = useInteractiveAnswer({ conversationPublicId, clientMessageId, completedAt, gardenSlug });
  return (
    <InteractiveAnswerContent
      snapshot={snapshot}
      clientMessageId={clientMessageId}
      existingResourceIds={existingResourceIds}
      onFollowUp={onFollowUp}
    />
  );
}
