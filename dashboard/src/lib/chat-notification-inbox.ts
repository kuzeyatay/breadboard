import {
  isNotificationPageActive,
  readNotificationViews,
  readNotificationViewTargets,
  setNotificationViewTargets,
} from './notification-view-presence.ts';
import { sendDesktopTabsCommand } from './desktop-browser-tabs.ts';

/**
 * `garden_learn` is the Learn pipeline of one Garden: its notices open the
 * Garden with the Learn panel showing, and `chatId` carries the learn job id
 * rather than a chat id.
 */
export type ChatNotificationSurface =
  | "dashboard_terminal"
  | "garden_chat"
  | "garden_learn"
  /** A room on the Organization page; `chatId` is the room's public id. */
  | "organization_room"
  /** An organization's crumbs, read on the Crumbs page; `chatId` is its crumbs room's public id. */
  | "organization_crumbs"
  /** The Organization inbox, where invitations are answered; `chatId` is "inbox". */
  | "organization_inbox";

const ORGANIZATION_SURFACES: readonly ChatNotificationSurface[] = ["organization_room", "organization_crumbs", "organization_inbox"];

/** A notice about the Organization page rather than about a chat with the assistant. */
export function isOrganizationNotificationSurface(surface: unknown): boolean {
  return ORGANIZATION_SURFACES.includes(surface as ChatNotificationSurface);
}

export interface ChatNotificationTarget {
  surface: ChatNotificationSurface;
  /** The id understood by the destination UI (canonical for Terminal, legacy for Garden, job id for Learn). */
  chatId: string;
  gardenSlug?: string;
  /** Canonical identity when a Garden conversation is also open in the hub. */
  conversationId?: string;
  /** Local presence only. Selected chats must prove which messages are on screen. */
  observeMessages?: boolean;
  visibleMessageKeys?: string[];
}

export const CHAT_RESPONSE_NOTIFICATION_TITLES = [
  "Response ready",
  "Follow-up ready",
  "Response failed",
  "Answer needed",
  "Approval needed",
] as const;

export const ORGANIZATION_NOTIFICATION_TITLES = [
  "New message",
  "Mentioned you",
  "New crumb",
  "Organization invitation",
] as const;

export const LEARN_NOTIFICATION_TITLES = [
  "Learn in progress",
  "Learn paused",
  "Learn awaiting review",
  "Learn complete",
  "Learn failed",
  "Learn cancelled",
] as const;

export type ChatNotificationTitle =
  | (typeof CHAT_RESPONSE_NOTIFICATION_TITLES)[number]
  | (typeof LEARN_NOTIFICATION_TITLES)[number]
  | (typeof ORGANIZATION_NOTIFICATION_TITLES)[number];

export type ChatNotificationKind = "chat_response" | "chat_question" | "chat_approval" | "learn" | "organization";

/** A runtime approval card, answerable from the notification without opening the chat. */
export interface NotificationApproval {
  sessionId: number;
  requestId: string;
  /** What Bread wants to do, as the card states it. */
  description: string;
  /** Exact command, when the card is a terminal command. */
  command?: string;
  /** Whether "Allow for this chat" is offered (never for overwrite/delete/sensitive). */
  allowSession: boolean;
}

export function isNotificationApproval(value: unknown): value is NotificationApproval {
  if (!value || typeof value !== "object") return false;
  const approval = value as NotificationApproval;
  return Number.isSafeInteger(approval.sessionId) && approval.sessionId > 0 &&
    typeof approval.requestId === "string" && Boolean(approval.requestId.trim()) &&
    typeof approval.description === "string" && Boolean(approval.description.trim()) &&
    (approval.command === undefined || typeof approval.command === "string") &&
    typeof approval.allowSession === "boolean";
}

export interface NotificationClarification {
  sessionId: number;
  requestId: string;
  question: string;
  choices: string[];
}

export function isNotificationClarification(value: unknown): value is NotificationClarification {
  if (!value || typeof value !== "object") return false;
  const question = value as NotificationClarification;
  return Number.isSafeInteger(question.sessionId) && question.sessionId > 0 &&
    typeof question.requestId === "string" && Boolean(question.requestId.trim()) &&
    typeof question.question === "string" && Boolean(question.question.trim()) &&
    Array.isArray(question.choices) && question.choices.every(choice => typeof choice === "string");
}

export interface ChatNotificationRecord {
  id: string;
  messageKeys?: string[];
  /** Stable highlight identity across inline answer retries and migrated rows. */
  inlineSelectionId?: string;
  title: ChatNotificationTitle;
  type: "success" | "error";
  /**
   * The assistant's answer for a chat notice. Empty for a Learn notice, which
   * carries its detail in `message` instead and offers no reply box.
   */
  response: string;
  /** The chat's title, or the Garden's name for a Learn notice. */
  chatTitle: string;
  sourceChatTitle?: string;
  taskPrompt?: string;
  target: ChatNotificationTarget;
  updatedAt: string;
  /** Defaults to `chat_response` when absent so older payloads keep working. */
  kind?: ChatNotificationKind;
  /** Exact runtime question to answer without starting another conversation turn. */
  clarification?: NotificationClarification;
  /** Exact runtime approval card to answer without opening the chat. */
  approval?: NotificationApproval;
  /** One line of status detail for a Learn notice (stage, section, page). */
  message?: string;
  /** 0-100 while a Learn run is in progress; drives the status bar on the card. */
  progressPercent?: number;
}

/** A surface began showing a chat: every notice for that chat is now read. */
export const CHAT_NOTIFICATION_OPENED_EVENT =
  "breadboard:chat-notification-opened";

/** A notice asks the page to show a chat without leaving the page. */
export const CHAT_NOTIFICATION_OPEN_REQUEST_EVENT =
  "breadboard:chat-notification-open-request";

const PENDING_REPLY_KEY = "breadboard:chat-notification-pending-reply:v1";
let activelyViewedTarget: ChatNotificationTarget | null = null;
const embeddedChatTargets = new Map<symbol, ChatNotificationTarget>();
let activelyViewedLearnGarden: string | null = null;

/** The Learn pipeline of every job in one Garden: used as a `seen` target. */
export const LEARN_NOTIFICATION_ANY_JOB = "*";

export function isChatNotificationTarget(
  value: unknown,
): value is ChatNotificationTarget {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.surface !== "dashboard_terminal" &&
    candidate.surface !== "garden_chat" &&
    candidate.surface !== "garden_learn" &&
    !isOrganizationNotificationSurface(candidate.surface)
  ) {
    return false;
  }
  if (typeof candidate.chatId !== "string" || !candidate.chatId.trim()) {
    return false;
  }
  if (candidate.conversationId !== undefined &&
      (typeof candidate.conversationId !== "string" || !candidate.conversationId.trim())) return false;
  return candidate.surface === "dashboard_terminal" || isOrganizationNotificationSurface(candidate.surface) ||
    (typeof candidate.gardenSlug === "string" && Boolean(candidate.gardenSlug.trim()));
}

export function isChatNotificationRecord(
  value: unknown,
): value is ChatNotificationRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const knownTitle = (
    CHAT_RESPONSE_NOTIFICATION_TITLES as readonly string[]
  ).includes(candidate.title as string) ||
    (LEARN_NOTIFICATION_TITLES as readonly string[]).includes(candidate.title as string) ||
    (ORGANIZATION_NOTIFICATION_TITLES as readonly string[]).includes(candidate.title as string);
  return (
    typeof candidate.id === "string" &&
    (candidate.inlineSelectionId === undefined ||
      (typeof candidate.inlineSelectionId === "string" && Boolean(candidate.inlineSelectionId.trim()))) &&
    knownTitle &&
    (candidate.type === "success" || candidate.type === "error") &&
    typeof candidate.response === "string" &&
    typeof candidate.chatTitle === "string" &&
    typeof candidate.updatedAt === "string" &&
    (candidate.clarification === undefined || isNotificationClarification(candidate.clarification)) &&
    (candidate.approval === undefined || isNotificationApproval(candidate.approval)) &&
    (candidate.kind === undefined ||
      candidate.kind === "chat_response" ||
      candidate.kind === "chat_question" ||
      candidate.kind === "chat_approval" ||
      candidate.kind === "organization" ||
      candidate.kind === "learn") &&
    (candidate.message === undefined || typeof candidate.message === "string") &&
    (candidate.progressPercent === undefined ||
      (typeof candidate.progressPercent === "number" &&
        Number.isFinite(candidate.progressPercent))) &&
    isChatNotificationTarget(candidate.target)
  );
}

export function chatNotificationKind(
  record: Pick<ChatNotificationRecord, "kind">,
): ChatNotificationKind {
  return record.kind ?? "chat_response";
}

export function chatNotificationTargetKey(
  target: ChatNotificationTarget,
): string {
  if (target.surface === "garden_learn") {
    return `garden_learn:${target.gardenSlug}:${target.chatId}`;
  }
  if (isOrganizationNotificationSurface(target.surface)) return `${target.surface}:${target.chatId}`;
  return target.surface === "garden_chat"
    ? `garden_chat:${target.gardenSlug}:${target.chatId}`
    : `dashboard_terminal:${target.chatId}`;
}

export function sameChatNotificationTarget(
  left: ChatNotificationTarget,
  right: ChatNotificationTarget,
): boolean {
  const canonicalId = (target: ChatNotificationTarget) =>
    target.surface === 'garden_learn' || isOrganizationNotificationSurface(target.surface) ? undefined :
      target.surface === 'dashboard_terminal' ? target.chatId : target.conversationId;
  const leftId = canonicalId(left);
  const rightId = canonicalId(right);
  if (leftId && rightId) return leftId === rightId;
  return chatNotificationTargetKey(left) === chatNotificationTargetKey(right);
}

export function isChatNotificationTargetViewed(target: ChatNotificationTarget): boolean {
  return readNotificationViewTargets().filter(isChatNotificationTarget).some(viewed =>
    viewed.surface === 'garden_learn'
      ? target.surface === 'garden_learn' && viewed.gardenSlug === target.gardenSlug &&
        (viewed.chatId === LEARN_NOTIFICATION_ANY_JOB || viewed.chatId === target.chatId)
      : !viewed.observeMessages && sameChatNotificationTarget(viewed, target));
}

type ViewableRecord = Pick<ChatNotificationRecord, 'id' | 'target' | 'messageKeys' | 'inlineSelectionId' | 'clarification' | 'approval'>;

/** Create a fresh predicate for each synchronous list operation. Empty lists
 * and records already hidden by the caller don't need a storage scan. */
export function createChatNotificationViewCheck(): (record: ViewableRecord) => boolean {
  let views: ReturnType<typeof readNotificationViews> | undefined;
  let targets: ChatNotificationTarget[] | undefined;
  return record => {
    views ??= readNotificationViews();
    targets ??= views.targets.filter(isChatNotificationTarget);
    return matchesViewedRecord(record, targets) ||
      Boolean(record.inlineSelectionId && views.includesSelection(record.inlineSelectionId));
  };
}

export function isChatNotificationRecordViewed(record: ViewableRecord): boolean {
  return createChatNotificationViewCheck()(record);
}

function matchesViewedRecord(record: ViewableRecord, targets: ChatNotificationTarget[]): boolean {
  const keys = record.messageKeys ?? (record.clarification
    ? [`question:${record.clarification.requestId}`]
    : record.approval ? [`approval:${record.approval.requestId}`]
    : [`message:${record.id.replace(/^msg_/, '')}`]);
  return targets.some(viewed =>
    viewed.surface === 'garden_learn'
      ? record.target.surface === 'garden_learn' && viewed.gardenSlug === record.target.gardenSlug &&
        (viewed.chatId === LEARN_NOTIFICATION_ANY_JOB || viewed.chatId === record.target.chatId)
      : sameChatNotificationTarget(viewed, record.target) &&
        (!viewed.observeMessages || (Array.isArray(viewed.visibleMessageKeys) &&
          viewed.visibleMessageKeys.some(key => keys.includes(key)))));
}

function publishNotificationViews(): void {
  const targets: ChatNotificationTarget[] = [
    ...(activelyViewedTarget ? [activelyViewedTarget] : []),
    ...embeddedChatTargets.values(),
    ...(activelyViewedLearnGarden ? [{
      surface: 'garden_learn' as const,
      gardenSlug: activelyViewedLearnGarden,
      chatId: LEARN_NOTIFICATION_ANY_JOB,
    }] : []),
  ];
  setNotificationViewTargets(targets);
  // Keep the shell informed even when this tab is in the background. The
  // selected conversation can change without changing the page's URL.
  if (typeof window !== 'undefined') {
    void sendDesktopTabsCommand({
      type: 'notification-targets',
      urls: targets.flatMap(chatNotificationUrls),
    });
  }
}

export function chatNotificationHref(target: ChatNotificationTarget): string {
  if (target.surface === "organization_room") return `/buzz?room=${encodeURIComponent(target.chatId)}`;
  if (target.surface === "organization_inbox") return "/buzz?view=inbox";
  if (target.surface === "organization_crumbs") {
    return `/crumbs?tab=organizations&org=${encodeURIComponent(`room:${target.chatId}`)}`;
  }
  if (target.surface === "garden_learn") {
    return `/gardens/${encodeURIComponent(target.gardenSlug ?? "")}?learn=1`;
  }
  if (target.surface === "garden_chat") {
    return `/gardens/${encodeURIComponent(target.gardenSlug ?? "")}?chat=${encodeURIComponent(target.chatId)}`;
  }
  return `/terminal?terminalChat=${encodeURIComponent(target.chatId)}`;
}

/** A Garden chat and its hub conversation are the same notification target. */
export function chatNotificationUrls(target: ChatNotificationTarget): string[] {
  if (typeof window === 'undefined') return [];
  const hrefs = [chatNotificationHref(target)];
  if (target.surface === 'garden_chat' && target.conversationId) {
    hrefs.push(chatNotificationHref({ surface: 'dashboard_terminal', chatId: target.conversationId }));
  }
  return hrefs.map(href => new URL(href, window.location.origin).toString());
}

/**
 * Send a follow-up from a notification without changing the page or selecting
 * the originating chat. The server resolves and authorizes the target, then
 * gives the turn to the same detached pump used by other background sends.
 */
export async function sendChatNotificationReply(
  target: ChatNotificationTarget,
  message: string,
): Promise<void> {
  const response = await fetch("/api/chat-notifications/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target, message }),
  });
  const body = (await response.json().catch(() => null)) as
    | { accepted?: boolean; error?: string }
    | null;
  if (!response.ok || body?.accepted !== true) {
    throw new Error(body?.error?.trim() || "The reply could not be sent.");
  }
}

export function activeChatNotificationTarget(): ChatNotificationTarget | null {
  return activeChatNotificationTargets()[0] ?? null;
}

export function activeChatNotificationTargets(): ChatNotificationTarget[] {
  return isNotificationPageActive()
    ? [...(activelyViewedTarget ? [activelyViewedTarget] : []), ...embeddedChatTargets.values()].filter(target => !target.observeMessages)
    : [];
}

/** Embedded editors release only their own presence when closed. */
export function registerChatNotificationTarget(target: ChatNotificationTarget): () => void {
  const owner = Symbol();
  embeddedChatTargets.set(owner, target);
  publishNotificationViews();
  if (!target.observeMessages && typeof window !== "undefined" && isNotificationPageActive()) {
    window.dispatchEvent(new CustomEvent<ChatNotificationTarget>(CHAT_NOTIFICATION_OPENED_EVENT, { detail: target }));
  }
  return () => { embeddedChatTargets.delete(owner); publishNotificationViews(); };
}

/** A page is showing this Garden's Learn panel: its Learn notices are read. */
export const LEARN_NOTIFICATION_OPENED_EVENT =
  "breadboard:learn-notification-opened";

export function activeLearnNotificationGarden(): string | null {
  return isNotificationPageActive() ? activelyViewedLearnGarden : null;
}

/**
 * The Learn panel repeats everything a Learn notice would say, so while it is
 * on screen for a Garden, that Garden's notices are already seen. Mirrors
 * `setActiveChatNotificationTarget` for chats.
 */
export function setActiveLearnNotificationGarden(gardenSlug: string | null): void {
  activelyViewedLearnGarden = gardenSlug;
  publishNotificationViews();
  if (typeof window === "undefined" || !gardenSlug || !isNotificationPageActive()) return;
  window.dispatchEvent(
    new CustomEvent<ChatNotificationTarget>(LEARN_NOTIFICATION_OPENED_EVENT, {
      detail: {
        surface: "garden_learn",
        gardenSlug,
        chatId: LEARN_NOTIFICATION_ANY_JOB,
      },
    }),
  );
}

export function setActiveChatNotificationTarget(
  target: ChatNotificationTarget | null,
): void {
  activelyViewedTarget = target;
  publishNotificationViews();
  if (typeof window === "undefined" || !target || !isNotificationPageActive()) return;
  window.dispatchEvent(
    new CustomEvent<ChatNotificationTarget>(CHAT_NOTIFICATION_OPENED_EVENT, {
      detail: target,
    }),
  );
}

/**
 * Ask whichever surface on this page owns the chat to show it. The Terminal
 * dock listens on the dashboard; a page with no listener leaves the notice to
 * navigate instead.
 */
export function requestChatNotificationOpen(
  target: ChatNotificationTarget,
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<ChatNotificationTarget>(CHAT_NOTIFICATION_OPEN_REQUEST_EVENT, {
      detail: target,
    }),
  );
}

interface PendingChatNotificationReply {
  target: ChatNotificationTarget;
  message: string;
}

export function queueChatNotificationReply(
  storage: Pick<Storage, "setItem">,
  target: ChatNotificationTarget,
  message: string,
): void {
  storage.setItem(
    PENDING_REPLY_KEY,
    JSON.stringify({ target, message } satisfies PendingChatNotificationReply),
  );
}

export function takeChatNotificationReply(
  storage: Pick<Storage, "getItem" | "removeItem">,
  target: ChatNotificationTarget,
): string | null {
  try {
    const raw = storage.getItem(PENDING_REPLY_KEY);
    const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : null;
    if (
      !parsed ||
      !isChatNotificationTarget(parsed.target) ||
      !sameChatNotificationTarget(parsed.target, target) ||
      typeof parsed.message !== "string" ||
      !parsed.message.trim()
    ) {
      return null;
    }
    storage.removeItem(PENDING_REPLY_KEY);
    return parsed.message.trim();
  } catch {
    return null;
  }
}
