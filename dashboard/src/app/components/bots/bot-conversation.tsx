"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { BotDefinition, BotMentionContext } from "@/lib/bots/types";
import { chatNotificationHref } from "@/lib/chat-notification-inbox";
import { HERMES_SESSIONS_CHANGED_EVENT } from "@/lib/hermes/session-client";
import BotAvatar from "./bot-avatar";
import { routeTurn } from "@/lib/bots/mentions";
import { loadCachedBots, peekCachedBots } from "@/lib/bots/client-cache";

const BotContext = createContext<BotDefinition | null>(null);
const MentionContext = createContext<BotMentionContext[]>([]);
export function useConversationBot() { return useContext(BotContext); }

export function BotConversationProvider({ conversationId, children }: { conversationId?: string | number | null; children: ReactNode }) {
  const [result, setResult] = useState<{ id: string; bot: BotDefinition | null; mentions: BotMentionContext[] } | null>(null);
  useEffect(() => {
    if (typeof conversationId !== "string" || !conversationId.startsWith("conv_")) return;
    let request: AbortController | undefined;
    const refresh = () => {
      request?.abort();
      request = new AbortController();
      const signal = request.signal;
      void fetch(`/api/bots?conversationId=${encodeURIComponent(conversationId)}`, { cache: "no-store", signal })
        .then(async response => { if (!response.ok) throw new Error("Bot unavailable"); return response.json(); })
        .then(body => { if (!signal.aborted) setResult({ id: conversationId, bot: body.bot ?? null, mentions: body.mentions ?? [] }); })
        .catch(() => { if (!signal.aborted) setResult(null); });
    };
    refresh();
    window.addEventListener("breadboard:bots-changed", refresh);
    window.addEventListener(HERMES_SESSIONS_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      request?.abort();
      window.removeEventListener("breadboard:bots-changed", refresh);
      window.removeEventListener(HERMES_SESSIONS_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [conversationId]);
  const active = result?.id === conversationId ? result : null;
  return <BotContext.Provider value={active?.bot ?? null}><MentionContext.Provider value={active?.mentions ?? []}>{children}</MentionContext.Provider></BotContext.Provider>;
}

/**
 * The bot that answered one message: the user's @mention picks it, exactly as
 * the server routed the turn (lib/bots/mentions.ts routeTurn), so its reply
 * carries its icon as it would in that bot's own chat. Bread, or several bots
 * coordinated by Bread, show no bot icon.
 */
export function MentionedBot({ text, children }: { text?: string; children: ReactNode }) {
  const conversationBot = useConversationBot();
  const mentions = typeof text === "string" && text.includes("@");
  const [bots, setBots] = useState(() => peekCachedBots() ?? []);
  useEffect(() => {
    if (mentions) void loadCachedBots().then(setBots).catch(() => {});
  }, [mentions]);
  if (!mentions) return <>{children}</>;
  return <BotContext.Provider value={routeTurn(text, bots, conversationBot).respondent}>{children}</BotContext.Provider>;
}

export function BotConversationIdentity() {
  const bot = useConversationBot();
  const mentions = useContext(MentionContext);
  if (!bot && !mentions.length) return null;
  return <>{bot && <div className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-2" data-conversation-bot={bot.id}>
    <BotAvatar avatar={bot.avatar} name={bot.name} size={36} paused />
    <div className="min-w-0"><p className="text-sm font-medium text-[var(--ink-heading)]">{bot.name}</p><p className="truncate text-xs text-[var(--ink-muted)]">{bot.description}</p></div>
    <span className="ml-auto shrink-0 text-[10px] text-[var(--ink-muted)]">{bot.archived ? "Saved bot chat" : "Bot chat"}</span>
  </div>}
    {mentions.length > 0 && <details className="max-h-[32dvh] shrink-0 overflow-y-auto border-b border-[var(--line)] px-4 py-2 text-sm">
      <summary className="cursor-pointer text-[var(--ink-muted)]">Recent work in other chats ({mentions.length})</summary>
      <ul className="mt-2 space-y-3">{mentions.map(note => <li key={note.messageId}>
        <a className="text-[var(--chat-link)] underline" href={chatNotificationHref({ surface: "dashboard_terminal", chatId: note.sourceId })}>{note.sourceTitle}</a>
        {note.preceding && <details className="mt-1 text-xs text-[var(--ink-muted)]"><summary className="cursor-pointer">Earlier in that chat</summary><p dir="auto" className="mt-1 whitespace-pre-wrap break-words">{note.preceding}</p></details>}
        {note.selection && <blockquote className="mt-1 border-l-2 border-[var(--line)] pl-2 text-[var(--ink-muted)]">{note.selection}</blockquote>}
        <p dir="auto" className="mt-1 whitespace-pre-wrap break-words">{note.request}</p>
        {note.reply && <p dir="auto" className="bb-bot-reply mt-1 whitespace-pre-wrap">{note.reply}</p>}
      </li>)}</ul>
    </details>}
  </>;
}
