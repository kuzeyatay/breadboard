"use client";

import { QuotedChatSelection } from "./chat-text-selection-ui";
import CollapsibleUserMessage from "./chat/collapsible-user-message";
import { UserMessageText } from "./hermes/command-text";
import type { ChatTextSelectionReference } from "@/lib/chat-text-selection";

/** A steer rendered as the user bubble it is, wherever the transcript places it. */
export function CourseCorrectionBubble({
  id,
  content,
  textSelection,
  bubbleRef,
}: {
  id: string;
  content: string;
  textSelection?: ChatTextSelectionReference;
  bubbleRef?: (node: HTMLElement | null) => void;
}) {
  return (
    <div data-selection-exclude className="group flex justify-end py-1">
      <div ref={bubbleRef} className="w-fit max-w-[75%]">
        <div className="neu-chat-message neu-chat-message-user rounded-[22px] px-4 py-2.5 text-sm leading-6">
          {textSelection ? <QuotedChatSelection selection={textSelection} /> : null}
          <CollapsibleUserMessage messageKey={`steer:${id}`}>
            <UserMessageText content={content} />
          </CollapsibleUserMessage>
        </div>
      </div>
    </div>
  );
}
