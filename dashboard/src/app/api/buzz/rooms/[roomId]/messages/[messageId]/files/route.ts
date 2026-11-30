import { NextResponse } from "next/server";

import { ApiError, apiErrorResponse, readJsonBody } from "@/lib/hermes/route-helpers.ts";
import { getMessage } from "@/lib/buzz/instance.ts";
import { requireBuzzUser, requireRoomAndSelf } from "@/lib/buzz/route-helpers.ts";
import { buzzBridge, CrumbsError } from "@/lib/crumbs/service.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Fetch one file a colleague shared, now, because its card was pressed.
 *
 * Shared files normally arrive by themselves with their message. One that did
 * not (the sender's Drive was unreachable, or the wait ran out) used to stay a
 * name nobody could open. This tries again on demand and answers the
 * attachment as it now reads: with its bytes on this machine, or with the
 * reason it is not.
 */
export async function POST(request: Request, { params }: { params: Promise<{ roomId: string; messageId: string }> }) {
  try {
    const { userId, displayName } = await requireBuzzUser();
    const { roomId, messageId } = await params;
    const { room } = requireRoomAndSelf(userId, roomId, displayName);
    const message = getMessage(Number(messageId));
    if (!message || message.roomId !== room.id || message.deletedAt) throw new ApiError(404, "message_not_found", "Message not found.");
    const body = await readJsonBody(request);
    const position = Number(body.position);
    if (!Number.isInteger(position) || position < 0 || position > 50) throw new ApiError(400, "invalid_request", "That is not a file on this message.");
    try {
      return NextResponse.json({ attachment: await buzzBridge.fetchFile(userId, room.id, message.id, position) });
    } catch (error) {
      if (error instanceof CrumbsError) throw new ApiError(error.status, "crumbs_error", error.message);
      throw error;
    }
  } catch (error) {
    return apiErrorResponse(error);
  }
}
