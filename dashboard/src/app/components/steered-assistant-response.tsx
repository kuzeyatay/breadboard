"use client";

import { QuotedChatSelection } from "./chat-text-selection-ui";
import CollapsibleUserMessage from "./chat/collapsible-user-message";
import { UserMessageText } from "./hermes/command-text";
import ChatMessageAttachments from "./chat-message-attachments";
import { visibleChatMessageText } from "@/lib/chat-attachments";
import type { CourseCorrectionBoundary } from "@/lib/steered-response";

/**
 * Where a surface's own user messages sit. A steer is drawn inside the answer
 * it steered, so a surface whose answers use a narrower lane than its user
 * messages passes this to line the steer up with the question above it.
 */
export interface CourseCorrectionLane {
  /** Added to the full-width row, e.g. a negative margin reaching past the answer lane. */
  row?: string;
  /** The user column's maximum width within that row. */
  column?: string;
  /** The surface's user-bubble shape: corners, padding and type. */
  bubble?: string;
}

/** A steer rendered as the user bubble it is, wherever the transcript places it. */
export function CourseCorrectionBubble({
  id,
  content,
  textSelection,
  attachments,
  attachmentNames,
  bubbleRef,
  lane,
}: CourseCorrectionBoundary & { lane?: CourseCorrectionLane }) {
  const text = visibleChatMessageText(content, attachments, attachmentNames);
  return (
    <div data-selection-exclude data-course-correction className={`group flex justify-end py-1 ${lane?.row ?? ""}`}>
      <div ref={bubbleRef} className={`flex min-w-0 w-fit flex-col items-end gap-1 ${lane?.column ?? "max-w-[75%]"}`}>
        {attachments?.length || attachmentNames?.length ? (
          <ChatMessageAttachments attachments={attachments} attachmentNames={attachmentNames} />
        ) : null}
        {text || textSelection ? (
          <div className={`neu-chat-message neu-chat-message-user min-w-0 max-w-full ${lane?.bubble ?? "rounded-[22px] px-4 py-2.5 text-sm leading-6"}`}>
            {textSelection ? <QuotedChatSelection selection={textSelection} /> : null}
            {text ? (
              <CollapsibleUserMessage messageKey={`steer:${id}`}>
                <UserMessageText content={text} />
              </CollapsibleUserMessage>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
