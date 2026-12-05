import { NextResponse } from "next/server";
import { z } from "zod";
import { requireUserId, routeErrorResponse } from "@/lib/server-auth";
import { getSpeechSettings } from "@/lib/speech/settings";
import { subscriptionStatus } from "@/lib/speech/subscription-server";
import { elevenLabsCredentialStatus } from "@/lib/speech/elevenlabs-credentials";
import { webSpeechStatus } from "@/lib/speech/web-speech";
import {
  voiceboxObservationJson,
  voiceboxStartupStatus,
} from "@/lib/speech/voicebox-client";

export const dynamic = "force-dynamic";

const healthSchema = z.looseObject({
  status: z.literal("healthy"), model_loaded: z.boolean(), gpu_available: z.boolean(),
  gpu_type: z.string().nullish(), backend_variant: z.string().nullish(),
});
const profileSchema = z.looseObject({
  id: z.string(), name: z.string(), language: z.string(), description: z.string().nullish(),
  voice_type: z.string().default("cloned"), sample_count: z.number().default(0),
  preset_engine: z.string().nullish(), preset_voice_id: z.string().nullish(), default_engine: z.string().nullish(),
});
const modelSchema = z.looseObject({
  model_name: z.string(), display_name: z.string(), downloaded: z.boolean(),
  downloading: z.boolean().default(false), loaded: z.boolean().default(false), size_mb: z.number().nullish(),
});
const presetSchema = z.looseObject({
  voice_id: z.string(), name: z.string(), gender: z.string().nullish(), language: z.string().nullish(),
});

function inventory<T>(value: unknown, schema: z.ZodType<T>): T[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const result = schema.safeParse(entry);
    return result.success ? [result.data] : [];
  });
}

export async function GET() {
  try {
    const userId = await requireUserId();
    const settings = getSpeechSettings(userId);
    if (settings.speechProvider === "elevenlabs") {
      const elevenlabs = elevenLabsCredentialStatus(userId);
      return NextResponse.json({
        available: elevenlabs.configured, elevenlabs, settings, health: null, startup: null,
        profiles: [], models: [], presets: { kokoro: [], qwen_custom_voice: [] },
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (settings.speechProvider === "openaiweb") {
      const web = await webSpeechStatus(userId);
      return NextResponse.json({
        available: web.configured, web, settings, health: null, startup: null,
        profiles: [], models: [], presets: { kokoro: [], qwen_custom_voice: [] },
      }, { headers: { "Cache-Control": "no-store" } });
    }
    if (settings.speechProvider === "chatgpt") {
      const cloud = await subscriptionStatus(userId);
      return NextResponse.json({
        available: cloud.configured, cloud, settings, health: null, startup: null,
        profiles: [], models: [], presets: { kokoro: [], qwen_custom_voice: [] },
      }, { headers: { "Cache-Control": "no-store" } });
    }
    // Local status must not wait for an unrelated cloud connection timeout.
    const cloud = { configured: false, source: 'subscription' as const };
    try {
      const health = healthSchema.safeParse(await voiceboxObservationJson("/health"));
      if (!health.success) throw new Error("Voicebox did not report a healthy speech service.");
      const [profiles, models, kokoro, qwen] = await Promise.all([
        voiceboxObservationJson<unknown[]>("/profiles"),
        voiceboxObservationJson<{ models: unknown[] }>("/models/status").catch(() => ({ models: [] })),
        voiceboxObservationJson<{ voices: unknown[] }>("/profiles/presets/kokoro").catch(() => ({ voices: [] })),
        voiceboxObservationJson<{ voices: unknown[] }>("/profiles/presets/qwen_custom_voice").catch(() => ({ voices: [] })),
      ]);
      return NextResponse.json({
        available: true,
        cloud,
        health: health.data,
        profiles: inventory(profiles, profileSchema),
        models: inventory(models?.models, modelSchema),
        presets: { kokoro: inventory(kokoro?.voices, presetSchema), qwen_custom_voice: inventory(qwen?.voices, presetSchema) },
        settings,
        startup: voiceboxStartupStatus(),
      });
    } catch (error) {
      return NextResponse.json({
        available: false,
        cloud,
        error: error instanceof Error ? error.message : "Voicebox is unavailable.",
        health: null,
        profiles: [],
        models: [],
        presets: { kokoro: [], qwen_custom_voice: [] },
        settings,
        startup: voiceboxStartupStatus(),
      });
    }
  } catch (error) {
    return routeErrorResponse(error);
  }
}
