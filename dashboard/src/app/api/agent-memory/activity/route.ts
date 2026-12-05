import { NextResponse } from "next/server";
import {
  activityMemoryAllowed,
  clearActivityMemory,
  clock,
  recentActivityDigests,
  recentActivitySegments,
  SHORT_TERM_HOURS,
  syncActivityMemory,
} from "@/lib/recall/activity-memory";
import db from "@/lib/db";
import { requireUserId, routeErrorResponse } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store, no-cache, max-age=0, must-revalidate" };
const sql = (date: Date) => date.toISOString().slice(0, 19).replace("T", " ");

/**
 * Settings → Memory: the two kinds of screen memory. Short-term is the last
 * hours of what was on screen (window, time, and what the background model
 * said the user was doing); long-term is what day-old activity was
 * consolidated into.
 */
export async function GET() {
  try {
    const userId = await requireUserId();
    const allowed = activityMemoryAllowed(userId);
    if (allowed) syncActivityMemory(userId);
    const now = new Date();
    const since = new Date(now.getTime() - SHORT_TERM_HOURS * 3_600_000);
    const segments = allowed ? recentActivitySegments(userId, db, SHORT_TERM_HOURS, now) : [];
    const digests = allowed ? recentActivityDigests(userId, db, sql(since).slice(0, 13) + ":00:00", sql(now)) : [];
    const notes = (() => {
      try {
        return db.prepare("SELECT id, day, content FROM activity_memory_notes WHERE user_id = ? ORDER BY day DESC, id LIMIT 120")
          .all(userId) as Array<{ id: number; day: string; content: string }>;
      } catch {
        return [];
      }
    })();
    return NextResponse.json({
      allowed,
      shortTermHours: SHORT_TERM_HOURS,
      shortTerm: {
        timeline: segments.slice(-30).map((segment) => ({
          from: clock(segment.startedAt),
          to: clock(segment.endedAt),
          app: segment.app,
          window: segment.window,
        })),
        digest: digests.flatMap((digest) => digest.summary.split("\n")).filter(Boolean),
      },
      longTerm: notes,
    }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

export async function DELETE() {
  try {
    const userId = await requireUserId();
    clearActivityMemory(userId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return routeErrorResponse(error);
  }
}
