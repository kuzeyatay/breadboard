"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import type { OpenUiAnswerResource } from "@/lib/generative-ui/contracts";
import type { ActivityItem } from "./use-agent-session";
import {
  answerSaved,
  interactiveAnswerActivity,
  settled,
  turnAnswerDone,
  type InteractiveAnswerSnapshot,
} from "@/lib/generative-ui/turn-flow";

export { answerSaved, interactiveAnswerActivity, type InteractiveAnswerSnapshot };

import PlacedInAnswer from "./placed-in-answer";
const OpenUiAnswer = dynamic(() => import("./openui-answer"), { ssr: false });
const InlineGadget = dynamic(() => import("./inline-gadget"), { ssr: false });

// Same name as ARTIFACT_BROWSER_EVENT in artifact-viewer.tsx, which is not
// imported so this small module does not pull the whole viewer in.
const ARTIFACT_EVENT = "breadboard:artifact-event";

const POLL_MS = 900;
const MAX_POLL_MS = 6 * 60_000;

/**
 * The newest turn as the transcript shows it, shared by the Terminal and the
 * Garden chat: whether its answer is done, and the fallback model's companion
 * (an interactive view or a gadget) that continues the turn after the text.
 *
 * The turn is not over until its companion settles: the thinking row keeps
 * its live label ("Building an interactive view…") and the answer's action
 * row waits, instead of the row flipping to "Thought" and then coming back.
 */
export function useTurnCompanion(input: {
  conversationPublicId: string | null | undefined;
  newestAssistant:
    | {
        clientMessageId?: string;
        responseCompletedAt?: string;
        pending?: boolean;
        failed?: boolean;
        interrupted?: boolean;
      }
    | null
    | undefined;
  /** The surface still believes a run is going (may lag behind the save). */
  turnRunning: boolean;
  /** Work that really continues the turn (a delegated worker, an external run). */
  turnHeld?: boolean;
  disabled?: boolean;
  gardenSlug?: string | null;
}): {
  snapshot: InteractiveAnswerSnapshot | null;
  activity: ActivityItem | null;
  answerDone: boolean;
  /**
   * The turn is still deciding on or building its companion: hold the action
   * row back, so it does not flash in while the router is still choosing.
   */
  building: boolean;
} {
  const { newestAssistant } = input;
  const answerDone = turnAnswerDone(newestAssistant, input.turnRunning, input.turnHeld);
  const snapshot = useInteractiveAnswer({
    conversationPublicId: input.conversationPublicId,
    clientMessageId: newestAssistant?.clientMessageId,
    disabled: Boolean(input.disabled || newestAssistant?.failed || newestAssistant?.interrupted),
    completedAt: newestAssistant?.responseCompletedAt,
    answerDone,
    gardenSlug: input.gardenSlug,
  });
  const activity = interactiveAnswerActivity(snapshot, answerDone, newestAssistant?.responseCompletedAt);
  return { snapshot, activity, answerDone, building: Boolean(activity) };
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


/** The companion itself: the view (streaming, then final) or the running gadget. */
export function InteractiveAnswerContent({
  snapshot,
  clientMessageId,
  existingResourceIds,
  onFollowUp,
  answerDone = false,
}: {
  snapshot: InteractiveAnswerSnapshot | null;
  clientMessageId: string;
  existingResourceIds: readonly string[];
  onFollowUp?: (text: string) => void;
  /** The answer is in, so a companion still on its way gets a placeholder. */
  answerDone?: boolean;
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
  if (
    answerDone &&
    snapshot.kind &&
    (snapshot.status === "waiting" || snapshot.status === "generating")
  ) {
    return <CompanionPlaceholder kind={snapshot.kind} />;
  }
  return null;
}

/**
 * Where the companion will appear, shown from the moment it is known to be
 * coming until its first statements stream in, so the answer does not look
 * finished and then grow a card a minute later.
 */
function CompanionPlaceholder({ kind }: { kind: "view" | "gadget" }) {
  return (
    <div
      data-companion-placeholder={kind}
      role="status"
      aria-live="polite"
      className="my-3 flex h-28 w-full flex-col justify-center gap-2.5 rounded-2xl border border-[var(--line)] bg-[var(--paper-strong)] px-4"
    >
      <span className="thinking-shimmer text-sm text-[var(--ink-muted)]">
        {kind === "gadget" ? "Building a gadget for this…" : "Building an interactive view for this answer…"}
      </span>
      <span aria-hidden className="h-2 w-2/3 rounded-full bg-[var(--line)] motion-safe:animate-pulse" />
      <span aria-hidden className="h-2 w-1/2 rounded-full bg-[var(--line)] motion-safe:animate-pulse" />
    </div>
  );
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
