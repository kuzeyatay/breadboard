import { NextResponse } from "next/server";
import { tierAllows } from "@/lib/hermes/autonomy.ts";
import { getAgentRuntimeByKind } from "@/lib/agent-runtime/runtime.ts";
import {
  apiErrorResponse,
  ApiError,
  readJsonBody,
  requireEnabled,
} from "@/lib/hermes/route-helpers.ts";
import { getHermesUserSettings, recordAuditEvent } from "@/lib/hermes/runtime-store.ts";
import { getActiveRuntimeRun, parseRuntimeRunDispatch, setRunApprovalBypass } from "@/lib/hermes/run-store.ts";
import { authorizeRuntimeReference } from "@/lib/hermes/session-service.ts";
import { requireUserId } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

// Keep Hermes's live, session-scoped bypass aligned with the browser switch.
// Identity, ownership and surface isolation remain hard boundaries. Per-turn
// capability classification is only planning: valid actions reach their native
// permission flow, which this bypass answers automatically while YOLO is on.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const userId = await requireUserId();
    requireEnabled();
    const { sessionId } = await params;
    const session = authorizeRuntimeReference(userId, sessionId);
    const body = await readJsonBody(request);
    if (typeof body.enabled !== "boolean") {
      throw new ApiError(
        400,
        "invalid_yolo_mode",
        "YOLO mode must be enabled or disabled.",
      );
    }

    const active = getActiveRuntimeRun(session.row.id);
    if (!active || active.id !== body.runId) return NextResponse.json({ updated: false });
    const privateChat = session.row.surface === "dashboard_terminal" || session.row.surface === "garden_chat";
    const dispatch = parseRuntimeRunDispatch(active);
    if (!privateChat || dispatch.swarmWorker || dispatch.approvalModeFixed || dispatch.interactive === false) {
      throw new ApiError(403, "approval_mode_fixed", "This run uses its assigned approval policy.");
    }
    const tier = getHermesUserSettings(userId).autonomyTier;
    const enabled = body.enabled && tier === "autonomous";
    const gardenEditApproval = body.enabled && tierAllows(tier, "write");
    if (!enabled) setRunApprovalBypass(active.id, false, gardenEditApproval);
    await getAgentRuntimeByKind(session.runtimeKind).setApprovalBypass({
      externalSessionId: session.externalSessionId,
      liveSessionId: session.liveSessionId,
      workspaceKey: session.workspaceKey,
      directory: session.activeDirectory,
      isCurrent: () => getActiveRuntimeRun(session.row.id)?.id === active.id,
      enabled,
    });
    if (enabled) setRunApprovalBypass(active.id, true);
    recordAuditEvent({
      eventType: "session.yolo_mode_changed",
      runtimeSessionId: session.row.id,
      userId,
      gardenId: session.row.garden_id,
      payload: { enabled, runId: active.id },
    });
    return NextResponse.json({ enabled });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
