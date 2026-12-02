import { NextResponse } from "next/server";
import { requireUserId, RouteError, routeErrorResponse } from "@/lib/server-auth";
import {
  cleanOrganizationImage,
  deleteOrganization,
  memberRole,
  renameOrganization,
} from "@/lib/organizations/store";
import { buzzBridge, crumbs } from "@/lib/crumbs/service";

export const dynamic = "force-dynamic";

async function organizationId(
  params: Promise<{ organizationId: string }>,
): Promise<number> {
  const { organizationId: raw } = await params;
  return Number(raw);
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ organizationId: string }> },
) {
  try {
    const userId = await requireUserId();
    const id = await organizationId(params);
    const role = memberRole(id, userId);
    if (!role) throw new RouteError(404, "Organization not found");
    const sharedId = buzzBridge.crumbsOrgOf(userId, id);
    const permissions = sharedId
      ? await crumbs.orgPermissions(userId, sharedId)
      : { canEdit: role === "owner" || role === "admin", canDelete: role === "owner", canLeave: role !== "owner" };
    return NextResponse.json(permissions);
  } catch (error) {
    return routeErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ organizationId: string }> },
) {
  try {
    const userId = await requireUserId();
    const body = (await request.json().catch(() => ({}))) as { name?: unknown; image?: unknown };
    const id = await organizationId(params);
    // The settings dialog sends the picture (a data URL, or null to clear it),
    // and the name when it changed. Both reach every member of a shared
    // organization through Crumbs.
    if ("image" in body) {
      await buzzBridge.updateOrganization(userId, id, {
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        image: cleanOrganizationImage(body.image),
      });
      return NextResponse.json({ ok: true });
    }
    const name = typeof body.name === "string" ? body.name : "";
    if (buzzBridge.crumbsOrgOf(userId, id)) await buzzBridge.updateOrganization(userId, id, { name });
    else renameOrganization(id, userId, name);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ organizationId: string }> },
) {
  try {
    const userId = await requireUserId();
    const id = await organizationId(params);
    if (!memberRole(id, userId)) throw new RouteError(404, "Organization not found");
    const sharedId = buzzBridge.crumbsOrgOf(userId, id);
    // The local owner of a synced copy can be an ordinary member on Crumbs.
    // Let the shared store authorize deletion before touching the local copy.
    if (sharedId) await crumbs.deleteOrg(userId, sharedId);
    const removeLocal = !sharedId || memberRole(id, userId) === "owner";
    if (removeLocal) deleteOrganization(id, userId);
    return NextResponse.json({ ok: true, localDeleted: removeLocal });
  } catch (error) {
    return routeErrorResponse(error);
  }
}
