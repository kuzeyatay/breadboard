import { pollRunEvents } from "@/lib/poll-run-events.ts";
import { NextResponse } from "next/server";
import { requireUserId, RouteError } from "@/lib/server-auth";
import {
  getFormsmithEventsSince,
  isFormsmithTerminal,
} from "@/lib/shaper/run-manager.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const userId = await requireUserId();
    const { runId } = await params;
    const url = new URL(request.url);
    const since = Number(request.headers.get("last-event-id") ?? url.searchParams.get("since") ?? 0) || 0;
    if (!(request.headers.get("accept") ?? "").includes("text/event-stream")) {
      return NextResponse.json({ ok: true, events: getFormsmithEventsSince(userId, runId, since) });
    }
    const stream = pollRunEvents(request.signal, since,
      cursor => getFormsmithEventsSince(userId, runId, cursor),
      () => isFormsmithTerminal(userId, runId),
    );
    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  } catch (error) {
    if (error instanceof RouteError) {
      return NextResponse.json({ ok: false, error: error.message }, { status: error.status });
    }
    const status = error instanceof Error && error.message === "run_not_found" ? 404 : 500;
    return NextResponse.json({ ok: false, error: status === 404 ? "run_not_found" : "internal_error" }, { status });
  }
}
