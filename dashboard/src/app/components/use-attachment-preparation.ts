'use client';

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatAttachment } from '@/lib/chat-attachments';
import type { VoiceRequestOptions } from '@/lib/speech/voice-request';

type PendingFile = { id: number; name: string };
export type AttachmentPreparation = ReturnType<typeof useAttachmentPreparation>;
export type UploadTurn = {
  text: string;
  attachments: readonly ChatAttachment[];
  files: readonly PendingFile[];
  startedAt: number;
  voice?: VoiceRequestOptions;
};

/** Keep placeholders separate from the files that can actually be sent. */
export function useAttachmentPreparation(scopeKey: string | null) {
  const scope = useMemo(() => ({ key: scopeKey }), [scopeKey]);
  const nextId = useRef(0);
  const currentScope = useRef<typeof scope | null>(scope);
  const [state, setState] = useState({ scope, files: [] as PendingFile[], error: '' });
  const [submitted, setSubmitted] = useState<{ scope: typeof scope; turn: UploadTurn } | null>(null);
  const activeTurn = useRef<UploadTurn | null>(null);

  useLayoutEffect(() => {
    currentScope.current = scope;
    return () => {
      currentScope.current = null;
      activeTurn.current = null;
    };
  }, [scope]);

  const begin = useCallback((files: readonly { name: string }[]) => {
    const batch = files.map(({ name }) => ({ id: nextId.current++, name }));
    setState(previous => previous.scope === scope && previous.files.length
      ? { ...previous, files: [...previous.files, ...batch] }
      : { scope, files: batch, error: '' });
    let finished = false;
    return {
      isCurrent: () => currentScope.current === scope,
      finish(errors: readonly string[] = []) {
        if (finished) return;
        finished = true;
        if (currentScope.current !== scope) return;
        const completed = new Set(batch);
        setState(previous => previous.scope !== scope ? previous : {
          scope,
          files: previous.files.filter(file => !completed.has(file)),
          error: [previous.error, ...errors].filter(Boolean).join(' · '),
        });
      },
    };
  }, [scope]);

  // The host still owns its draft until all the real attachments are in it.
  // Only the transcript sees this snapshot. Never persist/send a placeholder.
  const present = useCallback((turn: UploadTurn) => {
    if (currentScope.current !== scope || activeTurn.current) return;
    activeTurn.current = turn;
    setSubmitted({ scope, turn });
  }, [scope]);

  const dismiss = useCallback((turn: UploadTurn) => {
    if (activeTurn.current !== turn) return false;
    activeTurn.current = null;
    setSubmitted(null);
    return true;
  }, []);

  return {
    begin,
    present,
    dismiss,
    turn: submitted?.scope === scope ? submitted.turn : null,
    pendingFiles: state.scope === scope ? state.files : [],
    busy: state.scope === scope && state.files.length > 0,
    error: state.scope === scope ? state.error : '',
  };
}
