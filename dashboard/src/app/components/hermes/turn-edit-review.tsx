"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import AgentEditsCard, { EditReviewCard, readUndoResult } from "./agent-edits-card";
import type { ChatEditFile } from "@/lib/agent-edits/code-files";
import { repositoryEditReceipt, replyCodeFiles, turnReviewSources, type ReviewMessage } from "@/lib/agent-edits/turn-review";
import { isDelegationPrompt } from "@/lib/hermes/delegated-response";
import { useCodeChangeWidgets } from "../use-code-change-widgets";

const Reviews = createContext<{ query: string; files: ChatEditFile[] } | null>(null);

export function TurnEditReviewsProvider({ conversationId, chatSessionId, refreshKey, children }: {
  conversationId?: string | null; chatSessionId?: number | null; refreshKey: unknown; children: ReactNode;
}) {
  const enabled = useCodeChangeWidgets();
  const query = conversationId ? `conversationId=${encodeURIComponent(conversationId)}`
    : chatSessionId ? `chatSessionId=${chatSessionId}` : "";
  const [reviews, setReviews] = useState<{ query: string; files: ChatEditFile[] } | null>(null);
  useEffect(() => {
    if (!enabled || !query) return;
    const controller = new AbortController();
    void fetch(`/api/chat-edits?${query}`, { signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const { files } = await response.json();
      if (Array.isArray(files) && !controller.signal.aborted) setReviews({ query, files });
    }).catch(() => { /* An unavailable review must not interrupt the reply. */ });
    return () => controller.abort();
  }, [enabled, query, refreshKey]);
  return <Reviews.Provider value={reviews?.query === query ? reviews : null}>{children}</Reviews.Provider>;
}

export default function TurnEditReview({ messages, index, busy }: {
  messages: readonly ReviewMessage[]; index: number; busy: boolean;
}) {
  const recorded = useContext(Reviews);
  const enabled = useCodeChangeWidgets();
  if (!enabled) return null;
  const message = messages[index];
  const sources = turnReviewSources(messages, index);
  const receipts = [...new Map(sources.map(repositoryEditReceipt).filter(receipt => receipt !== null)
    .map(receipt => [receipt.runId, receipt])).values()];
  const files = recorded?.files.filter(file => sources.some(s => s.clientMessageId === file.clientMessageId)) ?? [];
  const undoWorkspaceChanges = files.some(file => file.canUndo) ? async () => {
    const response = await fetch(`/api/chat-edits?${recorded!.query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ editIds: files.map(file => file.id) }),
    });
    return readUndoResult(response);
  } : undefined;
  const user = messages[index - 1];
  const mayShowReplyCode = !busy && !message?.pending && !message?.failed && !message?.interrupted &&
    !message?.delegatedAgentRun && !message?.externalAgentEdits && !files.length && !receipts.length &&
    user?.role === "user" && !isDelegationPrompt(user);
  if (busy || !sources.length) return null;
  return <>
    {receipts.map(receipt => <AgentEditsCard key={receipt.runId} {...receipt} />)}
    {files.length ? <EditReviewCard key={files.map(file => file.id).join(",")} files={files} undoChanges={undoWorkspaceChanges} readPatch={async file => {
      const response = await fetch(`/api/chat-edits?${recorded!.query}&edit=${file.id}`);
      if (!response.ok) throw new Error("Could not read the recorded edit.");
      return (await response.json()).patch as string;
    }} /> : null}
    {mayShowReplyCode ? <ReplyCodePreview request={user.content} answer={message.content} /> : null}
  </>;
}

type ReplyCodeProps = { request: string; answer: string };

export function ReplyCodeReview(props: ReplyCodeProps) {
  const enabled = useCodeChangeWidgets();
  return enabled ? <ReplyCodePreview {...props} /> : null;
}

export function ReplyCodePreview({ request, answer }: ReplyCodeProps) {
  const snippets = useMemo(() => replyCodeFiles(request, answer), [request, answer]);
  return snippets.length ? <EditReviewCard key={answer} files={snippets} readPatch={file => file.code} replyCode /> : null;
}

export function MessageEditReview({ request, message }: { request: string; message: ReviewMessage }) {
  return <TurnEditReview messages={[{ role: "user", content: request }, message]} index={1} busy={false} />;
}
