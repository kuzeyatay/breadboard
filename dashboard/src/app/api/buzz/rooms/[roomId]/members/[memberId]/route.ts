import db from "@/lib/db";
import { stopRoomWork } from "@/lib/buzz/agent-bridge.ts";
import { NextResponse } from "next/server";

import { apiErrorResponse, readJsonBody } from "@/lib/hermes/route-helpers.ts";
import { ApiError } from "@/lib/hermes/route-helpers.ts";
import { getMember, removeMember, updateMember } from "@/lib/buzz/instance.ts";
import { requireBuzzUser, requireRoom, requireRoomManager } from "@/lib/buzz/route-helpers.ts";
import { buzzBridge } from "@/lib/crumbs/service.ts";
import { setMemberRole } from "@/lib/organizations/store.ts";

export const dynamic = "force-dynamic";

function memberInRoom(memberId: number, roomDbId: number) {
  const member = getMember(memberId);
  if (!member || member.roomId !== roomDbId) {
    throw new ApiError(404, "member_not_found", "Member not found.");
  }
  return member;
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ roomId: string; memberId: string }> },
) {
  try {
    const { userId } = await requireBuzzUser();
    const { roomId, memberId } = await params;
    const room = requireRoom(userId, roomId);
    const member = memberInRoom(Number(memberId), room.id);
    const body = await readJsonBody(request);

    if (body.organizationRole === "admin") {
      if (member.kind !== "human" || member.userId === userId) {
        throw new ApiError(400, "invalid_member", "Choose another organization member.");
      }
      const sharedId = buzzBridge.crumbsOrgOf(userId, room.organizationId);
      if (sharedId) await buzzBridge.promoteSharedMember(userId, sharedId, room.id, member.id);
      else if (member.userId !== null) setMemberRole(room.organizationId, userId, member.userId, "admin");
      else throw new ApiError(404, "member_not_found", "Organization member not found.");
      return NextResponse.json({ ok: true });
    }

    requireRoomManager(userId, room);
    updateMember(member.id, {
      ...(body.respondTo === "always" ||
      body.respondTo === "mention" ||
      body.respondTo === "never"
        ? { respondTo: body.respondTo }
        : {}),
      ...(typeof body.muted === "boolean" ? { muted: body.muted } : {}),
      ...(typeof body.model === "string" || body.model === null
        ? { model: body.model }
        : {}),
    });
    return NextResponse.json({ member: getMember(member.id) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ roomId: string; memberId: string }> },
) {
  try {
    const { userId } = await requireBuzzUser();
    const { roomId, memberId } = await params;
    const room = requireRoom(userId, roomId);
    requireRoomManager(userId, room);
    const member = memberInRoom(Number(memberId), room.id);
    if (member.kind === "human" && member.userId === userId) {
      throw new ApiError(400, "cannot_leave", "You cannot remove yourself from your own room.");
    }
    if (member.kind === "agent") {
      const conversations = db.prepare("SELECT conversation_id FROM buzz_member_conversations WHERE member_id = ?").all(member.id) as Array<{ conversation_id: number }>;
      for (const conversation of conversations) await stopRoomWork(room.id, conversation.conversation_id);
    }
    removeMember(member.id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
