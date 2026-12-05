import { NextResponse } from "next/server";
import { requireUserId, RouteError } from "@/lib/server-auth";
import {
  humanizerDevice,
  humanizerMode,
  humanizerModel,
  humanizerRevision,
} from "@/lib/humanizer/config.ts";
import { humanizerHealth } from "@/lib/humanizer/service.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Report service and detector availability without starting either. */
export async function GET() {
  try {
    await requireUserId();
  } catch (error) {
    if (error instanceof RouteError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }

  const mode = humanizerMode();
  const health = await humanizerHealth();

  const state =
    mode === "disabled"
      ? "disabled"
      : health.status === "unreachable"
        ? "unavailable"
        : health.status === "degraded"
          ? "error"
          : "ready";

  return NextResponse.json(
    {
      state,
      mode,
      expectedModel: humanizerModel(),
      expectedRevision: humanizerRevision(),
      requestedDevice: humanizerDevice(),
      model: {
        id: health.modelId,
        revision: health.modelRevision,
        installed: health.modelInstalled,
        loaded: health.modelLoaded,
        state: health.modelState,
      },
      runtime: {
        device: health.device,
        dtype: health.dtype,
        busy: health.busy,
      },
      summary:
        state === "ready"
          ? health.modelInstalled
            ? "Local writing checks and the AI-text detector are available."
            : "Local writing checks are available. The AI-text detector downloads on first use."
          : state === "disabled"
            ? "Local writing checks are turned off."
            : state === "error"
              ? health.detail || "The local AI-text detector could not load."
              : "The local writing checks service is not running.",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
