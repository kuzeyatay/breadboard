import type { ChatTextSelectionReference } from "./chat-text-selection.ts";

export interface CourseCorrectionBoundary {
  id: string;
  content: string;
  offset: number;
  bubbleRef?: (node: HTMLElement | null) => void;
  /** Shown at once; the runtime has not taken this steer yet. */
  pending?: boolean;
  /** Progress notes written before this steer, when the row recorded it. */
  noteIndex?: number;
  textSelection?: ChatTextSelectionReference;
}

/**
 * A reply to the assistant's own mid-turn question is runtime input, not a new
 * user-authored turn. New rows carry the explicit flag; the client id keeps
 * already-persisted clarification replies from reappearing after an upgrade.
 */
export function isClarificationAnswerMessage(message: {
  clientMessageId?: string;
  clarificationAnswer?: boolean;
}): boolean {
  return (
    message.clarificationAnswer === true ||
    message.clientMessageId?.startsWith("clarify:") === true
  );
}

export type ProgressTimelineItem<T> =
  | { kind: "note"; key: string; text: string }
  | { kind: "correction"; correction: T };

/**
 * Lay out a running response's progress notes inline in the transcript
 * (Codex-style commentary), with each steer between the notes at the point it
 * was sent. A finished response draws every steer above itself instead: the
 * runtime answers again from each steer, so the answer is never split.
 *
 * - A steer with no `noteIndex` (older rows) or sent before the first note
 *   keeps its place above the whole response (`leading`).
 * - A steer sent after `noteIndex` notes follows note `noteIndex`.
 * - A steer from an older build that recorded a draft offset (`offset > 0`)
 *   follows the notes (`inline`).
 *
 * The last note is not repeated when it is also the answer (a turn that ended
 * after narration promotes its final note to the answer).
 */
export function interleaveProgressNotes<T extends { offset: number; noteIndex?: number }>(
  notes: readonly string[],
  corrections: readonly T[],
  answer: string,
): { leading: T[]; timeline: ProgressTimelineItem<T>[]; inline: T[] } {
  const visible = notes.filter((note) => note.trim());
  if (visible.length && answer.trim() && visible[visible.length - 1].trim() === answer.trim()) {
    visible.pop();
  }
  const leading: T[] = [];
  const inline: T[] = [];
  const after = new Map<number, T[]>();
  for (const correction of corrections) {
    if (correction.offset > 0) {
      inline.push(correction);
      continue;
    }
    const index = correction.noteIndex;
    if (typeof index !== "number" || index <= 0 || visible.length === 0) {
      leading.push(correction);
      continue;
    }
    const slot = Math.min(index, visible.length);
    after.set(slot, [...(after.get(slot) ?? []), correction]);
  }
  const timeline: ProgressTimelineItem<T>[] = [];
  visible.forEach((text, i) => {
    timeline.push({ kind: "note", key: `note-${i}`, text });
    for (const correction of after.get(i + 1) ?? []) timeline.push({ kind: "correction", correction });
  });
  return { leading, timeline, inline };
}
