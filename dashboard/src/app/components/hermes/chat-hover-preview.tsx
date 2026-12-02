"use client";

import { useEffect, useRef, useState, type ReactElement } from "react";
import * as Tooltip from "@radix-ui/react-tooltip";
import { NotebookText } from "lucide-react";
import { parseChatTimestamp } from "@/lib/chat-time-separators";
import LinkContextMenu from "../link-context-menu";
import type { TerminalSidebarChat } from "./terminal-sidebar";

function activityAge(value: string, now: number): string {
  const timestamp = parseChatTimestamp(value);
  if (timestamp === null) return "";
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes === 0) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** Mounted only while the card is visible, including when opened from the keyboard. */
function PreviewDetails({ chat }: { chat: TerminalSidebarChat }) {
  const [now, setNow] = useState(Date.now);
  const [memory, setMemory] = useState<string | null>(null);
  const conversationId = chat.memoryConversationId;
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!conversationId) return;
    const controller = new AbortController();
    const url = `/api/agent-memory/conversations/${encodeURIComponent(conversationId)}`;
    async function readMemory() {
      try {
        const response = await fetch(url, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Chat memory unavailable");
        const body = await response.json() as { memory: string };
        if (!controller.signal.aborted) setMemory(body.memory);
      } catch {
        if (!controller.signal.aborted) setMemory("Couldn’t load saved memory.");
      }
    }
    void readMemory();
    return () => controller.abort();
  }, [conversationId, chat.updatedAt]);

  const age = activityAge(chat.updatedAt, now);
  const description = conversationId === null ? "This chat’s memory is private."
    : conversationId && memory === null ? "Loading memory…"
    : memory || "No saved memory yet.";
  return (
    <>
      <div className="flex items-baseline gap-3">
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold leading-5 text-[var(--ink-heading)]">{chat.title}</span>
        {age && <span className="shrink-0 text-[13px] tabular-nums text-[var(--ink-muted)]">{age}</span>}
      </div>
      <div className="mt-2 flex items-start gap-2 text-sm leading-5 text-[var(--ink)]">
        <NotebookText size={14} className="mt-0.5 shrink-0 text-[var(--ink-muted)]" aria-hidden />
        <p className="max-h-32 min-w-0 overflow-y-auto overscroll-contain whitespace-pre-line [overflow-wrap:anywhere]">{description}</p>
      </div>
    </>
  );
}

export default function ChatHoverPreview({ chat, enabled, children }: {
  chat: TerminalSidebarChat;
  enabled: boolean;
  children: ReactElement;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{ side: "right" | "bottom"; gap: number } | null>(null);
  function placeOnOpen(open: boolean) {
    const trigger = button.current;
    const row = trigger?.closest("li");
    if (!open || !enabled || !trigger || !row) {
      setPlacement(null);
      return;
    }
    // The title button shrinks to reveal Pin and More. Keep both controls clear.
    const right = row.getBoundingClientRect().right;
    setPlacement(window.innerWidth - right >= 260
      ? { side: "right", gap: right - trigger.getBoundingClientRect().right + 4 }
      : { side: "bottom", gap: 4 });
  }

  useEffect(() => {
    const row = button.current?.closest("li");
    if (!placement || !row) return;
    // A fast pointer jump can end outside the rail with no subsequent move
    // to clear Radix's grace area. Allow the crossing into the card, then close.
    let timer: number;
    const close = () => setPlacement(null);
    const checkExit = (event: PointerEvent) => {
      window.clearTimeout(timer);
      if (event.relatedTarget instanceof Node && (row.contains(event.relatedTarget) || card.current?.contains(event.relatedTarget))) return;
      timer = window.setTimeout(() => {
        if (!row.matches(":hover") && !card.current?.matches(":hover") && !button.current?.matches(":focus-visible")) close();
      }, 200);
    };
    document.addEventListener("pointerout", checkExit);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerout", checkExit);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [placement]);

  const trigger = <Tooltip.Trigger asChild ref={button}>{children}</Tooltip.Trigger>;
  const preview = (
    <Tooltip.Root open={enabled && Boolean(placement)} onOpenChange={placeOnOpen}>
      {chat.href && !chat.pending ? (
        <LinkContextMenu href={chat.href} label={`Open ${chat.title}`}>{trigger}</LinkContextMenu>
      ) : trigger}
      {enabled && placement && (
        <Tooltip.Portal>
          <Tooltip.Content ref={card} side={placement.side} sideOffset={placement.gap} align="start" collisionPadding={8} hideWhenDetached
            className="z-[65] w-[25rem] max-w-[var(--radix-tooltip-content-available-width)] overflow-hidden rounded-[14px] [corner-shape:round] border border-[var(--line)] bg-[light-dark(var(--paper-raised),#2c2c2c)] px-3 py-2.5 shadow-[0_5px_18px_rgba(0,0,0,0.16)]">
            <PreviewDetails key={chat.memoryConversationId} chat={chat} />
          </Tooltip.Content>
        </Tooltip.Portal>
      )}
    </Tooltip.Root>
  );
  // Give adjacent rows independent hover delays so moving directly between
  // them cannot leave the previous card's pointer grace area in control.
  return <Tooltip.Provider delayDuration={400} skipDelayDuration={0}>{preview}</Tooltip.Provider>;
}
