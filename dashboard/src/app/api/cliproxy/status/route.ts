import { NextResponse } from "next/server";
import { readClaudeSubscriptionStatus, readStatus } from "@/lib/cliproxy/management";
import { forgetClaudeCodeStatus } from "@/lib/claude-code";
import { runtimeAuthorityErrorResponse } from "@/lib/runtime-v2/authority-errors.ts";
import { requireUserId, routeErrorResponse } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

/**
 * Aggregate subscription state from Claude Code and the local proxy: which
 * backends are available, which accounts are signed in, and their models.
 */
export async function GET(request: Request) {
  try {
    const userId = await requireUserId();
    const query = new URL(request.url).searchParams;
    if (query.get("refresh") === "1") forgetClaudeCodeStatus(userId);
    const read = query.get("provider") === "claude" ? readClaudeSubscriptionStatus : readStatus;
    return NextResponse.json(await read(userId, request.signal), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const runtimeResponse = runtimeAuthorityErrorResponse(error);
    if (runtimeResponse) return runtimeResponse;
    return routeErrorResponse(error);
  }
}
