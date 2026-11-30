"use client";

// One row in the transcript, built on Buzz's own row anatomy.
//
// The shape is upstream's `MessageRow`: an `article` that is a flex row of an
// avatar gutter and a column holding `MessageHeaderRow` above the body, padded
// by the conversation-row variable so the whole transcript retunes with the
// type scale. A continuation row swaps the avatar for a clock that only appears
// on hover — which is what makes consecutive messages from one member read as
// one block rather than as repeated records.

import { memo, useState } from "react";
import { MessageSquareText, Pencil, RotateCcw, SmilePlus, Square, Trash2 } from "lucide-react";
import { modelVerification } from "@/lib/hermes/evidence";
import AssistantMessageActions from "@/app/components/assistant-message-actions";
import { useLoadingTextReveal } from "@/app/components/loading-text-reveal";

import { cn } from "@/app/buzz/lib/cn";
import BreadboardLoader from "@/app/components/breadboard-loader";
import {
  MessageAuthorText,
  MessageHeaderRow,
  MessageMetaSeparator,
} from "@/app/buzz/ui/MessageHeader";
import { UserAvatar } from "@/app/buzz/ui/UserAvatar";
import BotAvatar from "@/app/components/bots/bot-avatar";
import { EmojiPicker } from "./emoji-picker";
import { MessageMarkdown } from "./message-markdown";
import ChatMessageAttachments from "@/app/components/chat-message-attachments";
import type { ChatMessageAttachment } from "@/lib/chat-attachments";

/**
 * Files on a message. A file another member shared shows by name at once and
 * becomes openable when its bytes have arrived; one that could not be fetched
 * says why beneath.
 */
function messageFiles(metadata: BuzzMessage["metadata"]) {
  const list = Array.isArray(metadata?.attachments) ? metadata.attachments as Array<Record<string, unknown>> : [];
  const files = list.flatMap((item): Array<ChatMessageAttachment & { unavailable?: string }> => item && item.type === "file" && typeof item.name === "string"
    ? [{ type: "file", name: item.name, ...(typeof item.sizeBytes === "number" ? { sizeBytes: item.sizeBytes } : {}),
        ...(typeof item.blobId === "string" ? { blobId: item.blobId } : {}), ...(typeof item.format === "string" ? { format: item.format as never } : {}),
        ...(typeof item.unavailable === "string" ? { unavailable: item.unavailable } : {}) }]
    : []);
  return { files, unavailable: files.filter(file => file.unavailable) };
}
import type { BuzzMember, BuzzMessage } from "../types.ts";
import { BREAD_AVATAR, isBreadSlug } from "@/lib/buzz/bread";

/**
 * The picture beside a message. Bread is drawn as Bread whoever it belongs to:
 * a colleague's Bread answers from their machine and has no seat here, so it
 * must not borrow the reader's Bread's seat or fall back to the blank face.
 */
function messageAvatar(message: BuzzMessage, member: BuzzMember | undefined): string | null {
  if (isBreadSlug(message.personaSlug)) return BREAD_AVATAR;
  const relayed = (message.metadata?.crumbs as { avatar?: unknown } | undefined)?.avatar;
  return member?.avatarUrl ?? (typeof relayed === "string" ? relayed : null);
}

/** Offered without opening a picker, as upstream's action bar does. */
const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉"];

function clockTime(iso: string): string {
  const date = new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export interface MessageRowProps {
  message: BuzzMessage;
  member: BuzzMember | undefined;
  /** Everyone in the room, so `@handle` can be drawn as a chip. */
  roomMembers: BuzzMember[];
  /** True when the row above is the same member, close in time. */
  grouped: boolean;
  isSelf: boolean;
  onReact: (emoji: string) => void;
  onOpenThread: () => void;
  onDelete: () => void;
  onEdit: (body: string) => void | Promise<boolean>;
  onRetry?: () => void;
  onRegenerate?: () => void;
  onApprove?: () => void;
  onStop?: () => void;
  canDelete?: boolean;
  runHref?: string;
  /** Fetch a shared file whose bytes have not arrived, by its place on the message. */
  onFetchFile?: (position: number) => Promise<string | null>;
}

function MessageRowImpl({
  message,
  member,
  roomMembers,
  grouped,
  isSelf,
  onReact,
  onOpenThread,
  onDelete,
  onEdit,
  onRetry,
  onRegenerate,
  onApprove,
  onStop,
  canDelete = isSelf,
  runHref,
  onFetchFile,
}: MessageRowProps) {
  const [fetching, setFetching] = useState<string | null>(null);
  const [fetchNote, setFetchNote] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const { files, unavailable } = messageFiles(message.metadata);
  const [draft, setDraft] = useState(message.body);
  const [saving, setSaving] = useState(false);

  const live = message.status === "pending" || message.status === "streaming";
  const replyReveal = useLoadingTextReveal(live && !message.body);
  const failed = message.status === "failed" || message.status === "aborted";

  if (message.deletedAt) {
    return (
      <article className="group/message relative z-10 mx-1 flex rounded-2xl px-2 py-conversation-row">
        <p className="text-message italic text-muted-foreground/70">
          This message was deleted.
        </p>
      </article>
    );
  }

  return (
    <article
      className={cn(
        "group/message relative z-10 rounded-2xl transition-colors",
        "py-conversation-row",
        "mx-1 px-2 hover:bg-muted/50 focus-within:bg-muted/50",
        "flex",
      )}
      data-message-id={message.id}
      data-testid="message-row"
      /*
       * Every row has a 36px photo gutter: the author's face on the first row
       * of a block, nothing on its continuations. A continuation's exact
       * minute is one hover away, and the block it belongs to already prints
       * the time on its header row.
       */
      title={grouped ? clockTime(message.createdAt) : undefined}
    >
      {/* The photo gutter: a face on the first row of a block, blank on its continuations. */}
      <div className="mr-2.5 w-9 shrink-0 pt-0.5">
        {grouped ? null : member?.botAvatar ? (
          <span data-testid="message-avatar" className="flex h-9 w-9 items-center justify-center">
            <BotAvatar avatar={member.botAvatar} name={message.authorName} size={36} state={live ? "working" : "default"} paused={!live} />
          </span>
        ) : (
          <UserAvatar
            avatarUrl={messageAvatar(message, member)}
            displayName={message.authorName}
            testId="message-avatar"
          />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        {grouped ? null : (
          <MessageHeaderRow>
            <MessageAuthorText as="h3">{message.authorName}</MessageAuthorText>
            <span className="text-xs text-muted-foreground">
              {clockTime(message.createdAt)}
            </span>
            {message.editedAt ? (
              <>
                <MessageMetaSeparator />
                <span className="text-xs text-muted-foreground/70">(edited)</span>
              </>
            ) : null}
          </MessageHeaderRow>
        )}

        {message.metadata?.needsPermission && onApprove ? <button type="button" className="neu-button my-2 self-start rounded-xl px-3 py-2 text-xs" onClick={onApprove}>Allow for this response</button> : null}
        <div data-testid="message-body">
          {editing ? (
            <div data-enter-submit-scope className="mt-1">
              <textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                rows={Math.min(10, draft.split("\n").length + 1)}
                className="w-full resize-none rounded-lg border border-input/50 bg-buzz-background px-3 py-2 text-message outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
              />
              <div className="mt-1 flex gap-2 text-2xs">
                <button data-enter-submit
                  type="button"
                  className="rounded-md bg-primary px-2 py-1 font-medium text-primary-foreground"
                  disabled={saving || !draft.trim()}
                  onClick={async () => {
                    setSaving(true);
                    try { if (await onEdit(draft) !== false) setEditing(false); }
                    finally { setSaving(false); }
                  }}
                >
                  Save
                </button>
                <button
                  type="button"
                  className="rounded-md px-2 py-1 text-muted-foreground hover:text-foreground"
                  onClick={() => {
                    setDraft(message.body);
                    setEditing(false);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            // A message on its way is drawn hollow, and fills in once it has been sent.
            <div className={cn("text-message transition-opacity duration-300", failed && "text-destructive", message.delivery === "sending" && "opacity-45")}>
              {message.body ? (
                <div ref={replyReveal}><MessageMarkdown body={message.body} members={roomMembers} /></div>
              ) : failed ? <p ref={replyReveal}>{message.status === "aborted" ? "This response was stopped." : "This response could not be completed."}</p> : null}
              {live ? (
                <span className="inline-flex items-center gap-1.5 py-0.5 text-muted-foreground">
                  <BreadboardLoader className="size-3" />
                  <span className="text-2xs">{message.authorName} is {message.body ? "writing" : "thinking"}…</span>
                  {onStop ? (
                    <button type="button" aria-label="Stop response" title="Stop" onClick={onStop}
                      className="ml-0.5 flex size-5 items-center justify-center rounded-full text-muted-foreground transition hover:bg-muted hover:text-foreground">
                      <Square className="size-2.5 fill-current" aria-hidden />
                    </button>
                  ) : null}
                </span>
              ) : null}
            </div>
          )}
        </div>

        {files.length ? (
          <div className={cn("mt-1 flex flex-col gap-1 transition-opacity duration-300", message.delivery === "sending" && "opacity-45")}>
            <ChatMessageAttachments
              attachments={files}
              align="start"
              onRequestFile={onFetchFile && !fetching ? (name) => {
                const position = files.findIndex(file => file.name === name && !("blobId" in file && file.blobId));
                if (position < 0) return;
                setFetching(name); setFetchNote(null);
                void onFetchFile(position).then(problem => setFetchNote(problem)).finally(() => setFetching(null));
              } : undefined}
            />
            {fetching ? <p role="status" className="text-2xs text-muted-foreground">Fetching {fetching}…</p> : null}
            {!fetching && fetchNote ? <p role="alert" className="text-2xs text-muted-foreground">{fetchNote}</p> : null}
            {!fetching && !fetchNote && unavailable.length ? <p className="text-2xs text-muted-foreground">{unavailable.map(file => `${file.name}: ${file.unavailable}`).join(" · ")} Press the file to try again.</p> : null}
          </div>
        ) : null}

        {message.delivery === "sending" ? <span role="status" className="sr-only">Sending</span> : null}
        {message.delivery === "failed" ? (
          <div role="status" className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            <span>{message.deliveryError ?? "Not sent"}</span>
            {message.delivery === "failed" && onRetry ? <button type="button" onClick={onRetry} aria-label="Retry sending message" className="neu-button-icon flex size-7 items-center justify-center rounded-full"><RotateCcw className="size-3.5" /></button> : null}
          </div>
        ) : null}
        {message.authorKind === "agent" && !live ? (
          <AssistantMessageActions content={message.body} onRetry={onRegenerate}
            verification={modelVerification(
              typeof message.metadata?.answerModel === "string" ? message.metadata.answerModel : message.status === "failed" ? null : undefined,
              message.metadata?.usedFallback === true,
            )} />
        ) : null}

        {message.reactions && message.reactions.length > 0 ? (
          <div className="mt-1 flex flex-wrap gap-1">
            {message.reactions.map((reaction) => (
              <button
                key={reaction.emoji}
                type="button"
                onClick={() => onReact(reaction.emoji)}
                className={cn(
                  "flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-2xs transition-colors",
                  reaction.mine
                    ? "border-primary/60 bg-primary/15 text-foreground"
                    : "border-border/60 bg-muted/50 text-muted-foreground hover:bg-muted",
                )}
              >
                <span>{reaction.emoji}</span>
                <span className="tabular-nums">{reaction.count}</span>
              </button>
            ))}
            <EmojiPicker onPick={onReact} side="top" align="start">
              <button
                type="button"
                className="flex items-center rounded-full border border-border/60 px-1.5 py-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-muted group-hover/message:opacity-100 data-[state=open]:opacity-100"
                aria-label="Add reaction"
              >
                <SmilePlus className="size-3" />
              </button>
            </EmojiPicker>
          </div>
        ) : null}

        {runHref ? <a href={runHref} target="_blank" rel="noopener noreferrer" className="mt-2 w-fit text-xs text-primary hover:underline">Open run and files</a> : null}
        {message.replyCount && message.replyCount > 0 ? (
          <button
            type="button"
            onClick={onOpenThread}
            className="mt-1 flex w-fit items-center gap-1.5 rounded-md py-0.5 text-2xs font-medium text-primary hover:underline"
          >
            <MessageSquareText className="size-3.5" />
            {message.replyCount} {message.replyCount === 1 ? "reply" : "replies"}
          </button>
        ) : null}
      </div>

      {/* Upstream's action bar: floated at the row's top-right, revealed on
          hover. `.buzz-root` carries its own `hover:` variant, so it stays
          hidden until a real pointer is over the row. */}
      {!message.delivery ? <div className="absolute -top-3 right-4 z-20 flex items-center gap-0.5 rounded-lg border border-border/60 bg-popover p-0.5 opacity-0 shadow-xs transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100">
        {QUICK_REACTIONS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            onClick={() => onReact(emoji)}
            className="flex size-6 items-center justify-center rounded-md text-xs hover:bg-muted"
            aria-label={`React ${emoji}`}
          >
            {emoji}
          </button>
        ))}
        <EmojiPicker onPick={onReact} side="top" align="end">
          <button
            type="button"
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="React with any emoji"
            title="React"
          >
            <SmilePlus className="size-3.5" />
          </button>
        </EmojiPicker>
        <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />
        <button
          type="button"
          onClick={onOpenThread}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          aria-label="Reply in thread"
          title="Reply in thread"
        >
          <MessageSquareText className="size-3.5" />
        </button>
        {isSelf ? (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="Edit message"
            >
              <Pencil className="size-3.5" />
            </button>
        ) : null}
        {canDelete ? (
            <button
              type="button"
              onClick={onDelete}
              className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-destructive"
              aria-label="Delete message"
            >
              <Trash2 className="size-3.5" />
            </button>
        ) : null}
      </div> : null}
    </article>
  );
}

// The transcript re-renders on every poll. Without this, every row in a long
// room re-renders each time an agent adds a word to one of them.
export const MessageRow = memo(MessageRowImpl);
