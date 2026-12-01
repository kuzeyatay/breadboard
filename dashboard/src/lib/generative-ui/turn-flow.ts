// The rules every chat surface (the Terminal and the Garden chat) uses to
// decide when a turn is over and what its companion adds to the thinking row.
// Pure, so it is shared and tested without a browser.
import { parseChatTimestamp } from "../chat-time-separators.ts";
import type { OpenUiAnswerResource } from "./contracts.ts";
import type { PresentedArtifact } from "../hermes/artifact-types.ts";

export interface InteractiveAnswerSnapshot {
  status: "routing" | "waiting" | "generating" | "ready" | "none" | "failed" | "unknown";
  kind?: "view" | "gadget" | "photos";
  partial?: string;
  /** Being built, but it may still be withheld: the status line works, the answer shows no card. */
  quiet?: boolean;
  resource?: OpenUiAnswerResource;
  artifactId?: string;
  artifact?: PresentedArtifact;
}

/** Minimal activity shape the thinking row reads (ActivityItem's fields). */
export interface CompanionActivity {
  id: string;
  kind: "artifact";
  label: string;
  status: "running";
  startedAt: string;
}

export function settled(snapshot: InteractiveAnswerSnapshot | null): boolean {
  return snapshot?.status === "ready" || snapshot?.status === "none" || snapshot?.status === "failed";
}

/**
 * The answer has been saved. From that moment the turn's text is final, even
 * while the state that reported the run (the Garden's ten-second chat poll, the
 * Terminal's persisted run) still says it is running. Every surface asks this
 * one question, so the thinking row, the inline notes and the companion never
 * disagree about whether the turn is over.
 */
export function answerSaved(
  message: { responseCompletedAt?: string | null } | null | undefined,
): boolean {
  return parseChatTimestamp(message?.responseCompletedAt ?? undefined) !== null;
}

/**
 * The newest answer is done. A saved answer is done even while the surface's
 * run state still says running; work that really continues the turn (a
 * delegated worker, an external run) holds it open.
 */
export function turnAnswerDone(
  message: { responseCompletedAt?: string | null; pending?: boolean } | null | undefined,
  turnRunning: boolean,
  turnHeld = false,
): boolean {
  return Boolean(message) && !turnHeld && (answerSaved(message) || (!turnRunning && !message?.pending));
}

/**
 * The thinking row's live label while a companion is still on its way after
 * the answer: it takes the place of "Thought" instead of a separate line.
 */
export function interactiveAnswerActivity(
  snapshot: InteractiveAnswerSnapshot | null,
  answerComplete: boolean,
  startedAt: string | undefined,
): CompanionActivity | null {
  // "unknown": the server never heard of this turn (an older one, or another
  // process); polling gives up on it, so it must not hold the row open.
  if (!snapshot || !answerComplete || settled(snapshot) || snapshot.status === "unknown") return null;
  // A companion being made without a kind is one that was not announced: it
  // may be withheld, so the row does not say anything is coming.
  if (!snapshot.kind && snapshot.status !== "routing") return null;
  const label =
    snapshot.status === "routing" || !snapshot.kind ? "Thinking"
      : snapshot.kind === "gadget" ? "Building a gadget"
        : snapshot.kind === "photos" ? "Finding photos"
        : snapshot.status === "generating" || snapshot.status === "waiting" ? "Building an interactive view"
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
