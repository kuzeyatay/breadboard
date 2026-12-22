"use client";

// Messages typed while a conversation is still working. Every chat surface
// funnels its composer's mid-run sends here instead of dropping them: the
// message joins a visible queue above the composer, can be edited, reordered,
// deleted, or steered: applied to the working response as a course correction.
// Steer is never refused. A turn that cannot take the correction this instant
// (its first message is still being dispatched, an agent card owns the run)
// holds it and shows that it is waiting; if the turn ends first, the message
// is simply the next one sent. Whatever is still queued when the run settles
// is sent as ordinary follow-up messages, oldest first.
//
// Extracted from the agent runtime panel so the garden workspace chat, the
// garden assistant, and the knowledge terminal queue and steer exactly the way
// the dashboard terminal does.

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { Maximize2 } from "lucide-react";
import { attachmentOnlyMessageText, chatMessageAttachments, type ChatAttachment } from "@/lib/chat-attachments.ts";
import type { CourseCorrectionBoundary } from "@/lib/steered-response";
import type { ChatTextSelectionReference } from "@/lib/chat-text-selection.ts";
import { QuotedChatSelection } from "../chat-text-selection-ui";
import { emptyFollowUps, readFollowUps, retainFollowUp, subscribeFollowUps, updateFollowUps, type QueuedFollowUp } from "@/lib/chat-follow-up-queue";
export type { QueuedFollowUp } from "@/lib/chat-follow-up-queue";

interface DeletedFollowUp {
  item: QueuedFollowUp;
  conversationKey: string | null;
  index: number;
  previousId?: string;
  nextId?: string;
}

export function reorderQueuedFollowUps(
  items: QueuedFollowUp[],
  sourceId: string,
  targetId: string,
): QueuedFollowUp[] {
  if (sourceId === targetId) return items;
  const sourceIndex = items.findIndex((item) => item.id === sourceId);
  const targetIndex = items.findIndex((item) => item.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0) return items;

  const next = [...items];
  const [moved] = next.splice(sourceIndex, 1);
  next.splice(targetIndex, 0, moved);
  return next;
}

/** Put a queued message back where it was originally composed. */
export function restoreQueuedFollowUpDraft(
  text: string,
  onChange: (value: string) => void,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
): void {
  onChange(text);
  window.requestAnimationFrame(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(text.length, text.length);
  });
}

interface Options {
  /** The active conversation; null while the chat is an unsaved draft. */
  conversationKey: string | null;
  /** Anything still working on this conversation holds the queue. */
  runInFlight: boolean;
  /** A chat turn that can take a mid-run correction is active. */
  steerableRunActive: boolean;
  /** The active run is being stopped; steering it would race the stop. */
  stopping?: boolean;
  /**
   * An external agent run is holding the queue. Only used to explain why the
   * Steer control is unavailable: an agent card owns its own run, so the
   * queued message waits for it rather than trying to redirect it.
   */
  externalRunActive?: boolean;
  /**
   * Apply one queued message to the active response as a course correction.
   * Resolves false when the run ended first; the message stays queued and
   * sends when the queue drains. Omitted on surfaces that cannot steer.
   */
  onSteer?: (
    text: string,
    attachments: readonly ChatAttachment[],
    textSelection?: ChatTextSelectionReference,
    /** Stable identity of this steer; a retry after a reload reuses it. */
    requestId?: string,
  ) => Promise<boolean>;
  /**
   * `onSteer` takes a correction at any point of a working turn, draws it in
   * the transcript itself the moment it is called, and holds it until the
   * runtime can apply it. The queue then calls it as soon as Steer is pressed
   * and hides the row while it is out, instead of waiting for a run id.
   */
  steerHolds?: boolean;
  /** Saved corrections can arrive from history before their acknowledgement. */
  messages?: readonly { clientMessageId?: string; courseCorrectionPending?: boolean }[];
  /** Remove a queued message and restore all of it to this surface's composer. */
  onRestoreDraft: (
    text: string,
    attachments: readonly ChatAttachment[],
    textSelection?: ChatTextSelectionReference,
  ) => void;
  /** Send one queued message as an ordinary follow-up once the run settles. */
  onSendQueued: (
    text: string,
    attachments: readonly ChatAttachment[],
    textSelection?: ChatTextSelectionReference,
  ) => Promise<void>;
}

export function useQueuedFollowUps({
  conversationKey,
  runInFlight,
  steerableRunActive,
  stopping = false,
  externalRunActive = false,
  onSteer,
  steerHolds = false,
  messages,
  onRestoreDraft,
  onSendQueued,
}: Options): {
  queueFollowUp: (
    text: string,
    attachments?: readonly ChatAttachment[],
    textSelection?: ChatTextSelectionReference,
    /** `steer`: steer the working answer with it at once, as if Steer were pressed. */
    options?: { steer?: boolean },
  ) => void;
  steerNext: () => void;
  headerContent: ReactNode | undefined;
  pendingSteers: readonly CourseCorrectionBoundary[];
} {
  const draftKey = useId();
  const queueKey = conversationKey ?? draftKey;
  const queueKeyRef = useRef(queueKey);
  queueKeyRef.current = queueKey;
  const queuedFollowUps = useSyncExternalStore(subscribeFollowUps, () => readFollowUps(queueKey), () => emptyFollowUps);
  const setQueuedFollowUps = useCallback((update: (items: QueuedFollowUp[]) => QueuedFollowUp[]) =>
    updateFollowUps(queueKey, update), [queueKey]);
  useEffect(() => {
    if (!conversationKey) return;
    const draft = readFollowUps(draftKey);
    if (!draft.length) return;
    updateFollowUps(draftKey, () => emptyFollowUps);
    updateFollowUps(conversationKey, items => [...draft.map(item => ({ ...item, conversationKey })), ...items]);
  }, [conversationKey, draftKey]);
  const [deletedFollowUps, setDeletedFollowUps] = useState<DeletedFollowUp[]>([]);
  const queueRef = useRef<HTMLDivElement>(null);
  // Steers handed to `onSteer` and not answered yet.
  const [applyingSteerIds, setApplyingSteerIds] = useState<readonly string[]>([]);
  const applyingSteerIdsRef = useRef<readonly string[]>([]);
  const [sendingKeys, setSendingKeys] = useState<readonly string[]>([]);
  const applyingHere = queuedFollowUps.some(item => applyingSteerIds.includes(item.id));
  // Steer pressed while the turn could not take a correction yet: the request
  // is held, oldest first, and applied the moment the turn can take it.
  const [requestedSteerIds, setRequestedSteerIds] = useState<readonly string[]>([]);
  const [draggedQueuedId, setDraggedQueuedId] = useState<string | null>(null);
  const [dragOverQueuedId, setDragOverQueuedId] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<
    Extract<ChatAttachment, { type: "image" }> | null
  >(null);
  useEffect(() => {
    if (!previewImage) return;
    function closePreview(event: KeyboardEvent) {
      if (event.key === "Escape") setPreviewImage(null);
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", closePreview);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", closePreview);
    };
  }, [previewImage]);

  // A queued steer already saved during a reload must never drain as another
  // ordinary prompt. Optimistic bubbles are not proof of delivery.
  const acknowledged = useMemo(() => {
    const ids = new Set<string>();
    if (queuedFollowUps.some(item => item.steerRequestId)) {
      for (const message of messages ?? []) {
        if (message.clientMessageId?.startsWith("steer:") && !message.courseCorrectionPending) {
          ids.add(message.clientMessageId.slice(6));
        }
      }
    }
    return ids;
  }, [messages, queuedFollowUps]);
  useEffect(() => {
    if (!acknowledged.size) return;
    setQueuedFollowUps(current => {
      const remaining = current.filter(item => !item.steerRequestId || !acknowledged.has(item.steerRequestId));
      return remaining.length === current.length ? current : remaining;
    });
  }, [acknowledged, setQueuedFollowUps]);

  const chatSteer = Boolean(onSteer) && runInFlight && !stopping &&
    (steerableRunActive || !externalRunActive);
  const pendingSteers = useMemo(() => {
    if (!chatSteer || steerHolds) return [];
    // The Garden can be showing a restored turn without owning its stream.
    // Draw every request immediately, including while awaiting a run id.
    const order = new Map([...applyingSteerIds, ...requestedSteerIds].map((id, index) => [id, index]));
    const ordered = queuedFollowUps.filter(item => item.steerRequestId)
      .sort((a, b) => (order.get(a.id) ?? order.size) - (order.get(b.id) ?? order.size));
    return ordered.flatMap((item): CourseCorrectionBoundary[] =>
      item.steerRequestId && !acknowledged.has(item.steerRequestId) ? [{
        id: `steer:${item.steerRequestId}`,
        content: item.text || attachmentOnlyMessageText(item.attachments.filter(file => file.context !== "pdf")),
        ...(item.attachments.length ? {
          attachments: chatMessageAttachments(item.attachments),
          attachmentNames: item.attachments.map(file => file.name),
        } : {}),
        offset: 0,
        pending: true,
        textSelection: item.textSelection,
      }] : []);
  }, [acknowledged, applyingSteerIds, chatSteer, queuedFollowUps, requestedSteerIds, steerHolds]);
  const visibleQueued = queuedFollowUps.filter(
    (item) =>
      (item.conversationKey === null || item.conversationKey === conversationKey) &&
      !(item.steerRequestId && (acknowledged.has(item.steerRequestId) || chatSteer)) &&
      !applyingSteerIds.includes(item.id),
  );
  // Use the conversation at deletion time, including for untagged draft
  // messages, so undo cannot recover another chat's deleted input here.
  const lastDeleted = deletedFollowUps.findLast(
    (entry) => entry.conversationKey === conversationKey,
  );

  useEffect(() => {
    if (!previewImage) return;
    const imageStillVisible = visibleQueued.some((item) =>
      item.attachments.some((attachment) => attachment === previewImage),
    );
    if (!imageStillVisible) setPreviewImage(null);
  }, [previewImage, visibleQueued]);

  useEffect(() => {
    if (runInFlight || applyingHere || sendingKeys.includes(queueKey)) return;
    const mine = (item: QueuedFollowUp) =>
      item.conversationKey === null ||
      item.conversationKey === conversationKey;
    // A message Steer was pressed on was meant for right now: it goes first.
    const next =
      requestedSteerIds.map(id => queuedFollowUps.find(item => mine(item) && item.id === id)).find(Boolean) ??
      queuedFollowUps.find(item => mine(item) && item.steerRequestId) ??
      queuedFollowUps.find(mine);
    if (!next || next.sendFailed || !readFollowUps(queueKey).some(item => item.id === next.id)) return;
    setQueuedFollowUps((current) =>
      current.filter((item) => item.id !== next.id),
    );
    setSendingKeys(keys => [...keys, queueKey]);
    void (async () => {
      try {
        await onSendQueued(next.text, next.attachments, next.textSelection);
      } catch {
        // The user may already be drafting another message or viewing another
        // chat. Keep the exact row in its own queue without auto-retrying it.
        retainFollowUp(queueKey, { ...next, steerRequestId: undefined, sendFailed: true }, "first");
      } finally {
        setSendingKeys(keys => keys.filter(key => key !== queueKey));
      }
    })();
  }, [
    applyingHere,
    conversationKey,
    onSendQueued,
    queuedFollowUps,
    queueKey,
    requestedSteerIds,
    setQueuedFollowUps,
    runInFlight,
    sendingKeys,
  ]);

  // Whether `onSteer` can be called this instant. A surface that holds its own
  // steers takes one at any point of a working chat turn; the others need the
  // run to exist first. An agent card's run, or a run being stopped, never can.
  const canSteerNow = Boolean(onSteer) && steerableRunActive && !stopping;

  async function deliverSteer(item: QueuedFollowUp) {
    if (!onSteer || applyingSteerIdsRef.current.includes(item.id) ||
        (item.steerRequestId && acknowledged.has(item.steerRequestId))) return;
    // A steer can outlive the queue it was pressed in: a brand-new chat gets
    // its conversation while the steer is held, which moves its queued rows
    // from the draft queue to the conversation's. Settle the row wherever it
    // lives now, or it would be sent a second time as a follow-up.
    const settle = (update: (items: QueuedFollowUp[]) => QueuedFollowUp[]) => {
      for (const key of new Set([queueKey, draftKey, queueKeyRef.current])) {
        updateFollowUps(key, (current) =>
          current.some((candidate) => candidate.id === item.id) ? update(current) : current);
      }
    };
    const mark = (ids: readonly string[]) => {
      applyingSteerIdsRef.current = ids;
      setApplyingSteerIds(ids);
    };
    mark([...applyingSteerIdsRef.current, item.id]);
    const requestId = item.steerRequestId ?? crypto.randomUUID();
    if (!item.steerRequestId) {
      settle((current) => current.map((candidate) =>
        candidate.id === item.id ? { ...candidate, steerRequestId: requestId } : candidate));
    }
    let accepted = false;
    try {
      accepted = await onSteer(item.text, item.attachments, item.textSelection, requestId);
    } catch {
      // Whatever went wrong, the message is not lost: it stays queued.
    }
    if (accepted) {
      settle((current) => current.filter((candidate) => candidate.id !== item.id));
    } else {
      // The turn ended before it could take the correction. The message was
      // meant for right now, so it is the next one sent.
      settle((current) => {
        const index = current.findIndex((candidate) => candidate.id === item.id);
        const next = [...current];
        const [row] = next.splice(index, 1);
        // No longer a steer: an ordinary follow-up from here on.
        const { steerRequestId: _spent, ...followUp } = row;
        void _spent;
        next.unshift({ ...followUp, sendFailed: false });
        return next;
      });
    }
    mark(applyingSteerIdsRef.current.filter((id) => id !== item.id));
  }

  useEffect(() => {
    if (requestedSteerIds.length === 0) return;
    if (!runInFlight) {
      // The turn ended first; the queue sends these as follow-ups, the
      // requested ones ahead of the rest.
      const requested = requestedSteerIds;
      setRequestedSteerIds([]);
      setQueuedFollowUps((current) => {
        const first = requested.flatMap((id) => current.filter((item) => item.id === id));
        if (first.length === 0) return current;
        return [
          ...first.map(({ steerRequestId: _spent, ...followUp }) => { void _spent; return followUp; }),
          ...current.filter((item) => !requested.includes(item.id)),
        ];
      });
      return;
    }
    if (!canSteerNow) return;
    // One at a time unless the surface holds its own steers, which keeps them
    // in order itself and shows each bubble at once.
    if (!steerHolds && applyingHere) return;
    const ready = steerHolds ? requestedSteerIds : requestedSteerIds.slice(0, 1);
    setRequestedSteerIds((current) => current.filter((id) => !ready.includes(id)));
    for (const id of ready) {
      const item = queuedFollowUps.find((candidate) => candidate.id === id);
      if (item) void deliverSteer(item);
    }
    // deliverSteer is recreated every render and reads only current state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyingHere, canSteerNow, queuedFollowUps, requestedSteerIds, runInFlight, steerHolds]);

  // A row that carries a steer identity had Steer pressed on it. After a page
  // reload that is all that is left of the request, so it is taken up again:
  // held if the turn cannot take it yet, sent as the next message otherwise.
  useEffect(() => {
    const adopted = queuedFollowUps.filter((item) =>
      item.steerRequestId && !acknowledged.has(item.steerRequestId) &&
      (item.conversationKey === null || item.conversationKey === conversationKey) &&
      !requestedSteerIds.includes(item.id) &&
      !applyingSteerIdsRef.current.includes(item.id));
    if (adopted.length === 0) return;
    setRequestedSteerIds((current) => [
      ...current,
      ...adopted.map((item) => item.id).filter((id) => !current.includes(id)),
    ]);
  }, [acknowledged, applyingSteerIds, conversationKey, queuedFollowUps, requestedSteerIds]);

  function applyingInCurrentQueue() {
    // Check the store as well as the ref: two sends can share a render, and
    // the previous chat can still be waiting on its own request.
    return readFollowUps(queueKey).some(row => applyingSteerIdsRef.current.includes(row.id));
  }

  function queueFollowUp(
    text: string,
    attachments: readonly ChatAttachment[] = [],
    textSelection?: ChatTextSelectionReference,
    options?: { steer?: boolean },
  ) {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    const item: QueuedFollowUp = {
      id: crypto.randomUUID(),
      text: trimmed,
      attachments: [...attachments],
      ...(textSelection ? { textSelection: { ...textSelection } } : {}),
      conversationKey,
      ...(options?.steer && onSteer && runInFlight ? { steerRequestId: crypto.randomUUID() } : {}),
    };
    setQueuedFollowUps((current) => [...current, item]);
    if (item.steerRequestId && canSteerNow && (steerHolds || !applyingInCurrentQueue())) {
      void deliverSteer(item);
    }
  }

  function applyQueuedSteer(item: QueuedFollowUp) {
    if (applyingSteerIdsRef.current.includes(item.id)) return;
    if (requestedSteerIds.includes(item.id)) {
      // Pressing again takes a request that has not gone out yet back.
      setRequestedSteerIds((current) => current.filter((id) => id !== item.id));
      setQueuedFollowUps((current) => current.map((candidate) => {
        if (candidate.id !== item.id || !candidate.steerRequestId) return candidate;
        const { steerRequestId: _withdrawn, ...plain } = candidate;
        void _withdrawn;
        return plain;
      }));
      return;
    }
    if (!runInFlight) {
      if (item.sendFailed) {
        setQueuedFollowUps(current => current.map(row =>
          row.id === item.id ? { ...row, sendFailed: false } : row));
      }
      return;
    }
    if (canSteerNow && (steerHolds || !applyingInCurrentQueue())) {
      void deliverSteer(item);
      return;
    }
    // Remembered with the row, so the request outlives a page reload.
    const steerRequestId = crypto.randomUUID();
    setQueuedFollowUps((current) => current.map((candidate) =>
      candidate.id === item.id ? { ...candidate, steerRequestId } : candidate));
    setRequestedSteerIds((current) => [...current, item.id]);
  }

  function steerNext() {
    // Applying a waiting row again would withdraw it. Skip it even when
    // an external run keeps that row visible in the queue.
    const next = visibleQueued.find(item => !item.steerRequestId && !requestedSteerIds.includes(item.id));
    if (next) applyQueuedSteer(next);
  }

  function editQueuedFollowUp(item: QueuedFollowUp) {
    setQueuedFollowUps((current) =>
      current.filter((candidate) => candidate.id !== item.id),
    );
    setRequestedSteerIds((current) => current.filter((id) => id !== item.id));
    onRestoreDraft(item.text, item.attachments, item.textSelection);
  }

  function deleteQueuedFollowUp(item: QueuedFollowUp) {
    const index = queuedFollowUps.findIndex((candidate) => candidate.id === item.id);
    if (index < 0 || applyingSteerIds.includes(item.id)) return;
    setDeletedFollowUps((current) => [
      ...current,
      {
        item,
        conversationKey,
        index,
        previousId: queuedFollowUps[index - 1]?.id,
        nextId: queuedFollowUps[index + 1]?.id,
      },
    ]);
    setQueuedFollowUps((current) =>
      current.filter((candidate) => candidate.id !== item.id),
    );
    setRequestedSteerIds((current) => current.filter((id) => id !== item.id));
    // The delete button is about to disappear. Keep keyboard focus in this
    // queue, even when its final row is removed, so Ctrl+Z reaches its undo.
    queueRef.current?.focus({ preventScroll: true });
  }

  function undoQueuedDeletion() {
    if (!lastDeleted) return;
    setDeletedFollowUps((current) => current.filter((entry) => entry !== lastDeleted));
    setQueuedFollowUps((current) => {
      if (current.some((item) => item.id === lastDeleted.item.id)) return current;
      const nextIndex = current.findIndex((item) => item.id === lastDeleted.nextId);
      const previousIndex = current.findIndex((item) => item.id === lastDeleted.previousId);
      // Anchor to a surviving neighbour if earlier messages have already sent.
      const index = nextIndex >= 0
        ? nextIndex
        : previousIndex >= 0
          ? previousIndex + 1
          : Math.min(lastDeleted.index, current.length);
      const next = [...current];
      next.splice(index, 0, lastDeleted.item);
      return next;
    });
    queueRef.current?.focus({ preventScroll: true });
  }

  function moveQueuedFollowUp(itemId: string, offset: -1 | 1) {
    const currentIndex = visibleQueued.findIndex((item) => item.id === itemId);
    const target = visibleQueued[currentIndex + offset];
    if (currentIndex < 0 || !target) return;
    setQueuedFollowUps((current) =>
      reorderQueuedFollowUps(current, itemId, target.id),
    );
  }

  function finishQueuedDrop(targetId: string) {
    if (draggedQueuedId) {
      setQueuedFollowUps((current) =>
        reorderQueuedFollowUps(current, draggedQueuedId, targetId),
      );
    }
    setDraggedQueuedId(null);
    setDragOverQueuedId(null);
  }

  const previewOverlay =
    previewImage && typeof document !== "undefined"
      ? createPortal(
          <div
            className="bb-viewer-overlay fixed z-[200] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm sm:p-8"
            role="dialog"
            aria-modal="true"
            aria-label={`Image preview: ${previewImage.name}`}
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setPreviewImage(null);
            }}
          >
            {/* Data URLs are local message payloads, not remote image URLs. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={previewImage.dataUrl}
              alt={previewImage.name}
              className="max-h-full max-w-full rounded-lg object-contain shadow-2xl"
            />
            <button
              type="button"
              onClick={() => setPreviewImage(null)}
              className="absolute right-4 top-4 grid h-10 w-10 place-items-center rounded-full border border-white/20 bg-black/55 text-white shadow-lg transition hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              aria-label="Close image preview"
            >
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8} aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>,
          document.body,
        )
      : null;

  const headerContent =
    visibleQueued.length > 0 || lastDeleted ? (
      <>
        <div
          ref={queueRef}
          tabIndex={-1}
          role="group"
          aria-label="Queued messages"
          data-queue-empty={visibleQueued.length === 0 ? "" : undefined}
          className="bb-composer-queue space-y-0.5 py-0.5 outline-none empty:py-0"
          onKeyDown={(event) => {
            if (
              event.defaultPrevented || event.nativeEvent.isComposing ||
              event.repeat || event.altKey || event.shiftKey ||
              !(event.ctrlKey || event.metaKey) ||
              event.key.toLowerCase() !== "z" || !lastDeleted
            ) return;
            event.preventDefault();
            event.stopPropagation();
            undoQueuedDeletion();
          }}
        >
          {visibleQueued.map((item, index) => {
            const steerApplying = applyingSteerIds.includes(item.id);
            const steerHeld = steerApplying || requestedSteerIds.includes(item.id);
            const retry = !runInFlight && item.sendFailed;
            const images = item.attachments.filter(
              (
                attachment,
              ): attachment is Extract<ChatAttachment, { type: "image" }> =>
                attachment.type === "image" && !attachment.context,
            );
            const fileNames = item.attachments
              .filter((attachment) => (attachment.type !== "image" || attachment.webPage) && (!attachment.context || attachment.pdfPage || attachment.webPage))
              .map((attachment) => attachment.pdfPage
                ? `Viewing page ${attachment.pdfPage.pageNumber}`
                : attachment.webPage ? `Viewing ${attachment.webPage.title}` : attachment.name);
            const itemDescription =
              item.text ||
              (images.length === 1
                ? "1 image"
                : images.length > 1
                  ? `${images.length} images`
                  : fileNames.join(", "));
            return (
          <div key={item.id} data-queued-message={item.id} className={item.textSelection ? "my-1 space-y-0.5 rounded-xl border border-[var(--line)] bg-[var(--paper-raised)] pt-2" : "space-y-0.5"}>
            {item.textSelection ? (
              <div className="px-3">
                <QuotedChatSelection selection={item.textSelection} />
              </div>
            ) : null}
            <div
              onDragOver={(event) => {
                if (!draggedQueuedId || draggedQueuedId === item.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDragOverQueuedId(item.id);
              }}
              onDragLeave={() =>
                setDragOverQueuedId((current) =>
                  current === item.id ? null : current,
                )
              }
              onDrop={(event) => {
                event.preventDefault();
                finishQueuedDrop(item.id);
              }}
              className={`flex min-h-9 items-center gap-2 rounded-xl px-2 text-sm text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] ${
                dragOverQueuedId === item.id
                  ? "bg-[var(--paper-strong)] ring-1 ring-inset ring-[var(--line-strong)]"
                  : ""
              }`}
            >
              <button
                type="button"
                draggable
                onDragStart={(event) => {
                  setDraggedQueuedId(item.id);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", item.id);
                }}
                onDragEnd={() => {
                  setDraggedQueuedId(null);
                  setDragOverQueuedId(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowUp" && index > 0) {
                    event.preventDefault();
                    moveQueuedFollowUp(item.id, -1);
                  } else if (
                    event.key === "ArrowDown" &&
                    index < visibleQueued.length - 1
                  ) {
                    event.preventDefault();
                    moveQueuedFollowUp(item.id, 1);
                  }
                }}
                className="grid h-7 w-7 shrink-0 cursor-grab place-items-center rounded-lg opacity-70 transition hover:bg-[var(--paper-surface)] hover:opacity-100 active:cursor-grabbing"
                aria-label={`Reorder queued message ${index + 1} of ${visibleQueued.length}: ${itemDescription}. Drag, or use the Up and Down arrow keys.`}
                title="Drag to change steering order"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 16 16" stroke="currentColor" strokeWidth={1.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M2 2v7.5A2.5 2.5 0 0 0 4.5 12H13m-2-2 2 2-2 2" />
                  <path d="M5.5 3h6M5.5 7h4" />
                </svg>
              </button>
              <>
                  {images.length ? (
                    <div className="flex shrink-0 -space-x-1" aria-label={`${images.length} attached ${images.length === 1 ? "image" : "images"}`}>
                      {images.slice(0, 3).map((attachment, imageIndex) => (
                        <button
                          key={`${attachment.name}-${imageIndex}`}
                          type="button"
                          onClick={() => setPreviewImage(attachment)}
                          className="relative block h-7 w-7 cursor-zoom-in overflow-hidden rounded-md border border-[var(--line-strong)] bg-[var(--paper-surface)] shadow-sm transition hover:z-10 hover:scale-105 focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--botanical)]"
                          aria-label={`Enlarge attached image ${attachment.name}`}
                          title={`View ${attachment.name}`}
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={attachment.dataUrl}
                            alt=""
                            className="h-full w-full object-cover"
                          />
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {item.text && fileNames.length > 0 ? (
                    <span className="max-w-[35%] truncate text-xs" title={fileNames.join(", ")}>
                      {fileNames.join(", ")}
                    </span>
                  ) : null}
                  {item.text || fileNames.length ? (
                    <span className="min-w-0 flex-1 truncate text-[var(--ink)]" title={item.text || fileNames.join(", ")}>
                      {item.text || fileNames.join(", ")}
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1" aria-hidden />
                  )}
                  <button
                    type="button"
                    onClick={() => applyQueuedSteer(item)}
                    // Never inert and never refused: a turn that cannot take
                    // the correction yet holds it, and the row says so.
                    disabled={steerApplying}
                    data-steer-held={steerHeld ? "" : undefined}
                    className="flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1 text-sm transition hover:bg-[var(--paper-surface)] hover:text-[var(--ink)] disabled:cursor-default"
                    aria-label={retry ? `Retry queued message: ${itemDescription}` : steerHeld
                      ? `Waiting for the run to finish: ${itemDescription}`
                      : `Steer the active response with: ${itemDescription}`}
                    title={
                      retry ? "Retry sending this message" : steerApplying
                        ? "Waiting for the run to finish"
                        : steerHeld
                          ? "Steers the answer as soon as it can take it. Press to take it back."
                          : canSteerNow
                            ? "Steer the active response"
                            : "Steer the answer as soon as it can take it"
                    }
                  >
                    {steerHeld ? (
                      <span
                        aria-hidden
                        className="h-2 w-2 rounded-full bg-[var(--botanical)] motion-safe:animate-pulse"
                      />
                    ) : (
                      <svg
                        className="h-4 w-4"
                        fill="none"
                        viewBox="0 0 16 16"
                        stroke="currentColor"
                        strokeWidth={1.25}
                        aria-hidden
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M2 4v1.5A3.5 3.5 0 0 0 5.5 9H14m-3.5-3.5L14 9l-3.5 3.5"
                        />
                      </svg>
                    )}
                    <span className={steerHeld ? "thinking-shimmer" : undefined} role={steerHeld ? "status" : undefined}>
                      {retry ? "Retry" : steerHeld ? "Waiting for the run to finish" : "Steer"}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteQueuedFollowUp(item)}
                    disabled={steerApplying}
                    className="rounded-lg p-1.5 transition hover:bg-[var(--paper-surface)] hover:text-[var(--ink)] disabled:opacity-40"
                    aria-label={`Delete queued message: ${itemDescription}`}
                    title="Delete queued message (Ctrl+Z to undo)"
                  >
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 16 16" stroke="currentColor" strokeWidth={1.25} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                      <path d="M1.75 4.25h12.5M5.5 4.25v-.5a2 2 0 0 1 2-2h1a2 2 0 0 1 2 2v.5M3 4.25l.7 8.25a2 2 0 0 0 2 1.75h4.6a2 2 0 0 0 2-1.75l.7-8.25M6.5 7.5V11m3-3.5V11" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    onClick={() => editQueuedFollowUp(item)}
                    disabled={steerApplying}
                    className="rounded-lg p-1.5 transition hover:bg-[var(--paper-surface)] hover:text-[var(--ink)] disabled:opacity-40"
                    aria-label={`Edit queued message: ${itemDescription}`}
                    title="Edit queued message"
                  >
                    <Maximize2 className="h-4 w-4" strokeWidth={1.7} aria-hidden />
                  </button>
              </>
            </div>
          </div>
            );
          })}
        </div>
        {previewOverlay}
      </>
    ) : undefined;

  return { queueFollowUp, steerNext, headerContent, pendingSteers };
}
