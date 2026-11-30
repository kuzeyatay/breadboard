// Notices for the Organization page: messages other people and their agents
// wrote in a room, crumbs an organization left on the web, and invitations.
//
// Unlike a chat answer, nothing is recorded when one of these happens. The
// notice is read from what the room store already knows: a room has a notice
// while it holds something this account has not read. Reading the room is
// therefore what clears it, on every machine window at once, and the only
// thing kept here is how far each notice was dismissed without being read.
import type Database from "better-sqlite3";

import type { ChatNotificationRecord, ChatNotificationTarget } from "../chat-notification-inbox.ts";
import { BREAD_NAME, BREAD_SLUG, breadNameFor } from "../buzz/bread.ts";
import { mentionedHandles } from "../buzz/mentions.ts";

/** A message older than this is not announced; it is still unread in its room and in the inbox. */
const ANNOUNCE_WINDOW = "-1 day";
const MAX_ROOM_NOTICES = 12;
/** How many of a room's unread lines one notice quotes. */
const LINES_PER_NOTICE = 3;

const ensured = new WeakSet<Database.Database>();
export function ensureOrganizationNotificationSchema(database: Database.Database): void {
  if (ensured.has(database)) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS buzz_notification_receipts (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      -- "room:<id>" with the newest message dismissed, or "invite:<key>" with 1.
      subject TEXT NOT NULL,
      through INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, subject)
    );
  `);
  ensured.add(database);
}

/** An invitation waiting on the account, from this machine or from an organization on Crumbs. */
export interface PendingOrganizationInvite {
  /** Stable across polls: the local invite id, or the Crumbs organization id. */
  key: string;
  organizationName: string;
  invitedBy: string | null;
  createdAt: string;
}

interface UnreadRow {
  id: number;
  room_id: number;
  body: string;
  author_name: string;
  persona_slug: string | null;
  metadata: string | null;
  created_at: string;
  room_public_id: string;
  room_name: string;
  room_slug: string;
  organization_name: string;
}

function plainLine(row: UnreadRow): string {
  const text = row.body
    .replace(/```[\s\S]*?```/g, " code ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~>#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text) return text.length > 280 ? `${text.slice(0, 279)}…` : text;
  return row.metadata?.includes('"attachments"') ? "Sent a file" : "…";
}

function isoTime(sqlite: string): string {
  return sqlite.includes("T") ? sqlite : `${sqlite.replace(" ", "T")}Z`;
}

/**
 * One notice per room that holds something unread from someone else, plus one
 * per invitation. Oldest first, like the rest of the notification inbox.
 */
export function listPendingOrganizationNotifications(
  database: Database.Database,
  userId: number,
  invites: readonly PendingOrganizationInvite[] = [],
): ChatNotificationRecord[] {
  ensureOrganizationNotificationSchema(database);
  const receipts = new Map((database.prepare("SELECT subject, through FROM buzz_notification_receipts WHERE user_id = ?")
    .all(userId) as Array<{ subject: string; through: number }>).map(row => [row.subject, row.through]));
  const handles = new Set((database.prepare("SELECT handle FROM buzz_room_members WHERE user_id = ?")
    .all(userId) as Array<{ handle: string }>).map(row => row.handle.toLowerCase()));

  // The same access rule the rails use: a room of an organization this account
  // belongs to, public or one it is seated in.
  const rows = database.prepare(`
    SELECT m.id, m.room_id, m.body, m.author_name, m.persona_slug, m.metadata, m.created_at,
           r.public_id AS room_public_id, r.name AS room_name, r.slug AS room_slug, o.name AS organization_name
    FROM buzz_room_messages m
    JOIN buzz_rooms r ON r.id = m.room_id
    JOIN organizations o ON o.id = r.organization_id
    JOIN organization_members om ON om.organization_id = r.organization_id AND om.user_id = @userId
      AND (r.visibility = 'public' OR EXISTS (SELECT 1 FROM buzz_room_members rm WHERE rm.room_id = r.id AND rm.user_id = @userId))
    LEFT JOIN buzz_room_members author ON author.id = m.member_id
    LEFT JOIN buzz_room_reads rd ON rd.room_id = m.room_id AND rd.user_id = @userId
    WHERE m.deleted_at IS NULL AND r.archived_at IS NULL
      AND COALESCE(author.user_id, -1) <> @userId
      AND m.status NOT IN ('pending','streaming')
      AND (m.body <> '' OR m.metadata LIKE '%"attachments"%')
      AND m.id > COALESCE(rd.last_read_message_id, 0)
      AND m.created_at >= datetime('now', @window)
    ORDER BY m.id DESC
    LIMIT 400
  `).all({ userId, window: ANNOUNCE_WINDOW }) as UnreadRow[];

  const rooms = new Map<number, UnreadRow[]>();
  for (const row of rows) {
    if (row.id <= (receipts.get(`room:${row.room_id}`) ?? 0)) continue;
    const list = rooms.get(row.room_id);
    if (list) list.push(row); else rooms.set(row.room_id, [row]);
  }

  const records: ChatNotificationRecord[] = [];
  for (const [roomId, unread] of [...rooms.entries()].slice(0, MAX_ROOM_NOTICES)) {
    const newest = unread[0];
    const crumbs = newest.room_slug === "crumbs";
    const mentioned = unread.some(row => mentionedHandles(row.body).some(handle => handles.has(handle.toLowerCase())));
    const authorOf = (row: UnreadRow) => row.persona_slug === BREAD_SLUG && row.author_name === BREAD_NAME ? breadNameFor(null) : row.author_name;
    const lines = unread.slice(0, LINES_PER_NOTICE).reverse().map(row => `**${authorOf(row)}:** ${plainLine(row)}`);
    const more = unread.length - Math.min(unread.length, LINES_PER_NOTICE);
    records.push({
      id: `org_${roomId}_${newest.id}`,
      kind: "organization",
      title: crumbs ? "New crumb" : mentioned ? "Mentioned you" : "New message",
      type: "success",
      response: more > 0 ? `${lines.join("\n\n")}\n\n${more} more unread` : lines.join("\n\n"),
      chatTitle: crumbs
        ? `Crumbs in ${newest.organization_name}`
        : `${mentioned ? `${authorOf(newest)} mentioned you` : authorOf(newest)} in #${newest.room_name} · ${newest.organization_name}`,
      target: { surface: crumbs ? "organization_crumbs" : "organization_room", chatId: newest.room_public_id },
      updatedAt: isoTime(newest.created_at),
    });
  }

  for (const invite of invites) {
    if (receipts.has(`invite:${invite.key}`)) continue;
    records.push({
      id: `orginvite_${invite.key}`,
      kind: "organization",
      title: "Organization invitation",
      type: "success",
      response: `${invite.invitedBy ? `**${invite.invitedBy}** invited you` : "You have been invited"} to join **${invite.organizationName}**. Open the inbox to accept or decline.`,
      chatTitle: `Invitation to ${invite.organizationName}`,
      target: { surface: "organization_inbox", chatId: "inbox" },
      updatedAt: isoTime(invite.createdAt),
    });
  }

  return records.sort((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt));
}

type OrganizationNoticeId = { subject: string; through: number };

/** `org_<room>_<message>` and `orginvite_<key>`, the ids this module hands out. */
export function organizationNotificationId(id: string): OrganizationNoticeId | null {
  const room = /^org_(\d{1,15})_(\d{1,15})$/.exec(id);
  if (room) return { subject: `room:${Number(room[1])}`, through: Number(room[2]) };
  const invite = /^orginvite_([A-Za-z0-9-]{1,80})$/.exec(id);
  return invite ? { subject: `invite:${invite[1]}`, through: 1 } : null;
}

/** Close notices without reading what they announce. They stay unread in the room and the inbox. */
export function dismissOrganizationNotifications(
  database: Database.Database,
  userId: number,
  ids: readonly OrganizationNoticeId[],
): number {
  if (!ids.length) return 0;
  ensureOrganizationNotificationSchema(database);
  const save = database.prepare(`INSERT INTO buzz_notification_receipts(user_id, subject, through) VALUES(?,?,?)
    ON CONFLICT(user_id, subject) DO UPDATE SET through = MAX(through, excluded.through)`);
  database.transaction(() => { for (const id of ids) save.run(userId, id.subject, id.through); })();
  return ids.length;
}

/** The person is looking at a room, the Crumbs page or the inbox: what it shows is no longer announced. */
export function dismissOrganizationNotificationsForTarget(
  database: Database.Database,
  userId: number,
  target: ChatNotificationTarget,
  invites: readonly PendingOrganizationInvite[] = [],
): number {
  if (target.surface === "organization_inbox") {
    return dismissOrganizationNotifications(database, userId, invites.map(invite => ({ subject: `invite:${invite.key}`, through: 1 })));
  }
  if (target.surface !== "organization_room" && target.surface !== "organization_crumbs") return 0;
  // Only a room this account can open; a public id it cannot read changes nothing.
  const room = database.prepare(`
    SELECT r.id, (SELECT MAX(m.id) FROM buzz_room_messages m WHERE m.room_id = r.id) AS newest
    FROM buzz_rooms r
    JOIN organization_members om ON om.organization_id = r.organization_id AND om.user_id = ?
    WHERE r.public_id = ?
  `).get(userId, target.chatId) as { id: number; newest: number | null } | undefined;
  if (!room?.newest) return 0;
  return dismissOrganizationNotifications(database, userId, [{ subject: `room:${room.id}`, through: room.newest }]);
}

export function isOrganizationNotificationTarget(target: ChatNotificationTarget): boolean {
  return target.surface === "organization_room" || target.surface === "organization_crumbs" || target.surface === "organization_inbox";
}
