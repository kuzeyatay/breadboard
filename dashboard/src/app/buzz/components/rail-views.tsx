"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowRight, AtSign, Check, CheckCheck, Hash, Inbox, MailPlus, MessageSquareText, MessagesSquare, RefreshCw } from "lucide-react";

import { requestJson } from "../lib/message-state";
import { cn } from "@/app/buzz/lib/cn";
import BreadboardLoader from "@/app/components/breadboard-loader";
import CrumbsIcon from "@/app/components/crumbs-icon";
import { UserAvatar } from "@/app/buzz/ui/UserAvatar";
import { DirectChatView, DmPicker, dmName } from "./direct-chat";
import type { DirectChat } from "@/lib/crumbs/direct-messages";
import type { CrumbsPerson } from "@/lib/crumbs/core";
import type {
  BuzzInboxItem,
  BuzzInvite,
  BuzzMessageHit,
} from "../types.ts";

export interface RailViewData {
  /** Other people's messages across every room, newest first, read and unread. */
  activity: BuzzInboxItem[];
  unread: BuzzMessageHit[];
  invites: BuzzInvite[];
}

/** Poll less often from a room to keep the Inbox badge current. */
export function useRailViews(active: boolean) {
  const [directChats, setDirectChats] = useState<DirectChat[]>([]);
  const [dmError, setDmError] = useState<string | null>(null);
  const [data, setData] = useState<RailViewData>({
    activity: [],
    unread: [],
    invites: [],
  });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const direct = requestJson<{ chats: DirectChat[] }>("/api/crumbs?view=dm-chats")
      .then(data => { setDirectChats(data.chats ?? []); setDmError(null); })
      .catch(error => setDmError(error instanceof Error ? error.message : "Private chats could not be refreshed."));
    try {
      const next = await requestJson<Partial<RailViewData>>("/api/buzz/inbox");
      setData({ activity: next.activity ?? [], unread: next.unread ?? [], invites: next.invites ?? [] });
      setError(null);
    } catch (error) { setError(error instanceof Error ? error.message : "Inbox could not be refreshed."); } finally {
      await direct;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, active ? 12000 : 45000);
    return () => clearInterval(timer);
  }, [active, load]);

  return { ...data, directChats, dmError, loading, error, refresh: load };
}

function EmptyState({
  icon: Icon,
  title,
  body,
}: {
  icon: typeof Inbox;
  title: string;
  body: string;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
      <Icon className="size-6 text-muted-foreground/60" />
      <p className="text-sm font-semibold">{title}</p>
      <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">{body}</p>
    </div>
  );
}

/** A time a person reads at a glance: the hour today, then the weekday, then the date. */
function inboxTime(iso: string, now = Date.now()): string {
  const date = new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "";
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const daysAgo = Math.ceil((startOfToday.getTime() - date.getTime()) / 86_400_000);
  if (daysAgo <= 0) return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (daysAgo === 1) return "Yesterday";
  if (daysAgo < 7) return date.toLocaleDateString([], { weekday: "long" });
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** A message as one line of plain words: its markdown marks are for the room, not for a preview. */
function previewText(item: BuzzInboxItem): string {
  const text = item.message.body
    .replace(/```[\s\S]*?```/g, " code ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~>#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text) return text;
  const files = Array.isArray(item.message.metadata?.attachments) ? item.message.metadata.attachments.length : 0;
  return files > 1 ? `Sent ${files} files` : files === 1 ? "Sent a file" : "…";
}

type InboxFilter = "all" | "unread" | "mentions";

const INBOX_FILTERS: Array<{ id: InboxFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "unread", label: "Unread" },
  { id: "mentions", label: "Mentions" },
];

/** How many of a room's lines the inbox shows before sending the reader to the room for the rest. */
const LINES_PER_ROOM = 4;

interface InboxRoom {
  key: string;
  newest: BuzzInboxItem;
  items: BuzzInboxItem[];
  unread: number;
  mentions: number;
}

/** Messages gathered by the room they were written in, the most recently active room first. */
function groupByRoom(activity: BuzzInboxItem[]): InboxRoom[] {
  const rooms = new Map<string, InboxRoom>();
  // `activity` arrives newest first, so the first message seen for a room is its newest.
  for (const item of activity) {
    let room = rooms.get(item.roomPublicId);
    if (!room) {
      room = { key: item.roomPublicId, newest: item, items: [], unread: 0, mentions: 0 };
      rooms.set(item.roomPublicId, room);
    }
    room.items.push(item);
    if (item.unread) room.unread += 1;
    if (item.unread && item.mentionsYou) room.mentions += 1;
  }
  return [...rooms.values()];
}

export function InboxView({
  directChats = [],
  dmError,
  activity,
  invites,
  loading,
  onRefresh,
  onOpen,
  onRespondToInvite,
  onMarkRead,
}: {
  directChats?: DirectChat[];
  dmError?: string | null;
  /** Other people's and agents' messages across every room, newest first. */
  activity: BuzzInboxItem[];
  invites: BuzzInvite[];
  loading: boolean;
  onRefresh: () => void;
  onOpen: (hit: BuzzMessageHit) => void;
  onRespondToInvite: (invite: BuzzInvite, accept: boolean) => void | Promise<void>;
  /** Mark one room read, or every room when none is named. */
  onMarkRead?: (roomPublicId?: string) => void | Promise<void>;
}) {
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [picking, setPicking] = useState(false);
  const [peer, setPeer] = useState<CrumbsPerson | null>(null);
  const unreadCount = activity.filter((item) => item.unread).length + directChats.reduce((n, chat) => n + chat.unread, 0);
  const mentionCount = activity.filter((item) => item.unread && item.mentionsYou).length;
  const counts: Record<InboxFilter, number> = { all: activity.length, unread: unreadCount, mentions: mentionCount };

  const shown = activity.filter((item) =>
    filter === "unread" ? item.unread : filter === "mentions" ? item.mentionsYou : true,
  );
  const rooms = groupByRoom(shown);
  const nothingAtAll = activity.length === 0 && invites.length === 0 && directChats.length === 0;
  const chats = directChats.filter(chat => filter === "all" || (filter === "unread" && chat.unread > 0));
  if (peer) return <DirectChatView key={peer.did} person={peer} onBack={() => { setPeer(null); onRefresh(); }} onChanged={onRefresh} />;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="organization-inbox">
      <header className="mx-auto flex w-full max-w-3xl shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-5 pb-3 pt-5">
        <div className="min-w-0">
          <h2 className="text-lg font-semibold leading-tight">Inbox</h2>
          <p className="text-xs text-muted-foreground">
            {unreadCount === 0 && invites.length === 0
              ? "You are caught up."
              : [
                  unreadCount > 0 ? `${unreadCount} unread` : null,
                  mentionCount > 0 ? `${mentionCount} ${mentionCount === 1 ? "mention" : "mentions"}` : null,
                  invites.length > 0 ? `${invites.length} ${invites.length === 1 ? "invitation" : "invitations"}` : null,
                ].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {onMarkRead && unreadCount > 0 ? (
            <button
              type="button"
              onClick={() => void onMarkRead()}
              className="flex h-8 items-center gap-1.5 rounded-full border border-border/60 px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
            >
              <CheckCheck className="size-3.5" />
              Mark all read
            </button>
          ) : null}
          <button type="button" aria-label="New DM" title="New direct message" onClick={() => setPicking(true)}
            className="flex h-8 items-center gap-1.5 rounded-full border border-border/60 px-3 text-xs font-medium hover:bg-muted">
            <MailPlus className="size-3.5" /> DM
          </button>
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh inbox"
            title="Refresh"
            className="flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {loading ? <BreadboardLoader className="size-3.5" /> : <RefreshCw className="size-3.5" />}
          </button>
        </div>
      </header>

      {picking && <DmPicker onClose={() => setPicking(false)} onPick={person => { setPicking(false); setPeer(person); }} />}
      {dmError && <p role="alert" className="mx-auto w-full max-w-3xl px-5 py-2 text-sm">Private chats: {dmError} <button className="underline" onClick={onRefresh}>Retry</button></p>}

      {nothingAtAll ? (
        loading ? null : (
          <EmptyState
            icon={Inbox}
            title="Nothing waiting"
            body="Messages from other people and their agents land here, along with any invitation to join an organization."
          />
        )
      ) : (
        <div className="buzz-content-scrollbar min-h-0 flex-1 overflow-y-auto px-5 pb-6">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
            {invites.length > 0 ? (
              <section aria-label="Invitations" className="flex flex-col gap-2">
                <SectionLabel>Invitations</SectionLabel>
                {invites.map((invite) => (
                  <InviteRow
                    key={invite.crumbsOrgId ?? invite.id}
                    invite={invite}
                    onRespond={onRespondToInvite}
                  />
                ))}
              </section>
            ) : null}

            {activity.length > 0 || directChats.length > 0 ? (
              <div role="tablist" aria-label="Show" className="flex items-center gap-1 pt-1">
                {INBOX_FILTERS.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    role="tab"
                    aria-selected={filter === option.id}
                    onClick={() => setFilter(option.id)}
                    className={cn(
                      "flex h-7 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors",
                      filter === option.id
                        ? "bg-foreground text-background"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    {option.label}
                    {option.id !== "all" && counts[option.id] > 0 ? (
                      <span className="tabular-nums opacity-70">{counts[option.id]}</span>
                    ) : null}
                  </button>
                ))}
              </div>
            ) : null}

            {chats.length > 0 && <section aria-label="Direct messages" className="flex flex-col gap-1">
              <SectionLabel>Direct messages</SectionLabel>
              {chats.map(chat => <button key={chat.peer.did} onClick={() => setPeer(chat.peer)} className="flex items-center gap-3 rounded-xl border border-border/60 p-3 text-left hover:bg-muted">
                <UserAvatar displayName={dmName(chat.peer)} avatarUrl={chat.peer.avatar} size="sm" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{dmName(chat.peer)}</span>
                {chat.unread > 0 && <span className="text-xs">{chat.unread} unread</span>}
                <time dateTime={chat.latest} className="text-xs text-muted-foreground">{inboxTime(chat.latest)}</time>
              </button>)}
            </section>}
            {rooms.map((room) => (
              <RoomCard key={room.key} room={room} onOpen={onOpen} onMarkRead={onMarkRead} />
            ))}

            {(activity.length > 0 || directChats.length > 0) && rooms.length === 0 && chats.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-border/60 px-4 py-8 text-center text-xs text-muted-foreground">
                {filter === "mentions" ? "Nobody has mentioned you lately." : "Nothing unread. You are caught up."}
              </p>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="px-1 text-2xs font-semibold uppercase tracking-wide text-muted-foreground">
      {children}
    </p>
  );
}

/** One room's recent lines: where they were said, what was said, and how much of it is new. */
function RoomCard({
  room,
  onOpen,
  onMarkRead,
}: {
  room: InboxRoom;
  onOpen: (hit: BuzzMessageHit) => void;
  onMarkRead?: (roomPublicId?: string) => void | Promise<void>;
}) {
  const { newest } = room;
  const crumbs = newest.roomSlug === "crumbs";
  const Icon = crumbs ? CrumbsIcon : newest.roomKind === "dm" ? MessagesSquare : Hash;
  // The newest few, read top to bottom in the order they were said.
  const lines = room.items.slice(0, LINES_PER_ROOM).reverse();
  const earlier = room.items.length - lines.length;

  return (
    <section
      className={cn(
        "overflow-hidden rounded-2xl border bg-buzz-background transition-colors",
        room.unread > 0 ? "border-primary/35" : "border-border/50",
      )}
      data-testid="inbox-room"
    >
      <div className="flex items-center gap-2 border-b border-border/40 px-3 py-2">
        <button
          type="button"
          onClick={() => onOpen(newest.message.parentId === null ? newest : { ...newest, message: { ...newest.message, parentId: null } })}
          className="flex min-w-0 items-center gap-1.5 rounded-lg px-1 py-0.5 text-left transition-colors hover:bg-muted"
          title={`Open ${newest.roomName}`}
        >
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-sm font-semibold">{newest.roomName}</span>
          <span className="truncate text-xs text-muted-foreground">{newest.organizationName}</span>
        </button>
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {room.mentions > 0 ? (
            <span className="flex h-5 items-center gap-0.5 rounded-full bg-primary px-2 text-2xs font-semibold text-primary-foreground">
              <AtSign className="size-3" />
              {room.mentions}
            </span>
          ) : null}
          {room.unread > 0 ? (
            <span className="flex h-5 items-center rounded-full bg-primary/15 px-2 text-2xs font-semibold tabular-nums text-foreground">
              {room.unread} new
            </span>
          ) : null}
          {onMarkRead && room.unread > 0 ? (
            <button
              type="button"
              onClick={() => void onMarkRead(room.key)}
              aria-label={`Mark ${newest.roomName} read`}
              title="Mark read"
              className="flex size-6 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <Check className="size-3.5" />
            </button>
          ) : null}
        </span>
      </div>

      <ul className="flex flex-col py-1">
        {lines.map((item) => (
          <li key={item.message.id}>
            <button
              type="button"
              onClick={() => onOpen(item)}
              className="flex w-full items-start gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-muted/60"
            >
              <UserAvatar avatarUrl={item.avatarUrl ?? null} displayName={item.message.authorName} size="sm" className="mt-0.5 shrink-0" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex items-baseline gap-1.5">
                  <span className={cn("truncate text-xs", item.unread ? "font-semibold text-foreground" : "font-medium text-muted-foreground")}>
                    {item.message.authorName}
                  </span>
                  {item.message.parentId !== null ? (
                    <span className="flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground">
                      <MessageSquareText className="size-3" />
                      in a thread
                    </span>
                  ) : null}
                  {item.mentionsYou ? (
                    <span className="shrink-0 rounded-full bg-primary/15 px-1.5 text-2xs font-medium text-foreground">mentions you</span>
                  ) : null}
                  <span className="ml-auto shrink-0 text-2xs tabular-nums text-muted-foreground">{inboxTime(item.message.createdAt)}</span>
                </span>
                <span className={cn("line-clamp-2 text-xs leading-relaxed", item.unread ? "text-foreground" : "text-muted-foreground")}>
                  {previewText(item)}
                </span>
              </span>
              <span
                aria-hidden={!item.unread}
                aria-label={item.unread ? "Unread" : undefined}
                className={cn("mt-1.5 size-2 shrink-0 rounded-full", item.unread ? "bg-primary" : "bg-transparent")}
              />
            </button>
          </li>
        ))}
      </ul>

      {earlier > 0 ? (
        <button
          type="button"
          onClick={() => onOpen({ ...newest, message: { ...newest.message, parentId: null } })}
          className="flex w-full items-center gap-1 border-t border-border/40 px-3 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
        >
          {earlier} earlier {earlier === 1 ? "message" : "messages"} in {newest.roomName}
          <ArrowRight className="size-3" />
        </button>
      ) : null}
    </section>
  );
}

/**
 * One organization asking the reader to join it.
 *
 * Both answers are spelled out rather than hidden behind a menu, and neither
 * is the card's default click target: accepting puts an account into shared
 * state other people can see, so it should take a deliberate press on a button
 * that says what it does.
 */
function InviteRow({
  invite,
  onRespond,
}: {
  invite: BuzzInvite;
  onRespond: (invite: BuzzInvite, accept: boolean) => void | Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const respond = async (accept: boolean) => {
    setBusy(true); setError(null);
    try {
      await onRespond(invite, accept);
    } catch (error) { setError(error instanceof Error ? error.message : "The invitation could not be updated."); } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex w-full flex-wrap items-center gap-3 rounded-2xl border border-primary/35 bg-primary/5 px-3 py-3" data-testid="inbox-invite">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
        <MailPlus className="size-4" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold">{invite.organizationName}</span>
          <span className="shrink-0 text-2xs text-muted-foreground">{inboxTime(invite.createdAt)}</span>
        </span>
        <span className="text-xs leading-relaxed text-muted-foreground">
          {invite.invitedBy
            ? `${invite.invitedBy} invited you to join this organization`
            : "You have been invited to join this organization"}
          {invite.role === "admin" ? " as an admin" : ""}. Its rooms open once
          you accept.
        </span>
        {error ? <span role="alert" className="text-xs text-destructive">{error}</span> : null}
      </span>
      <span className="flex shrink-0 gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void respond(false)}
          className="h-8 rounded-full border border-border/60 px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          Decline
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void respond(true)}
          className="h-8 rounded-full bg-primary px-3.5 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          Accept
        </button>
      </span>
    </div>
  );
}
