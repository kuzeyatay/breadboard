import { NextResponse } from "next/server";

import { readNotchAgentActivity } from "@/lib/notch-agent-activity";
import { requireUserId, RouteError, routeErrorResponse } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, max-age=0, must-revalidate",
  Pragma: "no-cache",
  Expires: "0",
};

type ActivityRead = ReturnType<typeof readNotchAgentActivity>;
const reads = new Map<number, { expires: number; value: ActivityRead }>();

function activity(userId: number) {
  const now = Date.now();
  const cached = reads.get(userId);
  if (cached && cached.expires > now) return cached.value;
  const entry = { expires: Infinity, value: readNotchAgentActivity({ now }) };
  if (reads.size >= 8) reads.delete(reads.keys().next().value!);
  reads.set(userId, entry);
  const forget = () => { if (reads.get(userId) === entry) reads.delete(userId); };
  entry.value.then(() => {
    entry.expires = Date.now() + 1_500;
    setTimeout(forget, 1_500).unref();
  }, forget);
  return entry.value;
}

export async function GET() {
  try {
    const userId = await requireUserId();
    return NextResponse.json(await activity(userId), { headers: NO_STORE_HEADERS });
  } catch (error) {
    if (error instanceof RouteError) return routeErrorResponse(error);
    return NextResponse.json(
      { captured_at: new Date().toISOString(), providers: {} },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
