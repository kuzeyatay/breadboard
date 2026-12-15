import { sentBubbleRef } from "./sent-message-entrance.ts";
import type { ChatMessageAttachment } from "./chat-attachments.ts";
import type { ChatTextSelectionReference } from "./chat-text-selection.ts";

interface SteerAttachments {
  attachments?: readonly ChatMessageAttachment[];
  attachmentNames?: readonly string[];
}

export interface CourseCorrectionBoundary extends SteerAttachments {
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

interface TurnMessage extends SteerAttachments {
  role: string;
  content: string;
  id?: string;
  clientMessageId?: string;
  clientRequestId?: string;
  courseCorrection?: boolean;
  courseCorrectionTargetClientMessageId?: string;
  courseCorrectionOffset?: number;
  courseCorrectionNoteIndex?: number;
  courseCorrectionPending?: boolean;
  clarificationAnswer?: boolean;
  textSelection?: ChatTextSelectionReference;
  inlineSelection?: unknown;
  modelChange?: unknown;
  pending?: boolean;
}

function isSteer(message: TurnMessage) {
  return message.role === "user" &&
    (message.courseCorrection === true || message.clientMessageId?.startsWith("steer:") === true);
}

function isTurnMessage(message: TurnMessage) {
  return !message.inlineSelection && message.textSelection?.mode !== "inline" &&
    !message.modelChange && !isSteer(message) &&
    !(message.role === "user" && isClarificationAnswerMessage(message));
}

/** Only an unanswered prompt needs a placeholder. A steer can follow its answer in storage. */
export function unansweredPrompt<T extends TurnMessage>(messages: readonly T[]): T | undefined {
  const last = messages.findLast(isTurnMessage);
  if (last?.role !== "user") return undefined;
  // Old history mirrors appended the steer as an unmarked user row.
  if (!last.clientMessageId && messages.findLast(message =>
    message.role === "assistant" && isTurnMessage(message))?.pending) return undefined;
  return last;
}

/**
 * Live Garden streams put corrections before their answer. The saved history
 * can put them after it. Use the turn id first and the surrounding turn for
 * older rows, never attaching the same bubble to two adjacent answers.
 */
export function indexCourseCorrections(
  messages: readonly TurnMessage[],
  held: readonly CourseCorrectionBoundary[] = [],
) {
  const byAssistantIndex = new Map<number, CourseCorrectionBoundary[]>();
  const hiddenMessageIndices = new Set<number>();
  const targets = new Map<string, number>();
  let lastAssistant = -1;
  messages.forEach((message, index) => {
    if (message.role !== "assistant" || !isTurnMessage(message)) return;
    if (message.clientMessageId) targets.set(message.clientMessageId, index);
    lastAssistant = index;
  });

  const seen = new Map<string, CourseCorrectionBoundary>();
  const add = (index: number, correction: CourseCorrectionBoundary) => {
    const existing = seen.get(correction.id);
    if (existing) {
      // A poll can include both an optimistic row and its receipt. A receipt
      // settles the bubble even if only the local copy has preview bytes.
      if (!correction.pending) {
        delete existing.pending;
        existing.noteIndex = correction.noteIndex ?? existing.noteIndex;
        existing.offset = correction.offset;
      }
      if ((correction.attachments?.length ?? 0) > (existing.attachments?.length ?? 0)) {
        existing.attachments = correction.attachments;
      }
      existing.attachmentNames ??= correction.attachmentNames;
      existing.textSelection ??= correction.textSelection;
      return;
    }
    seen.set(correction.id, correction);
    const group = byAssistantIndex.get(index) ?? [];
    group.push(correction);
    byAssistantIndex.set(index, group);
  };
  let previous = -1;
  let next = 0;
  messages.forEach((message, index) => {
    if (isTurnMessage(message)) {
      previous = index;
      return;
    }
    if (message.role !== "user") return;
    if (isClarificationAnswerMessage(message)) {
      hiddenMessageIndices.add(index);
      return;
    }
    if (!isSteer(message) || message.textSelection?.mode === "inline" || message.inlineSelection) return;
    const target = message.courseCorrectionTargetClientMessageId;
    let owner = target ? targets.get(target) : undefined;
    if (owner === undefined) {
      next = Math.max(next, index + 1);
      while (next < messages.length && !isTurnMessage(messages[next])) next++;
      const adjacent = messages[previous]?.role === "assistant" ? previous : next;
      const candidate = messages[adjacent];
      // An unmatched message remains visible until its answer arrives.
      if (candidate?.role !== "assistant" ||
          (target && candidate.clientMessageId && candidate.clientMessageId !== target)) return;
      owner = adjacent;
    }
    hiddenMessageIndices.add(index);
    add(owner, {
      id: message.clientMessageId ?? (message.clientRequestId ? `steer:${message.clientRequestId}` : message.id ?? `steer-${index}`),
      bubbleRef: sentBubbleRef(message),
      content: message.content,
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      ...(message.attachmentNames?.length ? { attachmentNames: message.attachmentNames } : {}),
      offset: message.courseCorrectionOffset ?? 0,
      ...(message.courseCorrectionPending ? { pending: true } : {}),
      ...(message.courseCorrectionNoteIndex !== undefined ? { noteIndex: message.courseCorrectionNoteIndex } : {}),
      ...(message.textSelection ? { textSelection: message.textSelection } : {}),
    });
  });
  // While dispatch or an earlier delivery is pending there may be no local
  // stream to own this bubble. The queue retains it until acknowledgement.
  for (const correction of held) {
    if (lastAssistant >= 0) add(lastAssistant, { ...correction });
  }
  return { byAssistantIndex, hiddenMessageIndices };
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
