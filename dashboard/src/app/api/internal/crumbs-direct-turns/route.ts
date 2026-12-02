import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A signal from the organization listener: start any pending direct-message
 * turns for accounts signed in to Crumbs. Callers cannot choose a user, peer or message. */
export async function POST(request: Request) {
  const configured = process.env.BREADBOARD_HERMES_TOOL_SECRET?.trim() || process.env.HERMES_TOOL_SECRET?.trim();
  if (!configured) return new NextResponse(null, { status: 404 });
  const header = request.headers.get("authorization") ?? "";
  const supplied = Buffer.from(header.startsWith("Bearer ") ? header.slice(7).trim() : "");
  const expected = Buffer.from(configured);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return new NextResponse(null, { status: 401 });
  }
  if (new URL(request.url).search || request.headers.get("content-length") !== "0" || request.headers.has("transfer-encoding")) {
    return new NextResponse(null, { status: 400 });
  }
  const [{ default: db }, { kickDirectTurns }] = await Promise.all([
    import("@/lib/db.ts"), import("@/lib/crumbs/direct-turns.ts"),
  ]);
  for (const { user_id: userId } of db.prepare("SELECT user_id FROM crumbs_accounts WHERE needs_sign_in=0").all() as Array<{ user_id: number }>) {
    kickDirectTurns(userId);
  }
  return NextResponse.json({ accepted: true }, { status: 202, headers: { "Cache-Control": "no-store" } });
}
