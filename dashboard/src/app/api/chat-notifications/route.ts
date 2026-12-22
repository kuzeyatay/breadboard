import { after, NextResponse } from "next/server";
import { checkBriefAfterAttendance } from "@/lib/initiative/morning";
import { RouteError, requireUserId } from "@/lib/server-auth";
import db from "@/lib/db";
import { recordAttendance } from "@/lib/messaging-notifications/presence";
import { clearNotificationHistory, initializeNotificationHistory, listNotificationHistory, markNotificationHistoryRead, saveNotificationHistory } from "@/lib/chat-notifications/history";
import { notificationHistoryItem, parseDeliveredNotification } from "@/lib/notification-history";
import { notificationTimestamp } from "@/lib/notification-center";
import { dismissQuestionNotifications, listPendingQuestionNotifications, questionNotificationId } from "@/lib/chat-notifications/questions";
import { approvalNotificationId, dismissApprovalNotifications, listPendingApprovalNotifications } from "@/lib/chat-notifications/approvals";
import { invalidateChatPoll, pendingChatPoll, unreadInboxPoll } from "@/lib/chat-notifications/poll";
import {
  chatNotificationMessageId,
  dismissChatNotifications,
  dismissChatNotificationsForTarget,
  markUnreadChatMessagesSeen,
  resolveViewedChatMessages,
} from "@/lib/chat-notifications/store";
import {
  dismissLearnNotifications,
  dismissLearnNotificationsForGarden,
  listPendingLearnNotifications,
  parseLearnNotificationId,
  type LearnNotificationPhase,
} from "@/lib/chat-notifications/learn";
import {
  dismissOrganizationNotifications,
  dismissOrganizationNotificationsForTarget,
  isOrganizationNotificationTarget,
  listPendingOrganizationNotifications,
  organizationNotificationId,
  type PendingOrganizationInvite,
} from "@/lib/chat-notifications/organizations";
import { listReceivedInvites } from "@/lib/organizations/store";
import { buzzBridge } from "@/lib/crumbs/service";
import {
  isChatNotificationTarget,
  sameChatNotificationTarget,
  type ChatNotificationRecord,
  type ChatNotificationTarget,
} from "@/lib/chat-notification-inbox";

export const dynamic = "force-dynamic";

const MAX_DISMISSALS_PER_REQUEST = 200;

function errorResponse(error: unknown): NextResponse {
  if (error instanceof RouteError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof Error && "status" in error && error.status === 503) {
    return NextResponse.json({ error: "Chat notifications are temporarily unavailable." }, { status: 503 });
  }
  return NextResponse.json(
    { error: "The notification request could not be completed." },
    { status: 500 },
  );
}

function notificationTime(record: ChatNotificationRecord): number {
  // Chat rows carry SQLite `datetime('now')` text and Learn rows carry ISO
  // timestamps; parse both so the merged inbox is in true time order.
  return notificationTimestamp(record.updatedAt);
}

/** Invitations waiting on the account: from this machine, and from organizations on Crumbs. */
function pendingInvites(userId: number): PendingOrganizationInvite[] {
  try {
    return [
      ...listReceivedInvites(userId).map(invite => ({ key: String(invite.id), organizationName: invite.organizationName, invitedBy: invite.invitedBy, createdAt: invite.createdAt })),
      ...buzzBridge.listInvites(userId).map(invite => ({ key: invite.orgId, organizationName: invite.name, invitedBy: invite.invitedBy, createdAt: invite.createdAt })),
    ];
  } catch { return []; }
}

/** Organization notices never hold the rest of the inbox up: without them it still lists every chat notice. */
function organizationNotifications(userId: number): ChatNotificationRecord[] {
  try { return listPendingOrganizationNotifications(db, userId, pendingInvites(userId)); }
  catch { return []; }
}

async function pendingNotifications(userId: number, signal: AbortSignal): Promise<ChatNotificationRecord[]> {
  const chat = await pendingChatPoll(db, userId, signal);
  return [...chat, ...listPendingQuestionNotifications(db, userId),
    ...listPendingApprovalNotifications(db, userId), ...listPendingLearnNotifications(db, userId),
    ...organizationNotifications(userId)].sort((left, right) => notificationTime(left) - notificationTime(right));
}

/**
 * The account's live set of undismissed notices — chat answers, questions and Learn
 * pipeline updates together, oldest first. Every open window polls this and
 * shows exactly this list, so a dismissal made anywhere disappears
 * everywhere on the next poll.
 */
export async function GET(request: Request) {
  try {
    const userId = await requireUserId();
    if (new URL(request.url).searchParams.get("unread") === "1") {
      const { rows, etag } = await unreadInboxPoll(db, userId, request.headers.get("if-none-match"), request.signal);
      const headers = { "Cache-Control": "private, no-store", ...(etag && { ETag: etag }) };
      return rows === null
        ? new NextResponse(null, { status: 304, headers })
        : NextResponse.json({ unread: rows }, { headers });
    }
    const messages = await pendingNotifications(userId, request.signal);
    const center = new URL(request.url).searchParams.get("center") === "1";
    if (center) initializeNotificationHistory(db, userId, messages);
    saveNotificationHistory(db, userId, messages.map(record => notificationHistoryItem(record)));
    return NextResponse.json({ messages, ...(center ? { history: listNotificationHistory(db, userId) } : {}) });
  } catch (error) {
    return errorResponse(error);
  }
}

interface DismissRequest {
  attended?: unknown;
  /** Only the rendered answers/questions whose pixels were visible. */
  viewed?: unknown;
  notice?: unknown;
  clearHistory?: unknown;
  readHistory?: unknown;
  /** Exact response ids shown by a chat surface, including surfaces without toasts. */
  read?: unknown;
  /** Notice ids (`msg_<n>`, `question_<n>` or `learn_<job>:<phase>`) the person closed. */
  dismiss?: unknown;
  /** A chat or a Garden's Learn panel the person is looking at: everything in it is seen. */
  seen?: unknown;
}

export async function POST(request: Request) {
  try {
    const userId = await requireUserId();
    const body = (await request.json().catch(() => null)) as DismissRequest | null;
    if (!body || typeof body !== "object") {
      throw new RouteError(400, "A JSON body is required.");
    }

    // The server supplies both identity and time. Ordinary polling and read
    // receipts, which also happen in the background, never renew attendance.
    if (body.attended === true) {
      recordAttendance(db, userId);
      const check = checkBriefAfterAttendance(userId, new Date());
      if (check) after(check);
      return NextResponse.json({ ok: true });
    }

    if (body.notice !== undefined) {
      const notice = parseDeliveredNotification(body.notice);
      if (!notice) throw new RouteError(400, "Invalid notification.");
      saveNotificationHistory(db, userId, [notice]);
      return NextResponse.json({ ok: true });
    }
    const historyIds = (value: unknown) => Array.isArray(value) ? value.slice(0, MAX_DISMISSALS_PER_REQUEST)
      .filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256) : [];
    const clearHistory = historyIds(body.clearHistory);
    const readHistory = historyIds(body.readHistory);

    const requestedIds = [...(Array.isArray(body.dismiss)
      ? body.dismiss
          .slice(0, MAX_DISMISSALS_PER_REQUEST)
          .filter((id): id is string => typeof id === "string")
      : []), ...[...clearHistory, ...readHistory].filter(id => id.startsWith("chat-notification:")).map(id => id.slice("chat-notification:".length))];
    const readIds = Array.isArray(body.read) ? body.read.slice(0, MAX_DISMISSALS_PER_REQUEST)
      .filter((id): id is string => typeof id === "string")
      .map(chatNotificationMessageId).filter((id): id is number => id !== null) : [];
    const messageIds = requestedIds
      .map(chatNotificationMessageId)
      .filter((id): id is number => id !== null);
    const questionIds = requestedIds.map(questionNotificationId)
      .filter((id): id is number => id !== null);
    const approvalIds = requestedIds.map(approvalNotificationId)
      .filter((id): id is number => id !== null);
    const organizationIds = requestedIds.map(organizationNotificationId)
      .filter((id): id is NonNullable<ReturnType<typeof organizationNotificationId>> => id !== null);
    const learnIds = requestedIds
      .map(parseLearnNotificationId)
      .filter((id): id is { jobId: string; phase: LearnNotificationPhase } => id !== null);
    const seen: ChatNotificationTarget | null = isChatNotificationTarget(body.seen)
      ? body.seen
      : null;
    const view = body.viewed as { target?: unknown; messageKeys?: unknown } | undefined;
    const viewed = view && isChatNotificationTarget(view.target) && Array.isArray(view.messageKeys)
      ? { target: view.target, keys: view.messageKeys.slice(0, MAX_DISMISSALS_PER_REQUEST)
        .filter((key): key is string => typeof key === 'string' && key.length > 0 && key.length <= 512) } : null;
    if (messageIds.length === 0 && questionIds.length === 0 && approvalIds.length === 0 && learnIds.length === 0 && organizationIds.length === 0 && readIds.length === 0 && !seen && !viewed && !clearHistory.length && !readHistory.length) {
      throw new RouteError(400, "Nothing to dismiss.");
    }

    // Capture an answer before a viewing surface consumes its toast receipt.
    invalidateChatPoll(db, userId);
    const pending = await pendingNotifications(userId, request.signal);
    // No poll started before the following synchronous writes may be joined
    // by a new reader after a dismissal or a read receipt.
    invalidateChatPoll(db, userId);
    const acknowledged: string[] = [];
    if (viewed) {
      const resolved = resolveViewedChatMessages(db, userId, viewed.target, viewed.keys);
      readIds.push(...resolved.ids);
      acknowledged.push(...resolved.acknowledged);
      for (const record of pending) {
        const key = record.clarification ? `question:${record.clarification.requestId}` : '';
        if (key && viewed.keys.includes(key) && sameChatNotificationTarget(viewed.target, record.target)) {
          const id = questionNotificationId(record.id);
          if (id !== null) { questionIds.push(id); requestedIds.push(record.id); acknowledged.push(key); }
        }
      }
    }
    saveNotificationHistory(db, userId, pending.map(record => notificationHistoryItem(record)));
    markNotificationHistoryRead(db, userId, [...requestedIds.map(id => `chat-notification:${id}`),
      ...readIds.map(id => `chat-notification:msg_${id}`), ...readHistory], seen);
    clearNotificationHistory(db, userId, clearHistory);

    let dismissed = dismissChatNotifications(db, userId, messageIds);
    dismissed += dismissQuestionNotifications(db, userId, questionIds, seen);
    dismissed += dismissApprovalNotifications(db, userId, approvalIds);
    dismissed += markUnreadChatMessagesSeen(db, userId, readIds, seen);
    dismissed += dismissLearnNotifications(db, userId, learnIds);
    dismissed += dismissOrganizationNotifications(db, userId, organizationIds);
    if (seen) {
      dismissed += seen.surface === "garden_learn"
        ? dismissLearnNotificationsForGarden(db, userId, seen.gardenSlug ?? "")
        : isOrganizationNotificationTarget(seen)
          ? dismissOrganizationNotificationsForTarget(db, userId, seen, pendingInvites(userId))
          : dismissChatNotificationsForTarget(db, userId, seen);
    }
    return NextResponse.json({ ok: true, dismissed, acknowledged });
  } catch (error) {
    return errorResponse(error);
  }
}
