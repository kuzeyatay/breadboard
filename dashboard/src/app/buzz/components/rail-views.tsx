"use client";

// The two rail entries that read across rooms instead of inside one.
//
// Inbox and Agents replace the transcript rather than opening beside it: both
// answer a question about every room at once ("what is waiting", "who is
// seated where"), and a column of cross-room rows next to one room's spine
// reads as a second, competing transcript.

import { useCallback, useEffect, useState } from "react";
import { ArrowRight, AtSign, Bot, Check, CheckCheck, Hash, Inbox, MailPlus, MessageSquareText, MessagesSquare, RefreshCw } from "lucide-react";

import { requestJson } from "../lib/message-state";
import { cn } from "@/app/buzz/lib/cn";
import BreadboardLoader from "@/app/components/breadboard-loader";
import CrumbsIcon from "@/app/components/crumbs-icon";
import { UserAvatar } from "@/app/buzz/ui/UserAvatar";
import type {
  BuzzAgentSeat,
  BuzzInboxItem,
  BuzzInvite,
  BuzzMessageHit,
  BuzzRespondTo,
} from "../types.ts";

const RESPOND_LABELS: Record<BuzzRespondTo, string> = {
  always: "Always",
  mention: "Mentions",
  never: "Off",
};

const RESPOND_TITLES: Record<BuzzRespondTo, string> = {
  always: "Answers every message in this room",
  mention: "Answers when someone names it by handle",
  never: "Does not respond, including to mentions",
};

export interface RailViewData {
  /** Other people's messages across every room, newest first, read and unread. */
  activity: BuzzInboxItem[];
  unread: BuzzMessageHit[];
  agents: BuzzAgentSeat[];
  invites: BuzzInvite[];
}

/**
 * One read for both views, refreshed often while either is open and now and
 * then while neither is: an invitation has to reach the Inbox badge without
 * the reader opening the inbox to look for it.
 *
 * They share a request because they share an endpoint: reading them apart lets
 * the two disagree about a room that changed between the calls.
 */
export function useRailViews(active: boolean) {
  const [data, setData] = useState<RailViewData>({
    activity: [],
    unread: [],
    agents: [],
    invites: [],
  });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await requestJson<Partial<RailViewData>>("/api/buzz/inbox");
      setData({ activity: next.activity ?? [], unread: next.unread ?? [], agents: next.agents ?? [], invites: next.invites ?? [] });
      setError(null);
    } catch (error) { setError(error instanceof Error ? error.message : "Inbox could not be refreshed."); } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, active ? 12000 : 45000);
    return () => clearInterval(timer);
  }, [active, load]);

  return { ...data, loading, error, refresh: load };
}

function ViewHeader({
  title,
  count,
  loading,
  onRefresh,
}: {
  title: string;
  count: number;
  loading: boolean;
  onRefresh: () => void;
}) {
  return (
    <header className="mx-auto flex h-14 w-full max-w-3xl shrink-0 items-center gap-2 px-2">
      <h2 className="text-[15px] font-semibold leading-tight">{title}</h2>
      <span className="text-2xs tabular-nums text-muted-foreground">{count}</span>
      <button
        type="button"
        onClick={onRefresh}
        aria-label={`Refresh ${title.toLowerCase()}`}
        className="ml-auto flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        {loading ? <BreadboardLoader className="size-3.5" /> : <RefreshCw className="size-3.5" />}
      </button>
    </header>
  );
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
  activity,
  invites,
  loading,
  onRefresh,
  onOpen,
  onRespondToInvite,
  onMarkRead,
}: {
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
  const unreadCount = activity.filter((item) => item.unread).length;
  const mentionCount = activity.filter((item) => item.unread && item.mentionsYou).length;
  const counts: Record<InboxFilter, number> = { all: activity.length, unread: unreadCount, mentions: mentionCount };

  const shown = activity.filter((item) =>
    filter === "unread" ? item.unread : filter === "mentions" ? item.mentionsYou : true,
  );
  const rooms = groupByRoom(shown);
  const nothingAtAll = activity.length === 0 && invites.length === 0;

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

            {activity.length > 0 ? (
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

            {rooms.map((room) => (
              <RoomCard key={room.key} room={room} onOpen={onOpen} onMarkRead={onMarkRead} />
            ))}

            {activity.length > 0 && rooms.length === 0 ? (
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

export function AgentsView({
  agents,
  loading,
  onRefresh,
  onOpenRoom,
  onRespondToChange,
}: {
  agents: BuzzAgentSeat[];
  loading: boolean;
  onRefresh: () => void;
  onOpenRoom: (publicId: string, organizationId: number) => void;
  onRespondToChange: (
    seat: BuzzAgentSeat,
    respondTo: BuzzRespondTo,
  ) => void | Promise<void>;
}) {
  // Grouped by agent rather than by room: the question this view answers is
  // "where does this specialist speak, and how loudly", and one persona seated
  // in five rooms is one line of thinking, not five.
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const byHandle = new Map<string, BuzzAgentSeat[]>();
  for (const seat of agents) {
    const list = byHandle.get(seat.member.handle) ?? [];
    list.push(seat);
    byHandle.set(seat.member.handle, list);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ViewHeader
        title="Agents"
        count={byHandle.size}
        loading={loading}
        onRefresh={onRefresh}
      />
      {error ? <p role="alert" className="px-4 py-2 text-xs text-destructive">{error}</p> : null}
      {agents.length === 0 ? (
        <EmptyState
          icon={Bot}
          title="No agents seated yet"
          body="Open a room, add a specialist from the members panel, and it will appear here with every room it sits in."
        />
      ) : (
        <div className="buzz-content-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-1">
          <div className="mx-auto w-full max-w-3xl">
          {[...byHandle.entries()].map(([handle, seats]) => (
            <div key={handle} className="mb-2 rounded-xl px-2 py-2 hover:bg-muted/40">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-semibold">
                    {seats[0].member.displayName}
                  </span>
                  <span className="block truncate text-3xs text-muted-foreground">
                    @{handle}, {seats.length}{" "}
                    {seats.length === 1 ? "room" : "rooms"}
                  </span>
                </span>
              </div>

              <div className="mt-1.5 flex flex-col gap-1 pl-9">
                {seats.map((seat) => (
                  <div
                    key={`${seat.roomPublicId}-${seat.member.id}`}
                    className="flex flex-wrap items-center gap-1.5"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        onOpenRoom(seat.roomPublicId, seat.organizationId)
                      }
                      className="flex items-center gap-1 rounded-md px-1 py-0.5 text-2xs font-medium text-primary transition-colors hover:bg-primary/10"
                    >
                      <Hash className="size-3" />
                      {seat.roomSlug}
                    </button>
                    <span className="flex flex-wrap gap-1">
                      {(Object.keys(RESPOND_LABELS) as BuzzRespondTo[]).map(
                        (option) => (
                          <button
                            key={option}
                            type="button"
                            disabled={busy || !seat.canManage}
                            aria-pressed={seat.member.respondTo === option}
                            onClick={async () => { setBusy(true); setError(null); try { await onRespondToChange(seat, option); } catch (error) { setError(error instanceof Error ? error.message : "The response setting could not be saved."); } finally { setBusy(false); } }}
                            title={RESPOND_TITLES[option]}
                            className={cn(
                              "rounded-full border px-1.5 py-0.5 text-xs transition-colors",
                              seat.member.respondTo === option
                                ? "border-primary/60 bg-primary/15 text-foreground"
                                : "border-border/50 text-muted-foreground hover:bg-muted",
                            )}
                          >
                            {RESPOND_LABELS[option]}
                          </button>
                        ),
                      )}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
          </div>
        </div>
      )}
    </div>
  );
}
