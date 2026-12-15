"use client";

import { QuotedChatSelection } from "./chat-text-selection-ui";
import CollapsibleUserMessage from "./chat/collapsible-user-message";
import { UserMessageText } from "./hermes/command-text";
import ChatMessageAttachments from "./chat-message-attachments";
import { visibleChatMessageText } from "@/lib/chat-attachments";
import type { CourseCorrectionBoundary } from "@/lib/steered-response";

/** A steer rendered as the user bubble it is, wherever the transcript places it. */
export function CourseCorrectionBubble({
  id,
  content,
  textSelection,
  attachments,
  attachmentNames,
  bubbleRef,
}: CourseCorrectionBoundary) {
  const text = visibleChatMessageText(content, attachments, attachmentNames);
  return (
    <div data-selection-exclude className="group flex justify-end py-1">
      <div ref={bubbleRef} className="flex min-w-0 w-fit max-w-[75%] flex-col items-end gap-1">
        {attachments?.length || attachmentNames?.length ? (
          <ChatMessageAttachments attachments={attachments} attachmentNames={attachmentNames} />
        ) : null}
        {text || textSelection ? (
          <div className="neu-chat-message neu-chat-message-user min-w-0 max-w-full rounded-[22px] px-4 py-2.5 text-sm leading-6">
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
