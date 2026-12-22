"use client";

import { useEffect, useState } from "react";
import type { LiveCodeChanges as CodeChangeSummary } from "@/lib/agent-edits/code-files";
import { useCodeChangeWidgets } from "../use-code-change-widgets";

const REFRESH_INTERVAL_MS = 1_000;
const formatCount = new Intl.NumberFormat("en-US");

export default function LiveCodeChanges({ active, conversationId, chatSessionId, clientMessageId }: {
  active: boolean;
  conversationId?: string | null;
  chatSessionId?: number | null;
  clientMessageId?: string;
}) {
  const enabled = useCodeChangeWidgets();
  if (!enabled || !active || !clientMessageId || (!conversationId && !chatSessionId)) return null;
  const params = new URLSearchParams({ live: clientMessageId });
  if (conversationId) params.set("conversationId", conversationId);
  else params.set("chatSessionId", String(chatSessionId));
  const query = params.toString();
  return <LiveCodeChangePill key={query} query={query} />;
}

function LiveCodeChangePill({ query }: { query: string }) {
  const [summary, setSummary] = useState<CodeChangeSummary | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch(`/api/chat-edits?${query}`, { signal: controller.signal });
        if (response.ok) {
          const data = await response.json() as { summary: CodeChangeSummary | null };
          if (!controller.signal.aborted) setSummary(data.summary);
        }
      } catch { /* The edit widget can recover on the next refresh. */ }
      if (!controller.signal.aborted) timer = setTimeout(refresh, REFRESH_INTERVAL_MS);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [query]);

  if (!summary?.filesChanged) return null;
  const { filesChanged, additions, deletions } = summary;
  return (
    <div className="bb-live-code-changes">
      <div className="bb-live-code-changes-pill" role="status">
        <span>{formatCount.format(filesChanged)} {filesChanged === 1 ? "file" : "files"} changed</span>
        {additions !== null && deletions !== null ? (
          <>{" "}<span className="bb-live-code-additions">+{formatCount.format(additions)}</span>
            {" "}<span className="bb-live-code-deletions">-{formatCount.format(deletions)}</span></>
        ) : null}
      </div>
    </div>
  );
}
