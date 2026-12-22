import { NextResponse } from "next/server";
import { requireUserId, RouteError } from "@/lib/server-auth";
import { historyDays, isHistoryDays, saveHistoryDays } from "@/lib/recall/history-retention.ts";
import { recallErrorResponse } from "@/lib/recall/route-helpers.ts";
import { videoOwner, scheduleRecallMaintenance } from "@/lib/recall/video-maintenance.ts";
import { inspectVideoStorage, isVideoDays, saveVideoDays, videoDays } from "@/lib/recall/video-storage.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  try {
    const userId = await requireUserId();
    const { root } = await videoOwner(userId);
    // Keep the off switch available even if the drive cannot be measured.
    const usage = await inspectVideoStorage(root).catch(() => null);
    return NextResponse.json({ usage, days: videoDays(root, userId), historyDays: historyDays(root, userId) },
      { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return recallErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const userId = await requireUserId();
    const { root } = await videoOwner(userId);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/json" ||
        request.headers.get("sec-fetch-site") === "cross-site") {
      throw new RouteError(400, "Invalid storage request.");
    }
    const input = await request.json().catch(() => null);
    if (input?.kind === "history") {
      if (!isHistoryDays(input.days) || input.confirm !== "history" || !isHistoryDays(input.previous)) {
        throw new RouteError(400, "Confirm how long to keep screen history.");
      }
      if (historyDays(root, userId) !== input.previous) {
        throw new RouteError(409, "The history rule changed. Refresh storage and try again.");
      }
      saveHistoryDays(root, userId, input.days);
      scheduleRecallMaintenance(userId, true);
      return NextResponse.json({ historyDays: input.days });
    }
    if (!isVideoDays(input?.days) || input.confirm !== "video-only" || !isVideoDays(input.previous)) {
      throw new RouteError(400, "Confirm how long to keep video.");
    }
    if (videoDays(root, userId) !== input.previous) {
      throw new RouteError(409, "The video rule changed. Refresh storage and try again.");
    }
    saveVideoDays(root, userId, input.days);
    scheduleRecallMaintenance(userId, true);
    return NextResponse.json({ days: input.days });
  } catch (error) {
    return recallErrorResponse(error);
  }
}
