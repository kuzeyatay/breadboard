import { NextResponse } from "next/server";
import { requireUserId } from "@/lib/server-auth";
import { apiErrorResponse, readJsonBody } from "@/lib/hermes/route-helpers.ts";
import { runInitiativePass } from "@/lib/initiative/engine.ts";
import { getInitiativeStore } from "@/lib/initiative/instance.ts";
import { initiativeDeps } from "@/lib/initiative/runtime.ts";
import { getTelegramStore } from "@/lib/telegram/instance.ts";
import { invalidateRecommendations } from "@/lib/recommendations/service.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Owners with a "Look now" pass in flight in this process. */
const looking = new Set<number>();

/** What the Settings panel shows about Breadboard writing first. */
function view(userId: number) {
  const store = getInitiativeStore();
  return {
    settings: store.settings(userId),
    // What it sent, or in practice would have sent, newest first.
    recent: store.listFindings(userId, 12)
      .filter((finding) => finding.messageText)
      .map((finding) => ({
        id: finding.id,
        status: finding.status,
        message: finding.messageText,
        createdAt: finding.createdAt,
        sentAt: finding.sentAt,
        feedback: finding.feedback,
      })),
    watching: store.listItems(userId, "open").slice(0, 20).map((item) => ({
      key: item.key,
      title: item.title,
    })),
    lastRun: store.recentRuns(userId, 1)[0] ?? null,
    looking: looking.has(userId),
  };
}

export async function GET() {
  try {
    const userId = await requireUserId();
    getTelegramStore().requireOwner(userId);
    return NextResponse.json(view(userId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Delivery preferences are read again on every pass. */
export async function PATCH(request: Request) {
  try {
    const userId = await requireUserId();
    getTelegramStore().requireOwner(userId);
    const body = await readJsonBody(request);
    const store = getInitiativeStore();
    store.updateSettings(userId, {
      mode: body.mode,
      quietStart: body.quietStart,
      quietEnd: body.quietEnd,
      sources: body.sources,
      morningBrief: body.morningBrief,
      briefOnActivity: body.briefOnActivity,
      callFirst: body.callFirst,
    });
    if (body.sources) invalidateRecommendations(userId);
    if (typeof body.stopWatching === "string" && body.stopWatching) {
      store.setItemStatus(userId, body.stopWatching, "closed", Date.now());
    }
    return NextResponse.json(view(userId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/**
 * "Look now": one pass, started at the owner's request, that finds and
 * records but never texts them, whatever the mode. It researches for minutes,
 * so it runs after the response; the panel polls until it is done and shows
 * what it would have sent.
 */
export async function POST(request: Request) {
  try {
    const userId = await requireUserId();
    getTelegramStore().requireOwner(userId);
    const body = await readJsonBody(request);
    if (body.action !== "look") {
      return NextResponse.json({ error: "Unknown action." }, { status: 400 });
    }
    if (!looking.has(userId)) {
      looking.add(userId);
      void runInitiativePass(userId, initiativeDeps(), { dryRun: true, force: true })
        .catch((cause) => {
          console.error("[initiative] look now failed", cause);
        })
        .finally(() => {
          looking.delete(userId);
        });
    }
    return NextResponse.json(view(userId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}
