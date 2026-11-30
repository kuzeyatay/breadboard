// Shapes the Buzz page passes between its server and client halves.
//
// These mirror the store's types rather than re-exporting them, because the
// client must not import anything that reaches the database.

import type { BotAvatarConfig } from "@/lib/bots/types";

export type BuzzRoomKind = "channel" | "dm";
export type BuzzRoomVisibility = "public" | "private";
export type BuzzMemberKind = "human" | "agent";
export type BuzzRespondTo = "always" | "mention" | "never";
export type BuzzAuthorKind = "human" | "agent" | "system";
export type BuzzMessageStatus =
  | "pending"
  | "streaming"
  | "complete"
  | "failed"
  | "aborted";

export interface BuzzCommunity {
  id: number;
  name: string;
  /** The organization's picture as a data URL; without one the rail shows its initials. */
  image?: string | null;
  role: string;
  people: Array<{ userId: number; username: string }>;
  /** Gardens shared with this organization, opened from the room rail. */
  workspaces?: Array<{ slug: string; name: string }>;
}

export interface BuzzRoomSummary {
  publicId: string;
  organizationId: number;
  slug: string;
  name: string;
  topic: string;
  kind: BuzzRoomKind;
  visibility: BuzzRoomVisibility;
  archived: boolean;
  unread: number;
  memberCount: number;
  agentHandles: string[];
  peopleHandles: string[];
}

export interface BuzzPersona {
  slug: string;
  name: string;
  description: string;
  division: string;
  divisionColor: string;
  color: string;
  emoji: string;
}

export interface BuzzMember {
  id: number;
  roomId: number;
  kind: BuzzMemberKind;
  userId: number | null;
  personaSlug: string | null;
  displayName: string;
  handle: string;
  accent: string;
  respondTo: BuzzRespondTo;
  model: string | null;
  conversationId: number | null;
  muted: boolean;
  joinedAt: string;
  /** Profile photo, from the member's linked account. */
  avatarUrl?: string | null;
  /** A bot's drawn face (shape, colour, expression); bots have no photo. */
  botAvatar?: BotAvatarConfig | null;
}

export interface BuzzReaction {
  emoji: string;
  count: number;
  mine: boolean;
}

export interface BuzzMessage {
  id: number;
  roomId: number;
  clientMessageId: string;
  memberId: number | null;
  authorKind: BuzzAuthorKind;
  authorName: string;
  authorHandle: string;
  personaSlug: string | null;
  body: string;
  parentId: number | null;
  status: BuzzMessageStatus;
  runId: string | null;
  metadata: Record<string, unknown> | null;
  editedAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  replyCount?: number;
  lastReplyAt?: string | null;
  reactions?: BuzzReaction[];
  delivery?: "sending" | "failed";
  deliveryError?: string;
}

export interface RoomDetail {
  permissions: { canManage: boolean; canPost: boolean };
  hasOlder?: boolean;
  nextCursor?: number | null;
  room: {
    publicId: string;
    slug: string;
    name: string;
    topic: string;
    purpose: string;
    kind: BuzzRoomKind;
    visibility: BuzzRoomVisibility;
  };
  selfMemberId: number;
  members: BuzzMember[];
  messages: BuzzMessage[];
  /** A room of an encrypted organization: other members' messages arrive from the store. */
  linked?: boolean;
}

/**
 * A message carrying enough of its room to be shown outside it — a search
 * result, or a line waiting in the inbox.
 */
export interface BuzzMessageHit {
  message: BuzzMessage;
  roomPublicId: string;
  roomName: string;
  roomSlug: string;
  roomKind: BuzzRoomKind;
  organizationId: number;
  mentionsYou: boolean;
}

/** A line of the inbox: someone else's message, whether it has been read, and whose face to draw. */
export interface BuzzInboxItem extends BuzzMessageHit {
  unread: boolean;
  organizationName: string;
  avatarUrl?: string | null;
}

/** One agent's seat in one room, as the Agents view lists it. */
export interface BuzzAgentSeat {
  canManage?: boolean;
  member: BuzzMember;
  roomPublicId: string;
  roomName: string;
  roomSlug: string;
  organizationId: number;
}

/**
 * A community invitation waiting on the reader, as the inbox shows it.
 *
 * Mirrors `ReceivedInvite` from the organizations store; redeclared here so
 * the Buzz client keeps its own flat type surface rather than importing a
 * server module's shape into the browser bundle.
 */
export interface BuzzInvite {
  id: number;
  organizationId: number;
  organizationName: string;
  role: string;
  /** The account that sent it, or null if that account is gone. */
  invitedBy: string | null;
  createdAt: string;
  /**
   * Set when the invitation is to an organization on Crumbs, sent from another
   * machine. It is answered by this id; `id` and `organizationId` mean nothing
   * for it, because the organization is not on this machine until it is accepted.
   */
  crumbsOrgId?: string;
}

/** A room as the search palette lists it — including archived ones. */
export interface BuzzSearchRoom {
  publicId: string;
  organizationId: number;
  slug: string;
  name: string;
  topic: string;
  kind: BuzzRoomKind;
  visibility: BuzzRoomVisibility;
  archived: boolean;
  unread: number;
  memberCount: number;
}

/** A message still being written by an agent member. */
export function isLive(message: BuzzMessage): boolean {
  return message.status === "pending" || message.status === "streaming";
}
