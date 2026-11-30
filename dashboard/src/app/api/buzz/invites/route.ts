import { NextResponse } from "next/server";

import { ApiError, apiErrorResponse, readJsonBody } from "@/lib/hermes/route-helpers.ts";
import { requireBuzzUser } from "@/lib/buzz/route-helpers.ts";
import { buzzBridge, CrumbsError } from "@/lib/crumbs/service.ts";

export const dynamic = "force-dynamic";

/**
 * Answer an invitation to an organization on Crumbs.
 *
 * Accepting brings the organization, its rooms and its messages onto this
 * machine and answers its local id so the page can open it. Declining leaves
 * the organization. Invitations between accounts on this machine are answered
 * through `/api/organizations/invites`.
 */
export async function POST(request: Request) {
  try {
    const { userId } = await requireBuzzUser();
    const body = await readJsonBody(request);
    if (typeof body.orgId !== "string" || !/^[a-zA-Z0-9-]{8,64}$/.test(body.orgId)) {
      throw new ApiError(400, "invalid_request", "That is not an invitation.");
    }
    try {
      const organizationId = await buzzBridge.answerInvite(userId, body.orgId, body.accept === true);
      return NextResponse.json({ ok: true, organizationId });
    } catch (error) {
      if (error instanceof CrumbsError) throw new ApiError(error.status, "crumbs_error", error.message);
      throw error;
    }
  } catch (error) {
    return apiErrorResponse(error);
  }
}
