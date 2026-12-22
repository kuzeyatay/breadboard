// Tells the upload UI whether "Parse using VLM" can be offered right now, and
// what to say when it cannot. Probe only — it never starts the model server, so
// opening the upload panel does not trigger a multi-gigabyte download.

import { NextResponse } from "next/server";

import { vlmOcrAvailability } from "@/lib/vlm-ocr/availability";
import { requireUserId, routeErrorResponse } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await requireUserId();
    const { status, service, weightsMissing, runtimeCanColdStart, available } = await vlmOcrAvailability();

    return NextResponse.json({
      enabled: status.enabled,
      available,
      running: status.ok,
      managed: status.managed,
      autoStart: status.autoStart && runtimeCanColdStart,
      serviceState: weightsMissing ? "installation-unavailable" : service?.state ?? (status.ok ? "ready" : null),
      baseUrl: status.baseUrl,
      source: status.source,
      models: status.models,
      detail: status.detail,
    });
  } catch (err) {
    return routeErrorResponse(err);
  }
}
