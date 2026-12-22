import { decideAutonomy, riskClassForPermission, tierAllows, type AutonomyTier } from "./autonomy.ts";
import { prepareTurn, type PrepareTurnInput } from "./dispatch-core.ts";
import { GrantError, validateFilesystemGrant } from "./filesystem-grants.ts";
import type { ApprovedFilesystemRoot } from "./filesystem-paths.ts";
import { yoloReachGrants } from "./yolo-reach.ts";

/** Resolve the owner's standing approval before either chat surface emits a card. */
export function prepareChatTurn(input: PrepareTurnInput, tier: AutonomyTier, allowDriveReach = true) {
  const userId = input.userId;
  const privateChat = userId !== null && !input.isolated &&
    (input.surface === "garden_chat" || input.surface === "dashboard_terminal");
  const standing = input.yoloMode === true && privateChat;
  const grants = [...input.grants];
  if (standing && allowDriveReach && tier !== "supervised") {
    for (const root of yoloReachGrants(userId)) {
      if (tier === "semi_autonomous") {
        root.permissions = { ...root.permissions, move: false, delete: false, execute: false };
      }
      grants.push(root);
    }
  }
  const initial = prepareTurn({ ...input, grants });
  const autonomy = decideAutonomy({ tier, pendingPermissions: standing ? initial.pendingPermissions : [] });
  // One plan step can gate several capabilities under the same confirmation ID.
  const withheldIds = new Set(autonomy.withheld.map(({ permission }) => permission.id));
  const confirmed = new Set<string>();
  const scoped: ApprovedFilesystemRoot[] = [];
  for (const permission of autonomy.autoApprove) {
    if (permission.kind === "confirmation") {
      if (!withheldIds.has(permission.id)) confirmed.add(permission.id);
    } else if (permission.kind === "filesystem" && permission.path && userId !== null) {
      try {
        const folder = validateFilesystemGrant({
          userId,
          requestedPath: permission.path,
          permissions: Object.fromEntries((permission.operations ?? ["read"]).map(operation => [operation, true])),
        });
        scoped.push({
          ...folder,
          userId,
          id: `turn:${permission.id}`,
          scope: "one_time",
          createdAt: initial.decision.createdAt,
          revokedAt: null,
        });
      } catch (error) {
        if (!(error instanceof GrantError)) throw error;
        // Keep this request pending. Other resolvable steps can still proceed.
      }
    }
  }
  const prepared = confirmed.size || scoped.length
    ? prepareTurn({
        ...input,
        grants: [...grants, ...scoped],
        confirmedPermissionIds: [...(input.confirmedPermissionIds ?? []), ...confirmed],
      })
    : initial;
  const remaining = new Set(prepared.pendingPermissions.map(permission => permission.id));
  const approved = autonomy.autoApprove.filter(permission => !remaining.has(permission.id));
  if (standing && remaining.size) {
    prepared.pendingPermissions = prepared.pendingPermissions.map(permission => ({ ...permission, standingApprovalChecked: true }));
  }
  return {
    prepared,
    commandBypass: standing && tier === "autonomous",
    // Missing means this turn cannot opt in, including via a live YOLO toggle.
    gardenEditApproval: privateChat && !input.planMode ? standing && tierAllows(tier, "write") : undefined,
    tier,
    approved: approved.length ? {
      reason: "yolo",
      tier,
      approvedRisks: [...new Set(approved.map(riskClassForPermission))],
      paths: scoped.map(grant => grant.canonicalPath),
      confirmedPermissionIds: [...confirmed],
    } : undefined,
    withheld: autonomy.withheld.map(({ permission, risk }) => ({ id: permission.id, risk, capability: permission.capability })),
  };
}
