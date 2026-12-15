import { NextResponse } from "next/server";
import {
  activityMemoryAllowed,
  clock,
  recentActivityDigests,
  recentActivitySegments,
  SHORT_TERM_HOURS,
  syncActivityMemory,
} from "@/lib/recall/activity-memory";
import { changeActivityNote, pageActivityNotes } from "@/lib/recall/activity-note-manager";
import { isSensitiveMemoryText } from "@/lib/conversations/memory";
import db from "@/lib/db";
import { requireUserId, RouteError, routeErrorResponse } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store, no-cache, max-age=0, must-revalidate" };
const sql = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ");

// Only the initial view syncs capture. The owner can still review and remove
// saved notes when Recall or agent access is off.
export async function GET() {
  try {
    const userId = await requireUserId();
    const allowed = activityMemoryAllowed(userId);
    if (allowed) syncActivityMemory(userId);
    const now = new Date();
    const since = new Date(now.getTime() - SHORT_TERM_HOURS * 3_600_000);
    const segments = allowed ? recentActivitySegments(userId, db, SHORT_TERM_HOURS, now) : [];
    const digests = allowed ? recentActivityDigests(userId, db, sql(since).slice(0, 13) + ":00:00", sql(now)) : [];
    return NextResponse.json({
      allowed,
      shortTermHours: SHORT_TERM_HOURS,
      shortTerm: {
        timeline: segments.filter((s) => !isSensitiveMemoryText(s.app + " " + s.window)).slice(-12).map((segment) => ({
          from: clock(segment.startedAt),
          to: clock(segment.endedAt),
          app: segment.app,
          window: segment.window,
        })),
        digest: digests.flatMap((digest) => digest.summary.split("\n"))
          .filter((line) => line && !isSensitiveMemoryText(line)),
      },
      ...pageActivityNotes(userId, {}, db),
    }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

async function jsonInput(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json" ||
      Number(request.headers.get("content-length")) > 8192) {
    throw new RouteError(400, "Expected a small JSON request.");
  }
  try {
    return await request.json() as unknown;
  } catch {
    throw new RouteError(400, "Invalid JSON request.");
  }
}

// Keep private search terms out of URLs and request logs.
export async function POST(request: Request) {
  try {
    const userId = await requireUserId();
    return NextResponse.json(pageActivityNotes(userId, await jsonInput(request), db), { headers: NO_STORE_HEADERS });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

async function change(request: Request, method: "PATCH" | "DELETE") {
  try {
    const userId = await requireUserId();
    changeActivityNote(userId, method, await jsonInput(request), db);
    return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

export async function PATCH(request: Request) {
  return change(request, "PATCH");
}

export async function DELETE(request: Request) {
  return change(request, "DELETE");
}
