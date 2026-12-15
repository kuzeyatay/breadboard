"use client";

import { useCallback, useMemo, useState, type ReactNode, type RefObject } from "react";
import {
  isChatHighlightColor,
  normalizeChatHighlightNote,
  type ChatHighlightColor,
} from "@/lib/chat-highlights";
import { chatQuestionSelections, chatTextSelectionsOverlap, normalizeChatTextSelectionReference, wholeMessageReply, type ChatTextSelectionReference } from "@/lib/chat-text-selection";
import type { ChatTokenUsage } from "@/lib/chat-token-usage";
import { reusableChatAttachments, type ChatAttachment, type ChatMessageAttachment } from "@/lib/chat-attachments";
import type { VerificationSummary } from "@/lib/hermes/evidence";
import type { ChatTextAnnotation } from "./chat-markdown";
import { ChatSelectionMenu, InlineSelectionAnswerPopover, type ChatTextSelectionCandidate, type FloatingAnchorRect } from "./chat-text-selection-ui";
import { TextHighlightSaveStatus } from "./text-highlight-save-status";
import { useTextHighlights } from "./use-text-highlights";

export interface SelectableChatMessage {
  id: string;
  starMessageId?: string;
  role: "user" | "assistant";
  content: string;
  attachments?: ChatMessageAttachment[];
  thinking?: string;
  progressNotes?: string[];
  textSelection?: ChatTextSelectionReference;
  usage?: ChatTokenUsage;
  responseDurationMs?: number;
  responseCompletedAt?: string;
  verification?: VerificationSummary;
  createdAt?: string;
  pending?: boolean;
}

type Highlight = ChatTextSelectionReference & { color?: ChatHighlightColor; note?: string };
type OpenAnswer = { id: string; anchor: FloatingAnchorRect; newQuestion?: number };
type SelectionThread = { selection: ChatTextSelectionReference; question?: string; attachments?: ChatAttachment[]; answer?: SelectableChatMessage;
  /** Every question asked on this highlight, oldest first (the last is this one). */
  attempts?: SelectionThread[] };
const EMPTY_ANNOTATIONS: readonly ChatTextAnnotation[] = [];

function normalizeSelections(value: unknown): ChatTextSelectionReference[] {
  return Array.isArray(value) ? value.flatMap(item => {
    const selection = normalizeChatTextSelectionReference(item);
    return selection ? [selection] : [];
  }) : [];
}

function normalizeHighlights(value: unknown): Highlight[] {
  return Array.isArray(value) ? value.flatMap(item => {
    const selection = normalizeChatTextSelectionReference(item);
    if (!selection || !item || typeof item !== "object") return [];
    const note = normalizeChatHighlightNote("note" in item ? item.note : undefined);
    const color = "color" in item && isChatHighlightColor(item.color) ? item.color : undefined;
    if (!color && !note) return [];
    return [{ ...selection, ...(color ? { color } : {}), ...(note ? { note } : {}) }];
  }) : [];
}

function normalizeDeleted(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

function selectionReference(candidate: ChatTextSelectionCandidate, mode: "chat" | "inline"): ChatTextSelectionReference {
  return { id: crypto.randomUUID(), mode, sourceMessageId: candidate.sourceMessageId,
    start: candidate.start, end: candidate.end, quote: candidate.quote, prefix: candidate.prefix, suffix: candidate.suffix };
}

/** Shared selection controls for assistant surfaces; the host owns turn dispatch. */
export function useTextSelectionController({ scope, conversationId, canStar, persistDraft = true, suggestionModel, renderArtifacts, messages, busy, concurrentInline = false, composerRef, onAsk, onStop, onBeginQuestion, onOpenChatQuestion }: {
  scope: string | null;
  conversationId?: string;
  canStar?: boolean;
  persistDraft?: boolean;
  suggestionModel?: string;
  renderArtifacts?: (answerMessageId: string) => ReactNode;
  messages: readonly SelectableChatMessage[];
  busy: boolean;
  concurrentInline?: boolean;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  onAsk: (question: string, selection: ChatTextSelectionReference, attachments: readonly ChatAttachment[]) => void;
  onStop: (selectionId: string) => void;
  onBeginQuestion: () => void;
  onOpenChatQuestion: (selectionId: string) => void;
}) {
  const [highlights, setHighlights, highlightError] = useTextHighlights(scope ? `breadboard:chat-highlights:${scope}` : null, normalizeHighlights);
  const [savedSelections, setSavedSelections, selectionError] = useTextHighlights(scope ? `breadboard:inline-selections:${scope}` : null, normalizeSelections);
  const [deleted, setDeleted, deletedError] = useTextHighlights(scope ? `breadboard:deleted-inline-selections:${scope}` : null, normalizeDeleted);
  const [menu, setMenu] = useState<ChatTextSelectionCandidate | null>(null);
  const [composerSelection, setComposerSelection] = useState<ChatTextSelectionReference | null>(null);
  const [openAnswers, setOpenAnswers] = useState<OpenAnswer[]>([]);
  const [previousScope, setPreviousScope] = useState(scope);
  if (previousScope !== scope) {
    setPreviousScope(scope);
    setMenu(null);
    setComposerSelection(null);
    setOpenAnswers([]);
  }

  const threads = useMemo(() => {
    const result = new Map<string, SelectionThread>();
    for (const selection of savedSelections) {
      if (!deleted.includes(selection.id)) result.set(selection.id, { selection });
    }
    let pending: string | undefined;
    for (const message of messages) {
      const selection = message.textSelection;
      if (message.role === "user") {
        pending = selection?.mode === "inline" ? selection.id : undefined;
        if (pending && selection && !deleted.includes(pending)) {
          // Asking again keeps the earlier pair as a branch, like chat edits.
          const previous = result.get(pending);
          const earlier = previous && (previous.question !== undefined || previous.answer)
            ? [...(previous.attempts ?? []), { ...previous, attempts: undefined }] : undefined;
          result.set(pending, {
            selection, question: message.content,
            attachments: reusableChatAttachments(message.attachments).filter(item => !item.context),
            attempts: earlier,
          });
        }
      } else {
        const id = selection?.mode === "inline" ? selection.id : pending;
        const thread = id ? result.get(id) : undefined;
        if (thread) thread.answer = message;
        pending = undefined;
      }
    }
    for (const thread of result.values()) {
      if (thread.attempts) thread.attempts = [...thread.attempts, thread];
    }
    return result;
  }, [deleted, messages, savedSelections]);

  const chatSelections = useMemo(() => chatQuestionSelections(messages, composerSelection), [messages, composerSelection]);
  const annotations = useMemo(() => {
    const result = new Map<string, ChatTextAnnotation[]>();
    const add = (selection: ChatTextSelectionReference, annotation: ChatTextAnnotation) => {
      const list = result.get(selection.sourceMessageId) ?? [];
      list.push(annotation);
      result.set(selection.sourceMessageId, list);
    };
    for (const selection of chatSelections.values()) add(selection, { ...selection, kind: "chat" });
    for (const highlight of highlights) add(highlight, { ...highlight, kind: "highlight" });
    for (const { selection } of threads.values()) add(selection, { ...selection, kind: "answer" });
    return result;
  }, [chatSelections, highlights, threads]);

  const retainParents = useCallback((current: OpenAnswer[], sourceId: string) => {
    const parent = current.findIndex(open => threads.get(open.id)?.answer?.id === sourceId);
    return parent < 0 ? [] : current.slice(0, parent + 1);
  }, [threads]);

  const openAnnotation = useCallback((id: string, anchor: FloatingAnchorRect, toggle = true) => {
    if (chatSelections.has(id)) {
      setMenu(null);
      setOpenAnswers([]);
      window.getSelection()?.removeAllRanges();
      if (messages.some(message => message.role === "user" && message.textSelection?.id === id)) onOpenChatQuestion(id);
      else {
        onBeginQuestion();
        window.setTimeout(() => composerRef.current?.focus(), 0);
      }
      return;
    }
    const highlight = highlights.find(item => item.id === id);
    const thread = threads.get(id);
    if (highlight) {
      setOpenAnswers(current => retainParents(current, highlight.sourceMessageId));
      setMenu({ ...highlight, anchor });
    } else if (thread) {
      setMenu(null);
      const openIndex = openAnswers.findIndex(answer => answer.id === id);
      if (toggle && openIndex >= 0) {
        setOpenAnswers(current => current.slice(0, openIndex));
        window.getSelection()?.removeAllRanges();
        return;
      }
      setOpenAnswers(current => [...retainParents(current, thread.selection.sourceMessageId), { id, anchor }]);
    }
    window.getSelection()?.removeAllRanges();
  }, [chatSelections, messages, onOpenChatQuestion, composerRef, highlights, onBeginQuestion, openAnswers, retainParents, threads]);

  const receiveSelection = useCallback((selection: ChatTextSelectionCandidate) => {
    if (!scope) return;
    const answer = annotations.get(selection.sourceMessageId)?.find(item => item.kind === "answer" && chatTextSelectionsOverlap(item, selection));
    if (answer) { openAnnotation(answer.id, selection.anchor, false); return; }
    setOpenAnswers(current => retainParents(current, selection.sourceMessageId));
    setMenu(selection);
  }, [annotations, openAnnotation, retainParents, scope]);

  const closeMenu = useCallback(() => setMenu(null), []);
  function clearMenu() {
    setMenu(null);
    window.getSelection()?.removeAllRanges();
  }
  function removeOverlapping(selection: ChatTextSelectionCandidate | ChatTextSelectionReference) {
    setHighlights(current => current.filter(item => item.sourceMessageId !== selection.sourceMessageId || !chatTextSelectionsOverlap(item, selection)));
  }
  function highlight(color: ChatHighlightColor) {
    if (!menu) return;
    setHighlights(current => {
      const existing = current.find(item => item.sourceMessageId === menu.sourceMessageId && chatTextSelectionsOverlap(item, menu));
      const selection = { ...selectionReference(menu, "chat"), ...(existing ? { id: existing.id } : {}) };
      return [
        ...current.filter(item => item.sourceMessageId !== selection.sourceMessageId || !chatTextSelectionsOverlap(item, selection)),
        { ...selection, color, ...(existing?.note ? { note: existing.note } : {}) },
      ];
    });
    clearMenu();
  }
  function saveNote(value: string | null) {
    if (!menu) return;
    const note = normalizeChatHighlightNote(value);
    setHighlights(current => {
      const existing = current.find(item => item.sourceMessageId === menu.sourceMessageId && chatTextSelectionsOverlap(item, menu));
      if (!note && !existing) return current;
      const selection = { ...selectionReference(menu, "chat"), ...(existing ? { id: existing.id } : {}) };
      const withoutOverlap = current.filter(item => item.sourceMessageId !== selection.sourceMessageId || !chatTextSelectionsOverlap(item, selection));
      if (!note && existing) {
        if (!existing.color) return withoutOverlap;
        const withoutNote = { ...existing };
        delete withoutNote.note;
        return [...withoutOverlap, withoutNote];
      }
      return [...withoutOverlap, {
        ...selection,
        ...(existing?.color ? { color: existing.color } : {}),
        note,
      }];
    });
    clearMenu();
  }
  function cancelQuestion() {
    if (composerSelection && !threads.get(composerSelection.id)?.question) {
      setSavedSelections(current => current.filter(item => item.id !== composerSelection.id));
    }
    setComposerSelection(null);
  }
  function beginQuestion(mode: "chat" | "inline") {
    if (!menu) return;
    const selection = selectionReference(menu, mode);
    if (mode === "inline") {
      removeOverlapping(selection);
      setSavedSelections(current => [...current, selection]);
      setOpenAnswers(current => [...retainParents(current, selection.sourceMessageId), { id: selection.id, anchor: menu.anchor }]);
    } else {
      cancelQuestion();
      setOpenAnswers([]);
      setComposerSelection(selection);
      onBeginQuestion();
      window.setTimeout(() => composerRef.current?.focus(), 0);
    }
    clearMenu();
  }
  const replyToMessage = useCallback((sourceMessageId: string) => {
    // The row may still be revealing its last few lines when actions appear.
    const source = messages.find(message => message.id === sourceMessageId && message.role === "assistant");
    const selection = source && wholeMessageReply(sourceMessageId, source.content);
    if (!selection) return;
    setMenu(null);
    setOpenAnswers([]);
    setComposerSelection(selection);
    onBeginQuestion();
    window.getSelection()?.removeAllRanges();
    window.setTimeout(() => composerRef.current?.focus(), 0);
  }, [composerRef, messages, onBeginQuestion]);

  function deleteAnswer(id: string) {
    setSavedSelections(current => current.filter(item => item.id !== id));
    setDeleted(current => [...new Set([...current, id])]);
    setOpenAnswers(current => current.slice(0, current.findIndex(item => item.id === id)));
    setComposerSelection(current => current?.id === id ? null : current);
  }

  // An answer keeps one reply card. Its questions switch like chat branches.
  const replyThreadFor = useCallback((answerMessageId: string | undefined) => answerMessageId
    ? [...threads.values()].find(thread =>
      thread.selection.wholeMessage && thread.selection.sourceMessageId === answerMessageId)
    : undefined, [threads]);
  const replyCountFor = useCallback((answerMessageId: string | undefined) => {
    const thread = replyThreadFor(answerMessageId);
    return thread ? thread.attempts?.length ?? (thread.question === undefined ? 0 : 1) : 0;
  }, [replyThreadFor]);
  const replyToAnswer = useCallback((reply: ChatTextSelectionReference, anchor: FloatingAnchorRect, again = false) => {
    // Reply opens the answer's reply card, or closes it when it is already
    // open. "Reply again" asks another question on that same card.
    const existing = replyThreadFor(reply.sourceMessageId);
    const selection = existing?.selection ?? reply;
    if (!existing) setSavedSelections(current => [...current, selection]);
    setMenu(null);
    setOpenAnswers(current => {
      const openIndex = current.findIndex(open => open.id === selection.id);
      if (openIndex >= 0 && !again) return current.slice(0, openIndex);
      return [...retainParents(current, selection.sourceMessageId),
        { id: selection.id, anchor, newQuestion: again && existing?.question !== undefined ? Date.now() : undefined }];
    });
    window.getSelection()?.removeAllRanges();
  }, [replyThreadFor, retainParents, setSavedSelections]);
  // Which earlier question/answer pair a highlight shows; absent = the newest.
  const [attemptChoice, setAttemptChoice] = useState<Record<string, number>>({});

  const selectedHighlight = menu ? highlights.find(item => item.sourceMessageId === menu.sourceMessageId && chatTextSelectionsOverlap(item, menu)) : undefined;
  const lastMessage = messages.at(-1);
  const overlays = <>
    <TextHighlightSaveStatus error={highlightError ?? selectionError ?? deletedError} />
    {menu && <ChatSelectionMenu selection={menu} highlighted={Boolean(selectedHighlight?.color)} highlightColor={selectedHighlight?.color}
      onHighlightColor={highlight} onRemoveHighlight={() => { removeOverlapping(menu); clearMenu(); }}
      note={selectedHighlight?.note} onSaveNote={saveNote}
      onAskInChat={() => beginQuestion("chat")} onAskHere={() => beginQuestion("inline")} onClose={closeMenu} />}
    {openAnswers.map((open, index) => {
      const latest = threads.get(open.id);
      if (!latest) return null;
      const latestPending = concurrentInline ? latest.answer?.pending === true : busy && lastMessage?.textSelection?.id === open.id;
      const attempts = latestPending ? undefined : latest.attempts;
      const attemptIndex = attempts ? Math.min(attemptChoice[open.id] ?? attempts.length - 1, attempts.length - 1) : 0;
      const thread = attempts?.[attemptIndex] ?? latest;
      const pending = latestPending;
      const showAttempt = (next: number) => setAttemptChoice(current => ({ ...current, [open.id]: next }));
      return <InlineSelectionAnswerPopover key={open.id} anchor={open.anchor} selection={thread.selection} question={thread.question}
        branch={attempts && attempts.length > 1 ? { current: attemptIndex + 1, total: attempts.length,
          onPrevious: () => showAttempt(Math.max(0, attemptIndex - 1)),
          onNext: () => showAttempt(Math.min(attempts.length - 1, attemptIndex + 1)) } : undefined}
        newQuestionRequest={open.newQuestion}
        suggestionSelection={thread.selection} suggestionModel={suggestionModel}
        persistDraft={persistDraft}
        questionAttachments={thread.attachments}
        answer={thread.answer?.content} answerMessageId={thread.answer?.id}
        conversationId={conversationId} canStar={canStar} starMessageId={thread.answer?.starMessageId}
        reasoning={thread.answer?.thinking} progressNotes={thread.answer?.progressNotes}
        artifacts={thread.answer?.id ? renderArtifacts?.(thread.answer.id) : undefined}
        onReply={concurrentInline || !busy ? replyToAnswer : undefined}
        replyCount={replyCountFor(thread.answer?.id)}
        pending={pending}
        usage={thread.answer?.usage} responseDurationMs={thread.answer?.responseDurationMs} startedAt={thread.answer?.createdAt}
        responseCompletedAt={thread.answer?.responseCompletedAt} verification={thread.answer?.verification}
        annotations={thread.answer ? annotations.get(thread.answer.id) ?? EMPTY_ANNOTATIONS : EMPTY_ANNOTATIONS}
        onSelection={receiveSelection} onOpenAnnotation={openAnnotation} onStop={() => onStop(open.id)}
        onAskAgain={(concurrentInline ? !pending : !busy) ? (question, attachments) => {
          setAttemptChoice(current => { const next = { ...current }; delete next[open.id]; return next; });
          onAsk(question, thread.selection, attachments);
        } : undefined}
        onClose={() => setOpenAnswers(current => current.slice(0, index))} onDelete={() => deleteAnswer(open.id)} />;
    })}
  </>;
  return { annotations, receiveSelection, openAnnotation, replyToMessage, replyToAnswer, replyCountFor, composerSelection, cancelQuestion,
    clearComposerSelection: () => setComposerSelection(null), restoreComposerSelection: setComposerSelection, overlays };
}
