"use client";

import CompanionPlaceholder from "./companion-placeholder";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import type { OpenUiAnswerResource } from "@/lib/generative-ui/contracts";
import { parseChatTimestamp } from "@/lib/chat-time-separators";
import type { ActivityItem } from "./use-agent-session";
import {
  answerSaved,
  COMPANION_WAIT_MS,
  interactiveAnswerActivity,
  settled,
  turnAnswerDone,
  type InteractiveAnswerSnapshot,
} from "@/lib/generative-ui/turn-flow";

export { answerSaved, interactiveAnswerActivity, type InteractiveAnswerSnapshot };

import PlacedInAnswer from "./placed-in-answer";
const OpenUiAnswer = dynamic(() => import("./openui-answer"), {
  ssr: false, loading: () => <CompanionPlaceholder kind="view" />,
});
const InlineGadget = dynamic(() => import("./inline-gadget"), {
  ssr: false, loading: () => <CompanionPlaceholder kind="gadget" />,
});

// Same name as ARTIFACT_BROWSER_EVENT in artifact-viewer.tsx, which is not
// imported so this small module does not pull the whole viewer in.
const ARTIFACT_EVENT = "breadboard:artifact-event";

const POLL_MS = 900;

/**
 * The newest turn as the transcript shows it, shared by the Terminal and the
 * Garden chat: whether its answer is done, and the fallback model's companion
 * (an interactive view or a gadget) that continues the turn after the text.
 *
 * The turn is not over until its companion settles: the thinking row keeps
 * its live label ("Building an interactive view") and the answer's action
 * row waits, instead of the row flipping to "Thought" and then coming back.
 */
export function useTurnCompanion(input: {
  conversationPublicId: string | null | undefined;
  newestAssistant:
    | {
        clientMessageId?: string;
        uiResources?: readonly { id: string }[];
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
  onMounted: (id: string) => void;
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
  // The server can finish before the browser has loaded the renderer. Keep
  // the live turn open through that gap. Saved cards own their own loader.
  const [mountedId, onMounted] = useState("");
  const id = snapshot?.resource?.id ?? (snapshot?.artifact?.status === "ready" ? snapshot.artifact.id : undefined);
  const mounting = snapshot?.status === "ready" && id && id !== mountedId &&
    !newestAssistant?.uiResources?.some((resource) => resource.id === id);
  const activity = interactiveAnswerActivity(
    mounting ? { status: "generating", kind: snapshot.kind } : snapshot, answerDone, newestAssistant?.responseCompletedAt,
  );
  return { snapshot, onMounted, activity, answerDone, building: Boolean(activity) };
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
    const finishedAt = parseChatTimestamp(completedAt);
    // An answer that finished long ago has its result saved or never will.
    const old = finishedAt !== null && started - finishedAt >= COMPANION_WAIT_MS;
    let unknownStreak = 0;
    let failures = 0;
    const controller = new AbortController();
    const resume = () => {
      if (document.visibilityState === "hidden") return;
      document.removeEventListener("visibilitychange", resume);
      if (!stopped) void poll();
    };
    const poll = async () => {
      try {
        const response = await fetch(
          `/api/generative-ui/interactive?conversation=${encodeURIComponent(conversationPublicId)}&message=${encodeURIComponent(clientMessageId)}`,
          { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) },
        );
        if (stopped) return;
        if (!response.ok) throw new Error("Companion progress unavailable");
        const next = (await response.json()) as InteractiveAnswerSnapshot;
        if (stopped) return;
        failures = 0;
        unknownStreak = next.status === "unknown" ? unknownStreak + 1 : 0;
        // A poll can beat reservation or the final write. Never flash
        // "Thought" between an active phase and its successor.
        if (!unknownStreak || old || unknownStreak >= (answerDone ? 4 : 12)) {
          setState({ key, snapshot: next });
        }
        if (next.status === "ready" && next.kind === "gadget") {
          window.dispatchEvent(new CustomEvent(ARTIFACT_EVENT, {
            detail: { conversationId: conversationPublicId, gardenId: gardenSlug ?? null },
          }));
        }
        // Routing is recorded the moment the turn is reserved; an answer the
        // server never heard about (an older turn) stops after a few looks.
        if (settled(next) || (next.status === "unknown" && (old || unknownStreak >= (answerDone ? 4 : 12)))) return;
      } catch {
        failures += 1;
      }
      if (stopped) return;
      if (failures >= 5 || Date.now() - started > COMPANION_WAIT_MS) {
        setState({ key, snapshot: { status: "failed" } });
        return;
      }
      if (document.visibilityState !== "hidden") {
        timer = window.setTimeout(poll, POLL_MS);
      } else {
        document.addEventListener("visibilitychange", resume);
      }
    };
    void poll();
    return () => {
      stopped = true;
      controller.abort();
      document.removeEventListener("visibilitychange", resume);
      window.clearTimeout(timer);
    };
    // answerDone restarts polling for a turn that settled as "unknown" early.
  }, [key, disabled, conversationPublicId, clientMessageId, completedAt, answerDone, gardenSlug]);

  if (!key || disabled) return null;
  if (state?.key === key) return state.snapshot;
  // Hold the just-finished row for the first poll. Never put a placeholder
  // in an ordinary answer, or animate old chats merely because they opened.
  const finishedAt = parseChatTimestamp(completedAt);
  return answerDone && finishedAt !== null && Date.now() - finishedAt < 5000 ? { status: "routing" } : null;
}


/** The companion itself: the view (streaming, then final) or the running gadget. */
export function InteractiveAnswerContent({
  snapshot,
  clientMessageId,
  existingResourceIds,
  onMounted,
  onFollowUp,
  answerDone = false,
}: {
  snapshot: InteractiveAnswerSnapshot | null;
  clientMessageId: string;
  existingResourceIds: readonly string[];
  onMounted?: (id: string) => void;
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
        <OpenUiAnswer resource={snapshot.resource} onFollowUp={onFollowUp} onMounted={onMounted} />
      </PlacedInAnswer>
    );
  }
  if (snapshot.status === "ready" && snapshot.artifact?.status === "ready") {
    return <InlineGadget artifact={snapshot.artifact} onMounted={onMounted} />;
  }
  if (streamingResource) return <OpenUiAnswer resource={streamingResource} streaming onFollowUp={onFollowUp} />;
  if (
    (answerDone || snapshot.status === "generating") &&
    snapshot.kind &&
    !existingResourceIds.some((id) => id.startsWith("openui:")) &&
    (snapshot.status === "waiting" || snapshot.status === "generating")
  ) {
    return <CompanionPlaceholder kind={snapshot.kind} />;
  }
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
  const snapshot = useInteractiveAnswer({ conversationPublicId, clientMessageId, completedAt, gardenSlug, answerDone: true });
  return (
    <InteractiveAnswerContent
      snapshot={snapshot}
      clientMessageId={clientMessageId}
      existingResourceIds={existingResourceIds}
      answerDone
      onFollowUp={onFollowUp}
    />
  );
}
