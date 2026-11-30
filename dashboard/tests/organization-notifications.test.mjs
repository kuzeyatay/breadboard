// Notices and the inbox for the Organization page.
//
// Both are read from what the room store already knows, so they are tested
// against an in-memory copy of it: what counts as waiting, what one notice
// says, how it is closed, and that reading the room is what clears it.

import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

import { ensureBuzzSchema } from "../src/lib/buzz/schema.ts";
import { addMember, createRoom, listInboxActivity, markRoomRead, markRoomsRead, postMessage } from "../src/lib/buzz/store.ts";
import {
  dismissOrganizationNotifications,
  dismissOrganizationNotificationsForTarget,
  listPendingOrganizationNotifications,
  organizationNotificationId,
} from "../src/lib/chat-notifications/organizations.ts";
import {
  chatNotificationHref,
  chatNotificationTargetKey,
  isChatNotificationRecord,
  sameChatNotificationTarget,
} from "../src/lib/chat-notification-inbox.ts";
import { breadNameFor } from "../src/lib/buzz/bread.ts";

function createDatabase() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT);
    INSERT INTO users VALUES (1, 'kuzey'), (2, 'efe'), (3, 'outsider');
    CREATE TABLE organizations (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO organizations VALUES (1, 'Studio');
    CREATE TABLE organization_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      UNIQUE(organization_id, user_id)
    );
    INSERT INTO organization_members(organization_id, user_id, role) VALUES (1, 1, 'owner'), (1, 2, 'member');
    CREATE TABLE conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL DEFAULT ''
    );
  `);
  ensureBuzzSchema(db);
  const general = createRoom(db, 1, 1, { name: "general" });
  const crumbs = createRoom(db, 1, 1, { name: "crumbs" });
  const kuzey = addMember(db, general.id, { kind: "human", userId: 1, displayName: "kuzey", handle: "kuzey" });
  const efe = addMember(db, general.id, { kind: "human", userId: 2, displayName: "efedestici", handle: "efedestici" });
  const efeInCrumbs = addMember(db, crumbs.id, { kind: "human", userId: 2, displayName: "efedestici", handle: "efedestici" });
  let next = 0;
  const say = (member, body, extra = {}) => postMessage(db, extra.roomId ?? general.id, {
    clientMessageId: `m${++next}`, memberId: member?.id ?? null, authorKind: "human", authorName: member?.displayName ?? "someone", body, ...extra,
  });
  return { db, general, crumbs, kuzey, efe, efeInCrumbs, say };
}

test("a room with something unread from someone else raises one notice, quoting what was said", () => {
  const { db, general, kuzey, efe, say } = createDatabase();
  assert.deepEqual(listPendingOrganizationNotifications(db, 1), [], "an empty room announces nothing");
  say(kuzey, "my own message");
  assert.deepEqual(listPendingOrganizationNotifications(db, 1), [], "what I wrote is not news to me");

  say(efe, "hey");
  const newest = say(efe, "have you seen the **draft**?");
  const [notice, ...rest] = listPendingOrganizationNotifications(db, 1);
  assert.deepEqual(rest, [], "one notice for the room, not one per message");
  assert.ok(isChatNotificationRecord(notice), "it is a notice the inbox accepts");
  assert.equal(notice.id, `org_${general.id}_${newest.id}`);
  assert.equal(notice.kind, "organization");
  assert.equal(notice.title, "New message");
  assert.equal(notice.chatTitle, "efedestici in #general · Studio");
  assert.equal(notice.response, "**efedestici:** hey\n\n**efedestici:** have you seen the draft?");
  assert.deepEqual(notice.target, { surface: "organization_room", chatId: general.publicId });
  assert.equal(chatNotificationHref(notice.target), `/buzz?room=${general.publicId}`);
  // The other member is told about my message, and not about their own.
  assert.equal(listPendingOrganizationNotifications(db, 2)[0].response, "**kuzey:** my own message");
  // Someone outside the organization hears nothing of it.
  assert.deepEqual(listPendingOrganizationNotifications(db, 3), []);
});

test("a mention says so, a crumb opens the Crumbs page, and an unfinished answer is not announced", () => {
  const { db, general, crumbs, efe, efeInCrumbs, say } = createDatabase();
  say(efe, "@kuzey can you look at this?");
  say(null, "", { authorKind: "agent", authorName: "Bread", personaSlug: "bread", status: "streaming" });
  const [mention] = listPendingOrganizationNotifications(db, 1);
  assert.equal(mention.title, "Mentioned you");
  assert.equal(mention.chatTitle, "efedestici mentioned you in #general · Studio");
  assert.match(mention.id, new RegExp(`^org_${general.id}_`));

  say(efeInCrumbs, "Worth a second look", { roomId: crumbs.id });
  const crumb = listPendingOrganizationNotifications(db, 1).find(record => record.title === "New crumb");
  assert.equal(crumb.chatTitle, "Crumbs in Studio");
  assert.deepEqual(crumb.target, { surface: "organization_crumbs", chatId: crumbs.publicId });
  assert.equal(chatNotificationHref(crumb.target), `/crumbs?tab=organizations&org=${encodeURIComponent(`room:${crumbs.publicId}`)}`);
});

test("closing a notice keeps the messages unread; reading the room clears it; a newer message announces again", () => {
  const { db, general, efe, say } = createDatabase();
  const first = say(efe, "first");
  const [notice] = listPendingOrganizationNotifications(db, 1);
  const parsed = organizationNotificationId(notice.id);
  assert.deepEqual(parsed, { subject: `room:${general.id}`, through: first.id });
  assert.equal(organizationNotificationId("msg_12"), null, "other notices' ids are not this module's");
  dismissOrganizationNotifications(db, 1, [parsed]);
  assert.deepEqual(listPendingOrganizationNotifications(db, 1), [], "closed");
  assert.equal(listInboxActivity(db, 1).filter(item => item.unread).length, 1, "but still unread in the inbox");

  const second = say(efe, "second");
  const again = listPendingOrganizationNotifications(db, 1);
  assert.equal(again.length, 1);
  assert.equal(again[0].response, "**efedestici:** second", "only what came after the dismissal");
  markRoomRead(db, general.id, 1, second.id);
  assert.deepEqual(listPendingOrganizationNotifications(db, 1), [], "reading the room is what clears it");

  // Looking at the room dismisses through its newest message, whichever window is looking.
  say(efe, "third");
  assert.equal(dismissOrganizationNotificationsForTarget(db, 1, { surface: "organization_room", chatId: general.publicId }), 1);
  assert.deepEqual(listPendingOrganizationNotifications(db, 1), []);
  assert.equal(dismissOrganizationNotificationsForTarget(db, 3, { surface: "organization_room", chatId: general.publicId }), 0, "not for a room the account cannot open");
});

test("an invitation is announced until it is closed or the inbox is opened", () => {
  const { db } = createDatabase();
  const invites = [{ key: "0b0e3f0c-studio", organizationName: "Atelier", invitedBy: "efedestici", createdAt: "2026-11-30 10:00:00" }];
  const [notice] = listPendingOrganizationNotifications(db, 1, invites);
  assert.ok(isChatNotificationRecord(notice));
  assert.equal(notice.title, "Organization invitation");
  assert.equal(notice.chatTitle, "Invitation to Atelier");
  assert.match(notice.response, /\*\*efedestici\*\* invited you to join \*\*Atelier\*\*/);
  assert.equal(chatNotificationHref(notice.target), "/buzz?view=inbox");
  assert.equal(dismissOrganizationNotificationsForTarget(db, 1, { surface: "organization_inbox", chatId: "inbox" }, invites), 1);
  assert.deepEqual(listPendingOrganizationNotifications(db, 1, invites), []);
});

test("organization targets are told apart by room, and never mistaken for a chat", () => {
  const room = { surface: "organization_room", chatId: "room_a" };
  assert.equal(chatNotificationTargetKey(room), "organization_room:room_a");
  assert.equal(sameChatNotificationTarget(room, { surface: "organization_room", chatId: "room_a" }), true);
  assert.equal(sameChatNotificationTarget(room, { surface: "organization_room", chatId: "room_b" }), false);
  assert.equal(sameChatNotificationTarget(room, { surface: "dashboard_terminal", chatId: "room_a" }), false);
});

test("the inbox lists other people's messages with what is unread, and marking read moves every room", () => {
  const { db, general, crumbs, kuzey, efe, efeInCrumbs, say } = createDatabase();
  say(kuzey, "mine");
  const root = say(efe, "hey");
  say(efe, "a reply in a thread", { parentId: root.id });
  say(efeInCrumbs, "a crumb", { roomId: crumbs.id });
  const inbox = listInboxActivity(db, 1);
  assert.deepEqual(inbox.map(item => [item.message.body, item.unread, item.roomSlug, item.organizationName]), [
    ["a crumb", true, "crumbs", "Studio"],
    ["a reply in a thread", true, "general", "Studio"],
    ["hey", true, "general", "Studio"],
  ], "newest first, without my own, threads included");

  assert.equal(markRoomsRead(db, 1, general.id), 1);
  assert.deepEqual(listInboxActivity(db, 1).map(item => [item.message.body, item.unread]), [["a crumb", true], ["a reply in a thread", false], ["hey", false]], "read lines stay, as read");
  assert.equal(markRoomsRead(db, 1), 1, "the rest");
  assert.equal(markRoomsRead(db, 1), 0, "nothing left to move");
  assert.equal(listInboxActivity(db, 1).some(item => item.unread), false);
  assert.deepEqual(listInboxActivity(db, 3), [], "nothing for someone outside the organization");
});

test("Bread is named after whose it is, from that person's own name", () => {
  assert.equal(breadNameFor("efedestici"), "efedestici's Bread");
  assert.equal(breadNameFor("Kuzey"), "Kuzey's Bread");
  assert.equal(breadNameFor("  "), "Bread", "with nobody to name it stays Bread");
  assert.equal(breadNameFor(null), "Bread");
});
