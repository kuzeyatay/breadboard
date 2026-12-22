import { randomUUID } from "node:crypto";
import { getServerSession } from "next-auth/next";
import { NextResponse } from "next/server";
import { authOptions } from "@/lib/auth-options";
import { DECISIONS_MODEL, DEFAULT_MODEL, normalizeAssistantModelId } from "@/lib/ai-models";
import {
  ASSISTANT_REASONING_EFFORTS,
  DEFAULT_ASSISTANT_REASONING_EFFORT,
  type AssistantReasoningEffort,
} from "@/lib/assistant-reasoning";
import {
  getHermesUserSettings,
  setHermesUserSettings,
} from "@/lib/hermes/runtime-store";
import { pickComposerSwitches } from "@/lib/hermes/composer-switches";
import { providerErrorResponseInit, setFallbackModel } from "@/lib/chatmock-providers";
import { corsHeaders } from "@/lib/hermes/quartz-support";
import {
  ApiError,
  apiErrorResponse,
  readJsonBody,
} from "@/lib/hermes/route-helpers";

export const dynamic = "force-dynamic";

// Each dashboard process serves one Breadboard launch. All of its chat tabs
// start with the same pair, even if Settings is edited before a tab opens.
// `launch` lets the browser tell a new launch from a reload: the desktop
// usually gets its preferred port back, so the origin's storage - and the last
// launch's chat pick in it - outlives a restart unless it is told to let go.
type ChatStartup = { model: string; reasoningEffort: AssistantReasoningEffort; launch: string };
const LAUNCH_ID = randomUUID();
const chatStartupByUser = new Map<number, ChatStartup>();

function chatStartup(userId: number, settings: ReturnType<typeof getHermesUserSettings>): ChatStartup {
  const existing = chatStartupByUser.get(userId);
  if (existing) return existing;
  const selection = { model: settings.defaultModel, reasoningEffort: settings.reasoningEffort, launch: LAUNCH_ID };
  chatStartupByUser.set(userId, selection);
  return selection;
}

async function optionalUserId(): Promise<number | null> {
  const session = await getServerSession(authOptions);
  const id = Number((session?.user as { id?: string } | undefined)?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function defaults() {
  return {
    model: DEFAULT_MODEL,
    chatStartup: { model: DEFAULT_MODEL, reasoningEffort: DEFAULT_ASSISTANT_REASONING_EFFORT, launch: LAUNCH_ID },
    fallbackModel: DEFAULT_MODEL,
    reasoningEffort: DEFAULT_ASSISTANT_REASONING_EFFORT,
    reasoningEffortByModel: {} as Record<string, string>,
    userPreference: false,
    humanizerAuto: false,
    switches: {} as Record<string, boolean>,
  };
}

function payload(userId: number | null) {
  if (userId === null) return defaults();
  const settings = getHermesUserSettings(userId);
  return {
    model: settings.defaultModel,
    chatStartup: chatStartup(userId, settings),
    fallbackModel: settings.fallbackModel,
    reasoningEffort: settings.reasoningEffort,
    // The picker needs the whole map, not just the active pair, so selecting a
    // model can restore its own effort without a round trip.
    reasoningEffortByModel: settings.reasoningEffortByModel,
    // False while the built-in default (Medium) applies.
    reasoningEffortChosen: settings.reasoningEffortChosen,
    userPreference: settings.intelligencePreferenceSet,
    // "Rewrite naturally" as a standing preference. The browser switch is the
    // control, but the server needs it too: an artifact and a garden note are
    // written server-side, where no localStorage exists.
    humanizerAuto: settings.humanizerAuto,
    // Browser switches, including the profile's automatic-theme and location
    // consent controls. Their stores hydrate from this on load, since their
    // localStorage copy belongs to an origin the desktop changes on every
    // launch.
    switches: settings.composerSwitches,
  };
}

export async function OPTIONS(request: Request) {
  return new Response(null, {
    status: 204,
    headers: corsHeaders(request.headers.get("origin")),
  });
}

export async function GET(request: Request) {
  const cors = corsHeaders(request.headers.get("origin"));
  try {
    return NextResponse.json(payload(await optionalUserId()), { headers: cors });
  } catch (error) {
    const response = apiErrorResponse(error);
    for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
    return response;
  }
}

export async function PATCH(request: Request) {
  const cors = corsHeaders(request.headers.get("origin"));
  try {
    const userId = await optionalUserId();
    if (userId === null) throw new ApiError(401, "authentication_required", "Sign in to save this preference.");
    const body = await readJsonBody(request);
    const model = body.model === undefined ? undefined : normalizeAssistantModelId(body.model);
    const fallbackModel = body.fallbackModel === undefined ? undefined : normalizeAssistantModelId(body.fallbackModel);
    if (model === null || (model && ["default", "chat", "auto"].includes(model.toLowerCase()))) {
      throw new ApiError(400, "invalid_model", "Choose a supported assistant model.");
    }
    if (fallbackModel === null || (fallbackModel && ["default", "chat", "auto", DECISIONS_MODEL].includes(fallbackModel.toLowerCase()))) {
      throw new ApiError(400, "invalid_fallback_model", "Choose a supported fallback model.");
    }
    const reasoningEffort = body.reasoningEffort === undefined
      ? undefined
      : body.reasoningEffort as AssistantReasoningEffort;
    if (
      reasoningEffort !== undefined &&
      !ASSISTANT_REASONING_EFFORTS.includes(reasoningEffort)
    ) {
      throw new ApiError(400, "invalid_reasoning_effort", "Choose a supported intelligence level.");
    }
    const humanizerAuto =
      body.humanizerAuto === undefined ? undefined : body.humanizerAuto === true;
    const switches =
      body.switches === undefined ? undefined : pickComposerSwitches(body.switches);
    if (switches === null) {
      throw new ApiError(
        400,
        "invalid_switches",
        "switches must map known preference switches to booleans.",
      );
    }
    if (
      model === undefined &&
      fallbackModel === undefined &&
      reasoningEffort === undefined &&
      humanizerAuto === undefined &&
      switches === undefined
    ) {
      throw new ApiError(400, "preference_required", "A model or intelligence level is required.");
    }
    // Only the fallback governs gateway recovery and background generation.
    // Startup preferences must not change routing for already running work.
    if (fallbackModel !== undefined) {
      try {
        await setFallbackModel(request, fallbackModel);
      } catch (error) {
        const { status, message } = providerErrorResponseInit(error);
        throw new ApiError(status, "model_unavailable", message);
      }
    }
    if (model !== undefined || reasoningEffort !== undefined) chatStartup(userId, getHermesUserSettings(userId));
    setHermesUserSettings(userId, {
      ...(model !== undefined ? { defaultModel: model } : {}),
      ...(fallbackModel !== undefined ? { fallbackModel } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      // Sent on its own by the "Rewrite naturally" switch, which is not an
      // intelligence preference and must not mark one as set.
      ...(humanizerAuto !== undefined ? { humanizerAuto } : {}),
      // Sent alone by a switch store's write-through; not an intelligence
      // preference either.
      ...(switches !== undefined ? { composerSwitches: switches } : {}),
    });
    return NextResponse.json(payload(userId), { headers: cors });
  } catch (error) {
    const response = apiErrorResponse(error);
    for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
    return response;
  }
}
