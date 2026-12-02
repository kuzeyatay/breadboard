import { NextResponse } from "next/server";

import { ApiError, apiErrorResponse, readJsonBody } from "@/lib/hermes/route-helpers.ts";
import { listReceivedInvites } from "@/lib/organizations/store.ts";
import { listAgentSeats, listInboxActivity, listMembers, getRoom, markRoomsRead } from "@/lib/buzz/instance.ts";
import { presentRoomMessage, requireBuzzUser, requireRoom, roomPermissions, withPhotos } from "@/lib/buzz/route-helpers.ts";
import { BREAD_AVATAR, isBreadSlug } from "@/lib/buzz/bread.ts";
import { buzzBridge, crumbs, crumbsErrorResponse } from "@/lib/crumbs/service.ts";

export const dynamic = "force-dynamic";

/**
 * The rail views that read across rooms rather than inside one: what other
 * people wrote, which agents are seated where, and which organizations have
 * asked the reader to join them.
 *
 * They travel together because they are read the moment the rail opens any of
 * them, and all are small — one request keeps the views from disagreeing about
 * a room that changed between them.
 *
 * Invitations ride along with the inbox because this is the only place a
 * reader can act on one. They come from two places: an organization on this
 * machine that invited this account, and an organization on Crumbs that
 * someone on another machine added this account to, which is held here as an
 * invitation until it is accepted.
 */
export async function GET() {
  try {
    const { userId } = await requireBuzzUser();
    // One photo lookup per room, however many of its messages are listed.
    const faces = new Map<number, Map<number, string | null>>();
    const faceOf = (roomId: number, memberId: number | null) => {
      if (memberId === null) return null;
      let room = faces.get(roomId);
      if (!room) {
        room = new Map(withPhotos(roomId, listMembers(roomId), userId).map(member => [member.id, member.avatarUrl]));
        faces.set(roomId, room);
      }
      return room.get(memberId) ?? null;
    };
    const activity = listInboxActivity(userId, 150).map(item => {
      const message = presentRoomMessage(item.message, userId);
      const relayed = (message.metadata?.crumbs as { avatar?: unknown } | undefined)?.avatar;
      return {
        ...item,
        message,
        avatarUrl: isBreadSlug(message.personaSlug) ? BREAD_AVATAR : faceOf(message.roomId, message.memberId) ?? (typeof relayed === "string" ? relayed : null),
      };
    });
    return NextResponse.json({
      activity,
      unread: activity.filter(item => item.unread),
      agents: listAgentSeats(userId).map(seat => { const room = getRoom(userId, seat.roomPublicId); return { ...seat, canManage: !!room && roomPermissions(userId, room).canManage }; }),
      invites: [
        ...listReceivedInvites(userId),
        ...buzzBridge.listInvites(userId).map((invite, index) => ({
          id: -(index + 1), organizationId: 0, organizationName: invite.name, role: "member",
          invitedBy: invite.invitedBy, createdAt: invite.createdAt, crumbsOrgId: invite.orgId,
        })),
      ],
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Mark one room read, or every room when none is named. */
export async function POST(request: Request) {
  try {
    const { userId } = await requireBuzzUser();
    const body = await readJsonBody(request);
    if (body.action !== "read") throw new ApiError(400, "invalid_request", "Unknown inbox action.");
    const room = typeof body.roomId === "string" ? requireRoom(userId, body.roomId) : null;
    if (!room && crumbs.status(userId).signedIn) await crumbs.dm.read(userId);
    return NextResponse.json({ ok: true, rooms: markRoomsRead(userId, room?.id) });
  } catch (error) {
    return crumbsErrorResponse(error) ?? apiErrorResponse(error);
  }
}
