'use client';

import { useLayoutEffect, useRef } from 'react';
import { attachmentOnlyMessageText, chatMessageAttachments } from '@/lib/chat-attachments';
import AssistantResponseMeta from './assistant-response-meta';
import ChatMessageAttachments from './chat-message-attachments';
import { UserMessageText } from './hermes/command-text';
import type { UploadTurn } from './use-attachment-preparation';

/** Render the submitted draft in the transcript until the normal turn takes over. */
export default function UploadTurnPreview({ turn }: { turn: UploadTurn }) {
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    row.current?.scrollIntoView({ block: 'nearest' });
  }, [turn]);

  const files = [...turn.attachments, ...turn.files];
  return (
    <div ref={row} data-upload-turn className="mt-5 flex flex-col gap-5">
      <div className="flex max-w-[75%] flex-col items-end gap-1 self-end">
        <ChatMessageAttachments
          attachments={chatMessageAttachments(turn.attachments)}
          attachmentNames={files.map(file => file.name)}
        />
        <div className="neu-chat-message neu-chat-message-user w-fit max-w-full rounded-[22px] px-4 py-2.5 text-sm leading-6">
          <UserMessageText content={turn.text.trim() || attachmentOnlyMessageText(files)} />
        </div>
      </div>
      <AssistantResponseMeta active startedAt={turn.startedAt} showTokenUsage={false} />
    </div>
  );
}
