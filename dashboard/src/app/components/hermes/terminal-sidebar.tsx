"use client";

// The terminal's left rail: the fixed actions on top (new chat, the panels that
// open beside the transcript, search), then the chat list split into Pinned and
// Recents.
//
// Per-chat actions are hover-revealed on purpose — the rail is read far more
// often than it is acted on, and a row that shows three controls at rest reads
// as a toolbar instead of a list. The Recents header follows the same rule: its
// own menu — pick several chats, or clear the section — appears only on hover.

import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { ActiveChatIcon, ChatHistoryLoading, UnreadChatDot } from "./history-client";
import { useLoadingTextReveal } from "../loading-text-reveal";
import ReloadableFetchError from "../reloadable-fetch-error";
import { ArtifactArchiveIcon } from "./artifact-panel";
import RailDivider from "./rail-divider";
import { useProgressiveRows, useStableRows } from "./progressive-rows";
import type { RailResize } from "./use-rail-resize";
import { CHAT_HIGHLIGHTS, chatHighlight } from "@/lib/conversations/highlights";
import { conversationDisplayTitle, PRIMARY_ORIGIN_LABEL } from "@/lib/conversations/origin-label";
import { useOverflowMarquee } from "../overflow-marquee";
import { textEraseMs as titleEraseMs, textTypeMs as titleTypeMs } from '@/lib/text-replacement-motion';
import ChatHoverPreview from "./chat-hover-preview";
import { Archive, FolderInput, Settings2, Star } from "lucide-react";
import TerminalWorkspaceMenu, { type TerminalWorkspace, type TerminalWorkspacePicker } from "./terminal-workspace-menu";

export type TerminalPanel = "artifacts" | "documents" | "uploads" | "scheduled" | "hooks" | "starred" | "archived" | "processes";

/**
 * The rail's own widths, so every surface that mounts it agrees on them —
 * spread into `useRailResize` and pass the result back as `resize`.
 *
 * `min` is where a chat title stops being readable and `threshold` is the gap
 * below it that no release may land in: between the icon rail and a readable
 * list there is nothing to be left at, which is what a drag-to-any-width
 * sidebar got wrong the first time this one had a drag.
 */
export const CHAT_RAIL_RESIZE = {
  side: "left",
  defaultWidth: 260,
  min: 220,
  max: 420,
  railWidth: 52,
  threshold: 150,
} as const;

/** Reading order of the rail's panel buttons, whichever subset is shown. */
export const TERMINAL_PANELS: readonly TerminalPanel[] = [
  "artifacts",
  "documents",
  "uploads",
  "scheduled",
  "hooks",
  "starred",
  "archived",
  "processes",
];

export interface TerminalSidebarChat {
  id: string;
  /** Canonical chat id, absent for drafts and unbound legacy rows, null for another user's chat. */
  memoryConversationId?: string | null;
  /** Durable destination for opening this chat in another tab or window. */
  href?: string;
  title: string;
  /** Source path shown by the terminal hub; kept outside the editable title. */
  titlePrefix?: string;
  defaultBotContacted?: boolean;
  defaultBotId?: string;
  updatedAt: string;
  active: boolean;
  pinned: boolean;
  /** A scheduler-opened chat stays in Scheduled only while its turn is active. */
  scheduled?: boolean;
  /** Opened unattended by a hook. */
  hooked?: boolean;
  /**
   * A blank chat with a composer draft that is not in the history feed yet.
   * It belongs in the rail immediately, but cannot be renamed, pinned, or
   * included in bulk actions until its durable summary arrives.
   */
  pending?: boolean;
  /** A palette slug from lib/conversations/highlights, or null for unmarked. */
  highlight: string | null;
  /** Finished while the user was in another chat, and still unread. */
  unread: boolean;
  /** A terminal chat that can be moved into a garden workspace. */
  movable?: boolean;
}

/** What the rail is doing to Recents: nothing, picking chats, or marking them. */
export type RailMode = "idle" | "selecting" | "highlighting";

interface Props {
  chats: TerminalSidebarChat[];
  loading: boolean;
  error: string | null;
  onReloadHistory?: () => void;
  activeChatId: string | null;
  openPanel: TerminalPanel | null;
  onNewChat: () => void;
  /** The selected view is already an untouched ordinary new chat. */
  newChatDisabled?: boolean;
  newChatWorkspace?: TerminalWorkspacePicker;
  onTogglePanel: (panel: TerminalPanel) => void;
  /**
   * Which panel buttons the rail offers, in `TERMINAL_PANELS` order. Defaults to
   * all of them. Garden Chat passes every panel but Artifacts: a garden already
   * carries its artifacts in its own pages, so a second archive beside the
   * transcript would be a duplicate of something the garden is.
   */
  panels?: readonly TerminalPanel[];
  onOpenSearch: () => void;
  /** Warm the transcript while a row shows intent, before it is opened. */
  onPrefetchChat?: (chat: TerminalSidebarChat) => void;
  onOpenChat: (chat: TerminalSidebarChat) => void;
  /** The active ring is also the chat's Stop control when this is supplied. */
  onStopChat?: (chat: TerminalSidebarChat) => void | Promise<void>;
  onRenameChat: (chat: TerminalSidebarChat, title: string) => void;
  onTogglePin: (chat: TerminalSidebarChat) => void;
  onArchiveChat: (chat: TerminalSidebarChat) => void;
  onDeleteChat: (chat: TerminalSidebarChat) => void;
  /** Bulk delete from the Recents menu. Confirmation lives with the caller. */
  onDeleteChats: (chats: TerminalSidebarChat[]) => void;
  /** Mark one chat with a palette color, or clear it with null. */
  onHighlightChat: (chat: TerminalSidebarChat, highlight: string | null) => void;
  /** Move a terminal chat into a garden workspace; omitted where that makes no sense. */
  onMoveChat?: (chat: TerminalSidebarChat, garden: TerminalWorkspace) => void;
  /**
   * A control belonging to this surface's Recents, rendered in the section
   * header beside its menu. Garden Chat puts its "View public chats" switch
   * here — it filters the list the header names, so it belongs on that header
   * rather than somewhere else on the rail.
   */
  recentsAction?: React.ReactNode;
  showBots?: boolean;
  onEditBot?: (botId?: string) => void;
  /**
   * What the rail is painted with.
   *
   * `paper` is the Terminal's: flat `--paper-surface`, so the rail reads as the
   * same sheet as the transcript and the panels inside one dock. `tinted` keeps
   * the shared rail class's own green-tinted gradient, which is what a garden's
   * sidebar has always been — there the rail frames the page rather than
   * sharing a surface with it.
   */
  surface?: "paper" | "tinted";
  /** Narrow icon-only rail: the actions stay, the chat list steps out. */
  collapsed: boolean;
  /** Fired by the rail's own edge — the divider is the toggle. */
  onToggleCollapsed: () => void;
  /**
   * Given, the rail's edge drags to any width as well as clicking between two,
   * and the width comes from here instead of the two built-in ones. See
   * `useRailResize`; `collapsed` is expected to be its `collapsed`.
   */
  resize?: RailResize;
}

const SECTION_STATE_KEY = "breadboard:terminal-sidebar:sections";
export const PENDING_CHAT_ROW_ID = "pending:new-chat";
const PLACEHOLDER_CHAT_TITLES = new Set(["New chat", "Assistant conversation"]);

/**
 * A first-message rename plays as two moves rather than one: the placeholder is
 * unwritten a character at a time, then the generated name is written in its
 * place. `erasingTitle` is the outgoing name, kept only long enough to be
 * deleted on screen.
 */
type TitleTransition = {
  seenTitle: string;
  phase: "idle" | "erasing" | "typing";
  erasingTitle: string;
};

const TITLE_PHASE_ATTRIBUTE: Record<TitleTransition["phase"], string | undefined> = {
  idle: undefined,
  erasing: "erase",
  typing: "type",
};

function prefersReducedTitleMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function formatChatTime(value: string): string {
  const date = new Date(value.includes("T") ? value : `${value}Z`);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function NewChatIcon({ className = "h-[18px] w-[18px]" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M16.86 4.49a1.88 1.88 0 1 1 2.65 2.65L8.4 18.25l-3.53.88.88-3.53L16.86 4.49Z" />
    </svg>
  );
}

function DocumentsIcon({ className = "h-[18px] w-[18px]" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M14 3.75H7.5A2.25 2.25 0 0 0 5.25 6v12a2.25 2.25 0 0 0 2.25 2.25h9A2.25 2.25 0 0 0 18.75 18V8.5L14 3.75Z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M13.75 3.75V8.5h5M8.75 12.75h6.5M8.75 16h4.5" />
    </svg>
  );
}

function UploadsIcon({ className = "h-[18px] w-[18px]" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 15.75V4.5m0 0L8.25 8.25M12 4.5l3.75 3.75" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 14.25v3.5a2.25 2.25 0 0 0 2.25 2.25h10.5a2.25 2.25 0 0 0 2.25-2.25v-3.5" />
    </svg>
  );
}

function SearchIcon({ className = "h-[18px] w-[18px]" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <circle cx="10.75" cy="10.75" r="6.25" />
      <path strokeLinecap="round" d="m15.5 15.5 4 4" />
    </svg>
  );
}

function ScheduledIcon({ className = "h-[18px] w-[18px]" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <circle cx="12" cy="12" r="8.25" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 7.5V12l3 1.75" />
    </svg>
  );
}

function HooksIcon({ className = "h-[18px] w-[18px]" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <circle cx="6" cy="12" r="2.25" />
      <circle cx="17.5" cy="6.5" r="2.25" />
      <circle cx="17.5" cy="17.5" r="2.25" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 12h2.25a3 3 0 0 0 2.4-1.2l2.75-3.67M12.9 13.2l2.75 3.67" />
    </svg>
  );
}

function ProcessesIcon({ className = "h-[18px] w-[18px]" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M5 7h11.5M14 4.5 16.5 7 14 9.5M19 17H7.5M10 14.5 7.5 17l2.5 2.5" />
      <circle cx="4.5" cy="17" r="1.5" />
      <circle cx="19.5" cy="7" r="1.5" />
    </svg>
  );
}

function PinIcon({ className = "h-3.5 w-3.5", filled = false }: { className?: string; filled?: boolean }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.7}
      aria-hidden
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M15.5 3.5 20.5 8.5l-2.9 1.2-3.3 3.3.5 3.2-2 2-4.3-4.3-4 4-.7-.7 4-4L3.5 8.9l2-2 3.2.5 3.3-3.3 1.2-2.9Z" />
    </svg>
  );
}

function MoreIcon({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="5.5" cy="12" r="1.6" />
      <circle cx="12" cy="12" r="1.6" />
      <circle cx="18.5" cy="12" r="1.6" />
    </svg>
  );
}

function SelectIcon({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <rect x="4" y="4" width="16" height="16" rx="3.5" />
      <path strokeLinecap="round" strokeLinejoin="round" d="m8.4 12.2 2.5 2.5 4.7-5" />
    </svg>
  );
}

function HighlighterIcon({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="m9.5 15.5-3 .8.8-3 7.4-7.4a1.6 1.6 0 0 1 2.3 0l.1.1a1.6 1.6 0 0 1 0 2.3l-7.6 7.2Z" />
      <path strokeLinecap="round" d="M4.5 20.5h15" />
    </svg>
  );
}

function ChevronIcon({ open, className = "h-3.5 w-3.5" }: { open: boolean; className?: string }) {
  return (
    <svg
      className={`${className} transition-transform ${open ? "" : "-rotate-90"}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="m6 9 6 6 6-6" />
    </svg>
  );
}

function readSectionState(): { bots: boolean; pinned: boolean; scheduled: boolean; recents: boolean } {
  if (typeof window === "undefined") {
    return { bots: true, pinned: true, scheduled: true, recents: true };
  }
  try {
    const parsed = JSON.parse(window.localStorage.getItem(SECTION_STATE_KEY) ?? "{}") as {
      primary?: unknown;
      bots?: unknown;
      pinned?: unknown;
      scheduled?: unknown;
      recents?: unknown;
    };
    return {
      bots: (parsed.bots ?? parsed.primary) !== false,
      pinned: parsed.pinned !== false,
      scheduled: parsed.scheduled !== false,
      recents: parsed.recents !== false,
    };
  } catch {
    return { bots: true, pinned: true, scheduled: true, recents: true };
  }
}

function NavButton({
  label,
  icon,
  active = false,
  compact = false,
  disabled = false,
  allowContextMenuWhenDisabled = false,
  title,
  onClick,
}: {
  label: string;
  icon: React.ReactNode;
  active?: boolean;
  /** Icon-only, for the collapsed rail. The label stays as the accessible name. */
  compact?: boolean;
  disabled?: boolean;
  allowContextMenuWhenDisabled?: boolean;
  title?: string;
  onClick?: () => void;
}) {
  // Flat list items, not cards: a column of raised controls reads as separate
  // objects and swamps the chat list underneath it.
  const className = `${
    compact
      ? `flex h-9 w-9 items-center justify-center rounded-lg transition ${
          active
            ? "bg-[var(--paper-strong)] text-[var(--ink-heading)]"
            : "text-[var(--ink)] hover:bg-[var(--paper-strong)]"
        }`
      : `flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] transition ${
          active
            ? "bg-[var(--paper-strong)] font-medium text-[var(--ink-heading)]"
            : "text-[var(--ink)] hover:bg-[var(--paper-strong)]"
        }`
  } ${disabled ? "cursor-not-allowed opacity-45" : ""}`;
  const content = (
    <>
      <span
        className={`shrink-0 ${active ? "text-[var(--ink-heading)]" : "text-[var(--ink-muted)]"}`}
      >
        {icon}
      </span>
      {compact ? null : <span className="truncate">{label}</span>}
    </>
  );

  return (
    <button
      type="button"
      onClick={disabled ? undefined : onClick}
      disabled={disabled && !allowContextMenuWhenDisabled}
      aria-disabled={disabled || undefined}
      aria-pressed={active}
      // Collapsed, the icon is the whole button, so the name has to be said out
      // loud — to the screen reader and, on hover, to the eye.
      aria-label={compact ? label : undefined}
      title={title ?? (compact ? label : undefined)}
      className={className}
    >
      {content}
    </button>
  );
}

// The header is a row, not one button: `action` renders a control beside the
// collapse toggle, and a button inside a button is invalid markup.
function SectionHeader({
  label,
  open,
  count,
  onToggle,
  action,
}: {
  label: string;
  open: boolean;
  count: number;
  onToggle: () => void;
  action?: React.ReactNode;
}) {
  return (
    <div className="group/section flex w-full items-center">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs font-semibold text-[var(--ink-muted)] transition hover:text-[var(--ink)]"
      >
        <ChevronIcon open={open} />
        <span>{label}</span>
        {count > 0 ? (
          <span className="ml-auto text-[10px] font-normal text-[var(--ink-muted)]">{count}</span>
        ) : null}
      </button>
      {action}
    </div>
  );
}

/**
 * A stable identity for a handler whose body reads fresh props and state.
 * The rows are memoized on callback identity, so a handler minted anew each
 * render would put every row back on the render path every time the rail's
 * owner breathes (a composer keystroke, a poll, a streamed token). The ref
 * is rewritten after each render, so a gesture always runs the latest
 * closure — never a stale one.
 */
function useEvent<Args extends unknown[], Result>(
  handler: (...args: Args) => Result,
): (...args: Args) => Result {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  return useCallback((...args: Args) => ref.current(...args), []);
}

interface ChatRowProps {
  onEditBot?: (botId: string) => void;
  chat: TerminalSidebarChat;
  selected: boolean;
  menuOpen: boolean;
  /** While Recents is being worked over, the row picks instead of opening. */
  mode?: RailMode;
  checked?: boolean;
  onPick?: (chat: TerminalSidebarChat) => void;
  onPrefetch?: (chat: TerminalSidebarChat) => void;
  onOpenMenu: (chat: TerminalSidebarChat) => void;
  onCloseMenu: () => void;
  onOpen: (chat: TerminalSidebarChat) => void;
  onStop?: (chat: TerminalSidebarChat) => void | Promise<void>;
  onRename: (chat: TerminalSidebarChat, title: string) => void;
  /** Follows the rename input's mounted life, so the rail can freeze its
   * order while one is open — a row that moves under a focused input blurs
   * it, and blur commits whatever was typed so far. */
  onRenamingChange: (chatId: string, renaming: boolean) => void;
  onTogglePin: (chat: TerminalSidebarChat) => void;
  onArchive: (chat: TerminalSidebarChat) => void;
  onDelete: (chat: TerminalSidebarChat) => void;
  /** One chat's mark, chosen from the row menu's Highlight dialog. */
  onHighlight: (chat: TerminalSidebarChat, highlight: string | null) => void;
  onMove?: (chat: TerminalSidebarChat, garden: TerminalWorkspace) => void;
}

/**
 * Rows compare their chat by field, not by reference: the rail's list is
 * rebuilt by a poll every few seconds and by every optimistic mutation, and
 * fresh-but-identical row objects were putting all N rows through a render
 * for every one of those — the lag felt when typing near or acting on the
 * rail. The callbacks are identity-compared, which is why the rail hands
 * every row the same stable functions for its whole life.
 */
function chatRowPropsEqual(prev: ChatRowProps, next: ChatRowProps): boolean {
  return (
    sameSidebarChat(prev.chat, next.chat) &&
    prev.selected === next.selected &&
    prev.menuOpen === next.menuOpen &&
    prev.mode === next.mode &&
    prev.checked === next.checked &&
    prev.onPick === next.onPick &&
    prev.onPrefetch === next.onPrefetch &&
    prev.onOpenMenu === next.onOpenMenu &&
    prev.onCloseMenu === next.onCloseMenu &&
    prev.onOpen === next.onOpen &&
    prev.onEditBot === next.onEditBot &&
    prev.onStop === next.onStop &&
    prev.onRename === next.onRename &&
    prev.onRenamingChange === next.onRenamingChange &&
    prev.onTogglePin === next.onTogglePin &&
    prev.onArchive === next.onArchive &&
    prev.onDelete === next.onDelete &&
    prev.onHighlight === next.onHighlight &&
    prev.onMove === next.onMove
  );
}

function sameSidebarChat(a: TerminalSidebarChat, b: TerminalSidebarChat): boolean {
  return (
    a.id === b.id &&
    a.memoryConversationId === b.memoryConversationId &&
    a.href === b.href &&
    a.title === b.title &&
    a.titlePrefix === b.titlePrefix &&
    a.defaultBotId === b.defaultBotId &&
    a.defaultBotContacted === b.defaultBotContacted &&
    a.updatedAt === b.updatedAt &&
    a.active === b.active &&
    a.pinned === b.pinned &&
    a.scheduled === b.scheduled &&
    a.hooked === b.hooked &&
    a.pending === b.pending &&
    a.highlight === b.highlight &&
    a.unread === b.unread &&
    a.movable === b.movable
  );
}

const ChatRow = memo(function ChatRow({
  onEditBot,
  chat,
  selected,
  menuOpen,
  mode = "idle",
  checked = false,
  onPick,
  onPrefetch,
  onOpenMenu,
  onCloseMenu,
  onOpen,
  onStop,
  onRename,
  onRenamingChange,
  onTogglePin,
  onArchive,
  onDelete,
  onHighlight,
  onMove,
}: ChatRowProps) {
  const [renaming, setRenaming] = useState(false);
  const [moving, setMoving] = useState(false);
  const closeMoveDialog = useCallback(() => setMoving(false), []);
  // The Highlight dialog takes the menu's place: the menu closes as it opens,
  // and it sits where the menu sat so the eye does not have to travel.
  const [highlighting, setHighlighting] = useState(false);
  const closeHighlightDialog = useCallback(() => setHighlighting(false), []);
  const [stopping, setStopping] = useState(false);
  const [draft, setDraft] = useState(chat.title);
  const [titleTransition, setTitleTransition] = useState<TitleTransition>({
    seenTitle: chat.title,
    phase: "idle",
    erasingTitle: chat.title,
  });
  // Prop-derived state is adjusted during render so the generated title's
  // first painted frame is already clipped; an effect would briefly flash the
  // complete name before beginning the typing reveal.
  if (titleTransition.seenTitle !== chat.title) {
    const renamed =
      PLACEHOLDER_CHAT_TITLES.has(titleTransition.seenTitle) &&
      !PLACEHOLDER_CHAT_TITLES.has(chat.title);
    setTitleTransition({
      seenTitle: chat.title,
      // The placeholder is unwritten before the real name is written, so the
      // rename reads as one continuous edit. Reduced motion has no travelling
      // clipping edge to unwind, so it goes straight to the fade.
      phase: renamed ? (prefersReducedTitleMotion() ? "typing" : "erasing") : "idle",
      erasingTitle: titleTransition.seenTitle,
    });
  }
  // Erasing still shows the outgoing placeholder; only afterwards does the row
  // start writing the name it was renamed to.
  const transitionTitle =
    titleTransition.phase === "erasing" ? titleTransition.erasingTitle : chat.title;
  // Measured when the menu is opened: the rail scrolls, so the menu is placed
  // against the viewport rather than inside the row.
  const [menuPosition, setMenuPosition] = useState<MenuPosition>({ top: 0, left: 0 });
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const marquee = useOverflowMarquee(titleRef);

  function showIntent() {
    marquee.start();
    if (mode === "idle" && !chat.pending) onPrefetch?.(chat);
  }

  // Reported through an effect rather than the handlers so every way out of
  // renaming — commit, Escape, or the row unmounting under a collapsed
  // section — releases the freeze.
  useEffect(() => {
    if (!renaming) return;
    onRenamingChange(chat.id, true);
    return () => onRenamingChange(chat.id, false);
  }, [renaming, chat.id, onRenamingChange]);

  function commitRename() {
    const title = draft.trim();
    setRenaming(false);
    if (title && title !== chat.title) onRename(chat, title);
    else setDraft(chat.title);
  }

  if (renaming) {
    return (
      <li className="px-1">
        <input
          autoFocus
          // The server stores at most 200 characters; letting more through
          // would show a title the next refresh silently shortens.
          maxLength={200}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitRename}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitRename();
            } else if (event.key === "Escape") {
              event.preventDefault();
              setDraft(chat.title);
              setRenaming(false);
            }
          }}
          aria-label={`Rename ${chat.title}`}
          className="neu-control w-full rounded-lg border border-[var(--line)] bg-[var(--paper-raised)] px-2 py-1.5 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--botanical)]"
        />
      </li>
    );
  }

  const highlight = chatHighlight(chat.highlight);
  const chatButton = (
    <button
      type="button"
      onClick={mode === "idle" ? () => onOpen(chat) : () => onPick?.(chat)}
      onMouseEnter={showIntent}
      onMouseLeave={marquee.stop}
      onFocus={showIntent}
      onBlur={marquee.stop}
      onPointerDown={() => {
        if (mode === "idle" && !chat.pending) onPrefetch?.(chat);
      }}
      title={mode === "highlighting" ? `Highlight ${chat.title}` : undefined}
      className="min-w-0 flex-1 rounded-lg px-2.5 py-[7px] text-left"
    >
      <span className="bb-chat-marquee text-[13px]">
        <span
          ref={titleRef}
          className="bb-chat-marquee-text"
          data-marquee={marquee.running ? "run" : undefined}
          data-title-renaming={TITLE_PHASE_ATTRIBUTE[titleTransition.phase]}
          onAnimationEnd={(event) => {
            if (event.animationName === "bb-chat-title-erase") {
              setTitleTransition((current) =>
                current.phase === "erasing" ? { ...current, phase: "typing" } : current,
              );
            } else if (
              event.animationName === "bb-chat-title-type" ||
              event.animationName === "bb-chat-title-fade"
            ) {
              setTitleTransition((current) => ({
                ...current,
                phase: "idle",
              }));
            }
          }}
          style={
            {
              ...marquee.style,
              "--bb-title-character-count": Math.max(1, transitionTitle.length),
              "--bb-title-erase-duration": `${titleEraseMs(titleTransition.erasingTitle)}ms`,
              "--bb-title-type-duration": `${titleTypeMs(chat.title)}ms`,
            } as CSSProperties
          }
        >
          {chat.defaultBotContacted ? transitionTitle : conversationDisplayTitle(transitionTitle, chat.titlePrefix)}
        </span>
      </span>
    </button>
  );

  return (
    <li
      // The pressed material means "the chat you are in" at rest and "picked"
      // while Recents is being selected over — two readings of one state, never
      // both at once, so a checked row cannot be mistaken for the open one.
      className={`bb-neu-conversation-row group relative flex items-center rounded-lg transition ${
        (mode === "selecting" ? checked : selected)
          ? "bb-neu-conversation-row-selected"
          : "text-[var(--ink)]"
      }`}
      // A marked chat carries its color at rest, in every mode: an edge bar for
      // the eye scanning the rail and a wash for the row it belongs to. Both are
      // mixed against the paper rather than painted over it, so one palette
      // works on the light and the dark surface.
      style={
        highlight
          ? {
              background: `color-mix(in srgb, ${highlight.color} 15%, transparent)`,
              boxShadow: `inset 3px 0 0 ${highlight.color}`,
            }
          : undefined
      }
    >
      {mode === "selecting" ? (
        // A sibling of the row button, never inside it: the whole row toggles the
        // box, and the box itself stays operable by keyboard on its own.
        <input
          type="checkbox"
          checked={checked}
          onChange={() => onPick?.(chat)}
          aria-label={`Select ${chat.title}`}
          className="ml-2.5 h-3.5 w-3.5 shrink-0 accent-[var(--botanical)]"
        />
      ) : null}
      {mode === "idle" ? (
        <ChatHoverPreview chat={chat} enabled={!menuOpen && !moving && !highlighting}>
          {chatButton}
        </ChatHoverPreview>
      ) : chatButton}
      {/* One spot for the whole life of a run: the automation marker and
          spinner while it works, then the dot until someone reads what came
          back. */}
      {chat.active ? (
        <span className="mr-1 inline-flex items-center gap-1">
          {chat.scheduled || chat.hooked ? (
            <span
              role="img"
              aria-label={chat.hooked ? "Started by a hook" : "Started by a scheduled task"}
              title={chat.hooked ? "Started by a hook" : "Started by a scheduled task"}
              className="inline-flex shrink-0 text-[var(--ink-muted)]"
            >
              <ScheduledIcon className="h-3.5 w-3.5" />
            </span>
          ) : null}
          <ActiveChatIcon
            label={`${chat.title} is running`}
            className="h-3.5 w-3.5"
            stopping={stopping}
            onStop={
              onStop
                ? () => {
                    if (stopping) return;
                    setStopping(true);
                    void Promise.resolve(onStop(chat)).finally(() => setStopping(false));
                  }
                : undefined
            }
          />
        </span>
      ) : chat.unread ? (
        <UnreadChatDot label={`${chat.title} finished — unread`} className="mr-2 h-2 w-2" />
      ) : null}
      {chat.defaultBotId && onEditBot && mode === "idle" ? (
        <button type="button" aria-label={`Edit ${chat.title}`} title={`Edit ${chat.title}`}
          onClick={() => onEditBot(chat.defaultBotId!)}
          className="mr-1 rounded-md p-1.5 text-[var(--ink-muted)] opacity-0 hover:bg-[var(--paper-strong)] focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"><Settings2 size={15} /></button>
      ) : null}
      {!chat.pending && !chat.defaultBotContacted && chat.titlePrefix !== PRIMARY_ORIGIN_LABEL ? (
        <span
          className={`mr-1 shrink-0 items-center gap-0.5 ${
            mode !== "idle"
              ? "hidden"
              : menuOpen
                ? "flex"
                // Shown while the row's hover preview is anchored to it too, by a rule
                // in globals.css (.bb-chat-row-actions) rather than a Tailwind has-variant.
                : "bb-chat-row-actions hidden group-hover:flex group-focus-within:flex"
          }`}
        >
          <button
            type="button"
            onClick={() => onTogglePin(chat)}
            title={chat.pinned ? "Unpin chat" : "Pin chat"}
            aria-label={chat.pinned ? `Unpin ${chat.title}` : `Pin ${chat.title}`}
            className={`rounded-md p-1 transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink-heading)] ${
              chat.pinned ? "text-[var(--botanical)]" : "text-[var(--ink-muted)]"
            }`}
          >
            <PinIcon filled={chat.pinned} />
          </button>
          <button
            ref={menuButtonRef}
            type="button"
            data-row-menu-button
            onClick={() => {
              if (menuOpen) {
                onCloseMenu();
                return;
              }
              const rect = menuButtonRef.current?.getBoundingClientRect();
              if (rect) {
                setMenuPosition(
                  menuPositionFor(rect, { width: window.innerWidth, height: window.innerHeight }),
                );
              }
              onOpenMenu(chat);
            }}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="More actions"
            aria-label={`More actions for ${chat.title}`}
            className="rounded-md p-1 text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink-heading)]"
          >
            <MoreIcon />
          </button>
        </span>
      ) : null}
      {/* The rail scrolls, so the menu is positioned against the viewport. */}
      {menuOpen ? (
        <RowMenu
          chat={chat}
          position={menuPosition}
          onClose={onCloseMenu}
          onRename={() => {
            onCloseMenu();
            setDraft(chat.title);
            setRenaming(true);
          }}
          onTogglePin={() => {
            onCloseMenu();
            onTogglePin(chat);
          }}
          onHighlight={() => {
            onCloseMenu();
            setHighlighting(true);
          }}
          onMove={
            onMove && chat.movable
              ? () => {
                  onCloseMenu();
                  setMoving(true);
                }
              : undefined
          }
          onArchive={() => {
            onCloseMenu();
            onArchive(chat);
          }}
          onDelete={() => {
            onCloseMenu();
            onDelete(chat);
          }}
        />
      ) : null}
      {highlighting ? (
        <HighlightDialog
          chat={chat}
          position={menuPosition}
          onClose={closeHighlightDialog}
          onPick={(highlight) => {
            setHighlighting(false);
            if (highlight !== chat.highlight) onHighlight(chat, highlight);
          }}
        />
      ) : null}
      {moving && onMove ? (
        <MoveToWorkspaceDialog
          chat={chat}
          position={menuPosition}
          onClose={closeMoveDialog}
          onPick={(garden) => {
            setMoving(false);
            onMove(chat, garden);
          }}
        />
      ) : null}
    </li>
  );
}, chatRowPropsEqual);

interface MenuPosition {
  top: number;
  left: number;
}

const MENU_WIDTH = 176;
const MENU_HEIGHT = 240;
// Five swatches, a heading and the eraser row, so it clamps against its own
// height rather than the shorter menu's.
const HIGHLIGHT_DIALOG_HEIGHT = 244;

/** Where the menu should sit given the button that opened it. */
export function menuPositionFor(
  anchor: { bottom: number; right: number },
  viewport: { width: number; height: number },
): MenuPosition {
  return {
    top: Math.max(8, Math.min(anchor.bottom + 4, viewport.height - MENU_HEIGHT - 8)),
    left: Math.max(8, Math.min(anchor.right - MENU_WIDTH + 8, viewport.width - MENU_WIDTH - 8)),
  };
}

/** Escape, or a press anywhere outside, closes a menu. Shared by both menus. */
function useDismissOnOutside(
  menuRef: React.RefObject<HTMLDivElement | null>,
  onClose: () => void,
) {
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      // The button that opened the menu closes it through its own click
      // handler; treating its mousedown as "outside" would reopen it.
      if (target?.closest?.("[data-row-menu-button]")) return;
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuRef, onClose]);
}

function RowMenu({
  chat,
  position,
  onClose,
  onRename,
  onTogglePin,
  onHighlight,
  onMove,
  onArchive,
  onDelete,
}: {
  chat: TerminalSidebarChat;
  position: MenuPosition;
  onClose: () => void;
  onRename: () => void;
  onTogglePin: () => void;
  onHighlight: () => void;
  onMove?: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useDismissOnOutside(menuRef, onClose);

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Actions for ${chat.title}`}
      style={{ top: position.top, left: position.left }}
      className="fixed z-[70] w-44 overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-raised)] py-1 shadow-[0_10px_26px_rgba(0,0,0,0.18)]"
    >
      <button
        type="button"
        role="menuitem"
        onClick={onRename}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
      >
        <svg className="h-4 w-4 text-[var(--ink-muted)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M16.86 4.49a1.88 1.88 0 1 1 2.65 2.65L8.4 18.25l-3.53.88.88-3.53L16.86 4.49Z" />
        </svg>
        Rename
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={onTogglePin}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
      >
        <PinIcon className="h-4 w-4 text-[var(--ink-muted)]" filled={chat.pinned} />
        {chat.pinned ? "Unpin chat" : "Pin chat"}
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={onHighlight}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
      >
        <HighlighterIcon className="h-4 w-4 text-[var(--ink-muted)]" />
        Highlight chat
      </button>
      {onMove ? (
        <button
          type="button"
          role="menuitem"
          onClick={onMove}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
        >
          <FolderInput className="h-4 w-4 text-[var(--ink-muted)]" strokeWidth={1.7} aria-hidden />
          Move to workspace
        </button>
      ) : null}
      <button
        type="button"
        role="menuitem"
        onClick={onArchive}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
      >
        <Archive className="h-4 w-4 text-[var(--ink-muted)]" strokeWidth={1.7} aria-hidden />
        Archive
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={onDelete}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[#9a4438] transition hover:bg-[color-mix(in_srgb,#9a4438_10%,transparent)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} aria-hidden>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 7h14M10 7V5.5A1.5 1.5 0 0 1 11.5 4h1A1.5 1.5 0 0 1 14 5.5V7m-6 0 .6 12.1A1.5 1.5 0 0 0 10.1 20.5h3.8a1.5 1.5 0 0 0 1.5-1.4L16 7" />
        </svg>
        Delete
      </button>
    </div>
  );
}

/** Pick the garden a terminal chat moves into. Sits where the row menu sat. */
function MoveToWorkspaceDialog({
  chat,
  position,
  onClose,
  onPick,
}: {
  chat: TerminalSidebarChat;
  position: MenuPosition;
  onClose: () => void;
  onPick: (garden: TerminalWorkspace) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDismissOnOutside(dialogRef, onClose);
  const [gardens, setGardens] = useState<TerminalWorkspace[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/clusters", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const body = await response.json();
        const list = (Array.isArray(body.clusters) ? body.clusters : []) as TerminalWorkspace[];
        setGardens(
          list
            .filter((item) => item && typeof item.slug === "string" && typeof item.name === "string")
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);
  const height = 280;
  const top =
    typeof window === "undefined"
      ? position.top
      : Math.max(8, Math.min(position.top, window.innerHeight - height - 8));

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label={`Move ${chat.title} to a workspace`}
      style={{ top, left: position.left, maxHeight: height }}
      className="fixed z-[70] flex w-52 flex-col overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-raised)] py-1 shadow-[0_10px_26px_rgba(0,0,0,0.18)]"
    >
      <div className="flex items-center gap-2 px-3 pb-1 pt-1.5 text-[12px] font-medium text-[var(--ink-muted)]">
        <FolderInput className="h-3.5 w-3.5" strokeWidth={1.7} aria-hidden />
        Move to workspace
      </div>
      <div className="min-h-0 overflow-y-auto">
        {failed ? (
          <p className="px-3 py-2 text-[13px] text-[#9a4438]">Workspaces could not be loaded.</p>
        ) : gardens === null ? (
          <p className="px-3 py-2 text-[13px] text-[var(--ink-muted)]">Loading.</p>
        ) : gardens.length === 0 ? (
          <p className="px-3 py-2 text-[13px] text-[var(--ink-muted)]">No gardens yet.</p>
        ) : (
          gardens.map((garden) => (
            <button
              key={garden.slug}
              type="button"
              onClick={() => onPick(garden)}
              className="flex w-full items-center px-3 py-1.5 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
            >
              <span className="truncate">{garden.name}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}

/**
 * One chat's highlight, picked from the row menu. The Recents menu's pen is
 * for sweeping many chats; this is the single-chat path, so every color is
 * named and the current one is checked rather than left to be inferred from
 * the row's tint behind the dialog.
 */
function HighlightDialog({
  chat,
  position,
  onClose,
  onPick,
}: {
  chat: TerminalSidebarChat;
  position: MenuPosition;
  onClose: () => void;
  onPick: (highlight: string | null) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDismissOnOutside(dialogRef, onClose);
  // Opened from the menu's measured spot, but taller than it, so re-clamp
  // against the bottom of the viewport with the dialog's own height.
  const top =
    typeof window === "undefined"
      ? position.top
      : Math.max(8, Math.min(position.top, window.innerHeight - HIGHLIGHT_DIALOG_HEIGHT - 8));

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label={`Highlight ${chat.title}`}
      style={{ top, left: position.left }}
      className="fixed z-[70] w-44 overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-raised)] py-1 shadow-[0_10px_26px_rgba(0,0,0,0.18)]"
    >
      <div className="flex items-center gap-2 px-3 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-[0.08em] text-[var(--ink-muted)]">
        <HighlighterIcon className="h-3.5 w-3.5" />
        Highlight
      </div>
      {CHAT_HIGHLIGHTS.map((highlight) => {
        const current = chat.highlight === highlight.id;
        return (
          <button
            key={highlight.id}
            type="button"
            onClick={() => onPick(highlight.id)}
            aria-pressed={current}
            className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
          >
            <span
              aria-hidden
              className="h-3.5 w-3.5 shrink-0 rounded-full"
              style={{ background: highlight.color }}
            />
            <span className="flex-1">{highlight.label}</span>
            {current ? (
              <svg className="h-3.5 w-3.5 text-[var(--ink-heading)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden>
                <path strokeLinecap="round" strokeLinejoin="round" d="m5 12.5 4.5 4.5L19 7.5" />
              </svg>
            ) : null}
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => onPick(null)}
        disabled={chat.highlight === null}
        className="mt-1 flex w-full items-center gap-2.5 border-t border-[var(--line)] px-3 py-2 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)] disabled:cursor-default disabled:opacity-45 disabled:hover:bg-transparent"
      >
        <span
          aria-hidden
          className="flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-[var(--line-strong)] text-[var(--ink-muted)]"
        >
          <svg className="h-2 w-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} aria-hidden>
            <path strokeLinecap="round" d="m6 6 12 12M18 6 6 18" />
          </svg>
        </span>
        Remove highlight
      </button>
    </div>
  );
}

/** The hover-revealed dots on a section header. Mirrors the per-chat control. */
function SectionMenuButton({
  label,
  open,
  onOpen,
  onClose,
}: {
  label: string;
  open: boolean;
  onOpen: (position: MenuPosition) => void;
  onClose: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);

  return (
    <button
      ref={buttonRef}
      type="button"
      data-row-menu-button
      onClick={() => {
        if (open) {
          onClose();
          return;
        }
        const rect = buttonRef.current?.getBoundingClientRect();
        onOpen(
          rect
            ? menuPositionFor(rect, { width: window.innerWidth, height: window.innerHeight })
            : { top: 0, left: 0 },
        );
      }}
      aria-haspopup="menu"
      aria-expanded={open}
      title={`${label} actions`}
      aria-label={`More actions for ${label}`}
      className={`mr-1 shrink-0 rounded-md p-1 text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink-heading)] ${
        open ? "block" : "hidden group-hover/section:block group-focus-within/section:block"
      }`}
    >
      <MoreIcon className="h-3.5 w-3.5" />
    </button>
  );
}

function RecentsMenu({
  position,
  onClose,
  onStartSelecting,
  onStartHighlighting,
}: {
  position: MenuPosition;
  onClose: () => void;
  onStartSelecting: () => void;
  onStartHighlighting: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  useDismissOnOutside(menuRef, onClose);

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Actions for Recents"
      style={{ top: position.top, left: position.left }}
      className="fixed z-[70] w-48 overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-raised)] py-1 shadow-[0_10px_26px_rgba(0,0,0,0.18)]"
    >
      <button
        type="button"
        role="menuitem"
        onClick={onStartSelecting}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
      >
        <SelectIcon className="h-4 w-4 text-[var(--ink-muted)]" />
        Select chats
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={onStartHighlighting}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[13px] text-[var(--ink)] transition hover:bg-[var(--paper-surface)]"
      >
        <HighlighterIcon className="h-4 w-4 text-[var(--ink-muted)]" />
        Highlight chats
      </button>
    </div>
  );
}

/**
 * The bar Recents grows while it is being marked: pick up a color, then click
 * chats to paint them. The pen stays in hand between chats, which is the whole
 * point of a mode — marking five chats is five clicks, not five menus.
 */
function HighlightBar({
  pen,
  onPickPen,
  onDone,
}: {
  pen: string | null;
  onPickPen: (highlight: string | null) => void;
  onDone: () => void;
}) {
  return (
    <div className="mb-1 flex items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-raised)] px-1.5 py-1">
      {CHAT_HIGHLIGHTS.map((highlight) => (
        <button
          key={highlight.id}
          type="button"
          onClick={() => onPickPen(highlight.id)}
          aria-pressed={pen === highlight.id}
          title={highlight.label}
          aria-label={`${highlight.label} highlighter`}
          className={`h-4 w-4 shrink-0 rounded-full transition ${
            pen === highlight.id
              ? "ring-2 ring-[var(--ink-heading)] ring-offset-1 ring-offset-[var(--paper-raised)]"
              : "hover:scale-110"
          }`}
          style={{ background: highlight.color }}
        />
      ))}
      {/* The eraser is the same pen holding no color, so clearing a row is the
          same click as marking one. */}
      <button
        type="button"
        onClick={() => onPickPen(null)}
        aria-pressed={pen === null}
        title="Erase"
        aria-label="Eraser"
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--line-strong)] text-[var(--ink-muted)] transition ${
          pen === null
            ? "ring-2 ring-[var(--ink-heading)] ring-offset-1 ring-offset-[var(--paper-raised)]"
            : "hover:text-[var(--ink)]"
        }`}
      >
        <svg className="h-2.5 w-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} aria-hidden>
          <path strokeLinecap="round" d="m6 6 12 12M18 6 6 18" />
        </svg>
      </button>
      <button
        type="button"
        onClick={onDone}
        className="ml-auto rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink)] transition hover:bg-[var(--paper-strong)]"
      >
        Done
      </button>
    </div>
  );
}

/** The bar Recents grows while chats are being picked. */
function SelectionBar({
  count,
  total,
  onSelectAll,
  onClear,
  onDelete,
  onCancel,
}: {
  count: number;
  total: number;
  onSelectAll: () => void;
  onClear: () => void;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const allSelected = count === total && total > 0;
  return (
    <div className="mb-1 flex items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--paper-raised)] px-1.5 py-1">
      <button
        type="button"
        onClick={allSelected ? onClear : onSelectAll}
        className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink)] transition hover:bg-[var(--paper-strong)]"
      >
        {allSelected ? "Clear" : "Select all"}
      </button>
      <button
        type="button"
        onClick={onDelete}
        disabled={count === 0}
        className="ml-auto rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[#9a4438] transition hover:bg-[color-mix(in_srgb,#9a4438_12%,transparent)] disabled:cursor-not-allowed disabled:opacity-40"
      >
        Delete{count > 0 ? ` ${count}` : ""}
      </button>
      <button
        type="button"
        onClick={onCancel}
        className="rounded-md px-1.5 py-0.5 text-[11px] text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink)]"
      >
        Cancel
      </button>
    </div>
  );
}

export default function TerminalSidebar({
  chats: listedChats,
  loading,
  error,
  onReloadHistory,
  activeChatId,
  openPanel,
  onNewChat,
  newChatDisabled = false,
  newChatWorkspace,
  onTogglePanel,
  panels = TERMINAL_PANELS,
  onOpenSearch,
  onPrefetchChat,
  onOpenChat,
  onStopChat,
  onRenameChat,
  onTogglePin,
  onArchiveChat,
  onDeleteChat,
  onDeleteChats,
  onHighlightChat,
  onMoveChat,
  recentsAction,
  showBots = false,
  onEditBot,
  surface = "paper",
  collapsed,
  onToggleCollapsed,
  resize,
}: Props) {
  // Hosts rebuild every row object whenever any chat changes. Rows whose
  // fields did not change keep their old object, so the memoized rows bail.
  const chats = useStableRows(listedChats);
  // The rail only mounts once the dock is open, so reading the stored state
  // during the first render cannot desynchronize from server HTML.
  const [sections, setSections] = useState(readSectionState);
  const recentsReveal = useLoadingTextReveal(loading && sections.recents);
  const [menuChatId, setMenuChatId] = useState<string | null>(null);
  const [recentsMenu, setRecentsMenu] = useState<MenuPosition | null>(null);
  // What the rail is doing to Recents. Only Recents is worked over: a pinned
  // chat is one the user asked to keep, so it stays out of every sweep.
  const [mode, setMode] = useState<RailMode>("idle");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  // The color in hand while highlighting; null is the eraser.
  const [pen, setPen] = useState<string | null>(CHAT_HIGHLIGHTS[0].id);

  // While a rename input is open the rail renders the list as it stood when
  // editing began. The list refreshes every few seconds, and a refresh that
  // reorders rows moves the focused input's DOM node, which blurs it — and
  // blur commits a half-typed title. Freezing the order for the few seconds
  // of typing is invisible; losing the input mid-word is not. The live list
  // rides a ref so the freeze handler can stay referentially stable — its
  // identity feeds the row effect that reports the input's mounted life.
  const liveChats = useRef(chats);
  useEffect(() => {
    liveChats.current = chats;
  });
  const [frozen, setFrozen] = useState<{
    chatId: string;
    chats: TerminalSidebarChat[];
  } | null>(null);
  const handleRenamingChange = useCallback((chatId: string, renaming: boolean) => {
    if (renaming) setFrozen({ chatId, chats: liveChats.current });
    else setFrozen((current) => (current?.chatId === chatId ? null : current));
  }, []);
  const allChats = frozen ? frozen.chats : chats;
  const botChats = allChats.filter(chat => chat.defaultBotContacted === true);
  const visibleChats = allChats.filter(chat => chat.defaultBotContacted === undefined);

  // A scheduled chat is still the same durable conversation. Only its active
  // turn changes placement: it works under Scheduled with the standard loader,
  // then falls through to Pinned/Recents when it finishes. Keeping it in the
  // same `chats` array lets the unread edge detector raise the green dot.
  const pinned = visibleChats.filter((chat) => chat.pinned);
  const recents = visibleChats.filter((chat) => !chat.pinned);
  const scheduled = visibleChats.filter((chat) => chat.scheduled && chat.active);
  const scheduledIds = new Set(scheduled.map((chat) => chat.id));
  // These arrays are fresh derivations for this render, so removing scheduled
  // rows in place cannot affect props or state. Keeping the ordinary grouping
  // as the first pass also makes the Pinned/Recents invariant easy to inspect.
  for (const chats of [pinned, recents]) {
    for (let index = chats.length - 1; index >= 0; index -= 1) {
      if (scheduledIds.has(chats[index].id)) chats.splice(index, 1);
    }
  }

  // Recents is drawn progressively (see progressive-rows). Rows the rail must
  // keep drawn wherever they sit: the open chat, the one whose menu is open,
  // and the one being renamed.
  let keepRecentIndex = -1;
  recents.forEach((chat, index) => {
    if (chat.id === activeChatId || chat.id === menuChatId || chat.id === frozen?.chatId) keepRecentIndex = index;
  });
  const {
    shown: shownRecentCount,
    scroller: recentsScroller,
    spacer: recentsSpacer,
  } = useProgressiveRows({
    total: recents.length,
    keepIndex: keepRecentIndex,
  });
  const shownRecents = shownRecentCount < recents.length ? recents.slice(0, shownRecentCount) : recents;

  const stopWorking = useCallback(() => {
    setMode("idle");
    setSelectedIds(new Set());
  }, []);

  const toggleSection = useCallback(
    (key: keyof typeof sections) => {
      setSections((current) => {
        const next = { ...current, [key]: !current[key] };
        window.localStorage.setItem(SECTION_STATE_KEY, JSON.stringify(next));
        // Collapsing Recents hides the rows and the bar that acts on them;
        // leaving the mode alive would make it invisible state.
        if (key === "recents" && !next.recents) stopWorking();
        return next;
      });
    },
    [stopWorking],
  );

  // Collapsing takes the list away, and everything that acts on the list goes
  // with it. The menus are fixed-positioned, so one left open would otherwise
  // hang in the transcript beside a rail that no longer shows its rows.
  useEffect(() => {
    if (!collapsed) return;
    setMenuChatId(null);
    setRecentsMenu(null);
    stopWorking();
  }, [collapsed, stopWorking]);

  // Escape leaves either mode, the same way it closes a menu.
  useEffect(() => {
    if (mode === "idle") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") stopWorking();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, stopWorking]);

  // Checked ids are intersected with the list on every render rather than
  // pruned when it changes: a chat can leave Recents while it is checked (it
  // was deleted here, deleted in another tab, or pinned), and deriving keeps
  // the count and the delete honest without a second copy of the list. The
  // ones that failed to delete are still there, so they stay checked.
  const workableRecents = recents.filter((chat) => !chat.pending);
  const selectedChats = workableRecents.filter((chat) => selectedIds.has(chat.id));

  const toggleChecked = useCallback((id: string) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  // Painting a chat that already carries the pen's color lifts it instead, so
  // one pen both marks and unmarks and a mis-click is undone by repeating it.
  const paint = (chat: TerminalSidebarChat) =>
    onHighlightChat(chat, chat.highlight === pen ? null : pen);

  // Every row gets these same functions for its whole life. Identity is the
  // contract: ChatRow bails out of rendering on it, and the hosts pass inline
  // handlers whose identity changes on their every render, so the wrap here
  // is what keeps N rows off the render path when one thing changes.
  const pickChat = useEvent((chat: TerminalSidebarChat) => {
    if (mode === "selecting") toggleChecked(chat.id);
    else paint(chat);
  });
  const prefetchChat = useEvent((chat: TerminalSidebarChat) => onPrefetchChat?.(chat));
  const openChat = useEvent((chat: TerminalSidebarChat) => onOpenChat(chat));
  const stopChat = useEvent((chat: TerminalSidebarChat) => onStopChat?.(chat));
  const renameChat = useEvent((chat: TerminalSidebarChat, title: string) =>
    onRenameChat(chat, title),
  );
  const togglePinned = useEvent((chat: TerminalSidebarChat) => onTogglePin(chat));
  const archiveChat = useEvent((chat: TerminalSidebarChat) => onArchiveChat(chat));
  const deleteChat = useEvent((chat: TerminalSidebarChat) => onDeleteChat(chat));
  const highlightChat = useEvent(
    (chat: TerminalSidebarChat, highlight: string | null) => onHighlightChat(chat, highlight),
  );
  const moveChat = useEvent((chat: TerminalSidebarChat, garden: TerminalWorkspace) =>
    onMoveChat?.(chat, garden),
  );
  const openMenu = useCallback(
    (chat: TerminalSidebarChat) => setMenuChatId(chat.id),
    [],
  );
  const closeMenu = useCallback(() => setMenuChatId(null), []);

  // Collapsed the actions stack as a centered column of icons; open they are a
  // list of rows.
  const navClassName = collapsed
    ? "flex flex-col items-center gap-0.5 p-2"
    : "space-y-0.5 p-2";

  const renderRow = (chat: TerminalSidebarChat, workable = false) => (
    <ChatRow
      key={chat.id}
      chat={chat}
      onEditBot={onEditBot}
      selected={chat.id === activeChatId}
      menuOpen={menuChatId === chat.id}
      mode={workable && !chat.pending ? mode : "idle"}
      checked={selectedIds.has(chat.id)}
      onPick={pickChat}
      onPrefetch={prefetchChat}
      onOpenMenu={openMenu}
      onCloseMenu={closeMenu}
      onOpen={openChat}
      onStop={onStopChat ? stopChat : undefined}
      onRename={renameChat}
      onRenamingChange={handleRenamingChange}
      onTogglePin={togglePinned}
      onArchive={archiveChat}
      onDelete={deleteChat}
      onHighlight={highlightChat}
      onMove={onMoveChat ? moveChat : undefined}
    />
  );

  return (
    // The rail and the divider that moves it are one unit: the divider is the
    // rail's right edge, so it travels with the width instead of sitting in the
    // toolbar as a separate button.
    <div className="flex shrink-0">
      {/* The shared rail class paints a green-tinted gradient off --paper-bg, and
          it is unlayered CSS, so a background utility cannot beat it. In the
          Terminal the rail is meant to read as the same paper as the chat and
          the panels beside it, so the surface is overridden here and only the
          class's edge shadow is kept; a garden keeps the green. */}
      <aside
        style={{
          ...(surface === "paper" ? { background: "var(--paper-surface)" } : null),
          // A dragged width is the pointer's to set, so the transition steps
          // aside for the length of the gesture — animating toward a position
          // that moves every frame is what makes a drag feel like syrup.
          ...(resize ? { width: resize.width } : null),
        }}
        className={`bb-neu-sidebar-left flex shrink-0 flex-col overflow-hidden text-[var(--ink)] ${
          resize?.dragging ? "" : "bb-rail-travel"
        } ${resize ? "" : collapsed ? "w-[52px]" : "w-[260px]"}`}
      >
        <nav aria-label="Terminal actions" className={navClassName}>
          {newChatWorkspace ? (
            <TerminalWorkspaceMenu {...newChatWorkspace}>
              <NavButton
                label="New chat"
                icon={<NewChatIcon />}
                compact={collapsed}
                disabled={newChatDisabled}
                allowContextMenuWhenDisabled
                title={`New chats: ${newChatWorkspace.selected?.name ?? "No workspace"}. Right-click to choose a workspace.`}
                onClick={onNewChat}
              />
            </TerminalWorkspaceMenu>
          ) : (
            <NavButton
              label="New chat"
              icon={<NewChatIcon />}
              compact={collapsed}
              disabled={newChatDisabled}
              onClick={onNewChat}
            />
          )}
          {panels.includes("artifacts") ? (
            <NavButton
              label="Artifacts"
              icon={<ArtifactArchiveIcon className="h-[18px] w-[18px]" />}
              active={openPanel === "artifacts"}
              compact={collapsed}
              onClick={() => onTogglePanel("artifacts")}
            />
          ) : null}
          {panels.includes("documents") ? (
            <NavButton
              label="Documents"
              icon={<DocumentsIcon />}
              active={openPanel === "documents"}
              compact={collapsed}
              onClick={() => onTogglePanel("documents")}
            />
          ) : null}
          {panels.includes("uploads") ? (
            <NavButton
              label="Uploads"
              icon={<UploadsIcon />}
              active={openPanel === "uploads"}
              compact={collapsed}
              onClick={() => onTogglePanel("uploads")}
            />
          ) : null}
          <NavButton
            label="Search"
            icon={<SearchIcon />}
            compact={collapsed}
            onClick={onOpenSearch}
          />
          {panels.includes("scheduled") ? (
            <NavButton
              label="Scheduled"
              icon={<ScheduledIcon />}
              active={openPanel === "scheduled"}
              compact={collapsed}
              onClick={() => onTogglePanel("scheduled")}
            />
          ) : null}
          {panels.includes("hooks") ? (
            <NavButton
              label="Hooks"
              icon={<HooksIcon />}
              active={openPanel === "hooks"}
              compact={collapsed}
              onClick={() => onTogglePanel("hooks")}
            />
          ) : null}
          {panels.includes("starred") ? (
            <NavButton
              label="Starred"
              icon={<Star className="h-[18px] w-[18px]" />}
              active={openPanel === "starred"}
              compact={collapsed}
              onClick={() => onTogglePanel("starred")}
            />
          ) : null}
          {panels.includes("archived") ? (
            <NavButton
              label="Archived"
              icon={<Archive className="h-[18px] w-[18px]" strokeWidth={1.7} />}
              active={openPanel === "archived"}
              compact={collapsed}
              onClick={() => onTogglePanel("archived")}
            />
          ) : null}
          {panels.includes("processes") ? (
            <NavButton
              label="Processes"
              icon={<ProcessesIcon />}
              active={openPanel === "processes"}
              compact={collapsed}
              onClick={() => onTogglePanel("processes")}
            />
          ) : null}
        </nav>

        <div
          // Collapsed, the list is not narrowed — it is gone. A 52px column of
          // clipped chat names would be noise, and hiding it keeps the rows out
          // of the tab order while the rail is shut.
          hidden={collapsed}
          ref={recentsScroller}
          className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
        >
          {error && onReloadHistory ? (
            <ReloadableFetchError className="px-2 pb-1 text-[11px]" message={error}
              label="Retry loading chats" disabled={loading} onReload={onReloadHistory} />
          ) : error ? <p className="px-2 pb-1 text-[11px] text-[#9a4438]">{error}</p> : null}

          {showBots ? (
            <section className="pt-1">
              <SectionHeader label="Bots" open={sections.bots} count={botChats.length} onToggle={() => toggleSection("bots")}
                action={onEditBot && <button type="button" aria-label="Manage bots" title="Manage bots" onClick={() => onEditBot()}
                  className="mr-1 rounded-md p-1.5 text-[var(--ink-muted)] opacity-0 hover:bg-[var(--paper-strong)] group-hover/section:opacity-100 group-focus-within/section:opacity-100 [@media(hover:none)]:opacity-100"><Settings2 size={15} /></button>} />
              {sections.bots && botChats.length > 0 ? <ul className="space-y-0.5">{botChats.map(chat => renderRow(chat))}</ul> : null}
            </section>
          ) : null}
          {pinned.length > 0 ? (
            <section className="pt-1">
              <SectionHeader
                label="Pinned"
                open={sections.pinned}
                count={pinned.length}
                onToggle={() => toggleSection("pinned")}
              />
              {sections.pinned ? (
                <ul className="space-y-0.5">{pinned.map((chat) => renderRow(chat))}</ul>
              ) : null}
            </section>
          ) : null}

          {scheduled.length > 0 ? (
            <section className="pt-1">
              <SectionHeader
                label="Scheduled"
                open={sections.scheduled}
                count={scheduled.length}
                onToggle={() => toggleSection("scheduled")}
              />
              {sections.scheduled ? (
                <ul className="space-y-0.5">
                  {scheduled.map((chat) => renderRow(chat))}
                </ul>
              ) : null}
            </section>
          ) : null}

          <section className="pt-1">
            <SectionHeader
              label="Recents"
              open={sections.recents}
              count={loading ? 0 : recents.length}
              onToggle={() => toggleSection("recents")}
              action={
                <>
                  {mode === "idle" ? recentsAction : null}
                  {mode === "idle" ? (
                    <button
                      type="button"
                      title="New chat"
                      aria-label="New chat"
                      disabled={newChatDisabled}
                      onClick={() => {
                        setRecentsMenu(null);
                        onNewChat();
                      }}
                      className="mr-1 hidden shrink-0 rounded-md p-1 text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink-heading)] group-hover/section:block group-focus-within/section:block focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink-muted)] disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <NewChatIcon className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                  {workableRecents.length > 0 && mode === "idle" ? (
                    <SectionMenuButton
                      label="Recents"
                      open={recentsMenu !== null}
                      onOpen={setRecentsMenu}
                      onClose={() => setRecentsMenu(null)}
                    />
                  ) : null}
                </>
              }
            />
            {recentsMenu ? (
              <RecentsMenu
                position={recentsMenu}
                onClose={() => setRecentsMenu(null)}
                onStartSelecting={() => {
                  setRecentsMenu(null);
                  setSelectedIds(new Set());
                  setMode("selecting");
                  // Working on a collapsed section would show nothing.
                  if (!sections.recents) toggleSection("recents");
                }}
                onStartHighlighting={() => {
                  setRecentsMenu(null);
                  setMode("highlighting");
                  if (!sections.recents) toggleSection("recents");
                }}
              />
            ) : null}
            {sections.recents ? (
              loading ? (
                <ChatHistoryLoading />
              ) : recents.length === 0 ? (
                // "No chats yet" is a claim about the account, so it is only
                // made when a refresh actually came back saying so. A list that
                // is empty because the request failed says nothing of the kind,
                // and the error above the section is already carrying that.
                error ? null : (
                  <p ref={recentsReveal} className="px-2 py-6 text-center text-xs text-[var(--ink-muted)]">
                    {botChats.length > 0 || scheduled.length > 0 ? "No recent chats" : pinned.length > 0 ? "Everything is pinned" : "No chats yet"}
                  </p>
                )
              ) : (
                <>
                  {mode === "selecting" ? (
                    <SelectionBar
                      count={selectedChats.length}
                      total={workableRecents.length}
                      onSelectAll={() =>
                        setSelectedIds(new Set(workableRecents.map((chat) => chat.id)))
                      }
                      onClear={() => setSelectedIds(new Set())}
                      onDelete={() => onDeleteChats(selectedChats)}
                      onCancel={stopWorking}
                    />
                  ) : null}
                  {mode === "highlighting" ? (
                    <HighlightBar pen={pen} onPickPen={setPen} onDone={stopWorking} />
                  ) : null}
                  <ul ref={recentsReveal} className="space-y-0.5">{shownRecents.map((chat) => renderRow(chat, true))}</ul>
                  {/* As tall as the undrawn rows, so the scrollbar matches the full list. */}
                  {shownRecents.length < recents.length ? <div ref={recentsSpacer} aria-hidden="true" /> : null}
                </>
              )
            ) : null}
          </section>
        </div>
      </aside>
      <RailDivider
        collapsed={collapsed}
        onToggle={onToggleCollapsed}
        name="Toggle the sidebar"
        moves="the chat list"
        onPointerDown={resize?.onPointerDown}
        dragging={resize?.dragging}
      />
    </div>
  );
}
