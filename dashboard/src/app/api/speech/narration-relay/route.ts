import { requireUserId, routeErrorResponse, RouteError } from "@/lib/server-auth";
import { requireVoiceOrigin } from "@/lib/speech/subscription-server";
import { readSpeechUpload } from "@/lib/speech/upload-body";
import {
  claimNarrationJob,
  completeNarrationJob,
  NARRATION_RELAY_MAX_AUDIO_BYTES,
} from "@/lib/speech/narration-relay";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };
const JOB_ID = /^[0-9a-f-]{36}$/;

/**
 * The voice window's side of agent narration in the ChatGPT voice.
 *
 * `GET ?wait=25` long-polls for the next script (`{ job: { id, text } | null }`).
 * `POST ?id=<job>` answers it: an `audio/wav` body, or JSON `{ error }`.
 * See `lib/speech/narration-relay.ts`.
 */
export async function GET(request: Request) {
  try {
    const userId = await requireUserId();
    requireVoiceOrigin(request);
    const wait = Number(new URL(request.url).searchParams.get("wait") ?? "0");
    const job = await claimNarrationJob(userId, Number.isFinite(wait) ? wait : 0, request.signal);
    return Response.json({ job }, { headers: NO_STORE });
  } catch (error) {
    return routeErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const userId = await requireUserId();
    requireVoiceOrigin(request);
    const id = new URL(request.url).searchParams.get("id") ?? "";
    if (!JOB_ID.test(id)) throw new RouteError(400, "A narration job id is required.");
    let result: { audio: Uint8Array } | { error: string };
    if (request.headers.get("content-type")?.split(";")[0] === "audio/wav") {
      const bytes = await readSpeechUpload(request, NARRATION_RELAY_MAX_AUDIO_BYTES,
        "The narration audio is too large.", body => body.arrayBuffer());
      const audio = new Uint8Array(bytes);
      if (!audio.byteLength) throw new RouteError(400, "No audio was supplied.");
      result = { audio };
    } else {
      const text = await readSpeechUpload(request, 64 * 1024,
        "The narration error message is too large.", body => body.text());
      let body: { error?: unknown } | null = null;
      try { body = JSON.parse(text); } catch { /* An empty failure response uses the default message. */ }
      const message = typeof body?.error === "string" ? body.error.trim().slice(0, 500) : "";
      result = { error: message || "The ChatGPT voice could not read the narration." };
    }
    return Response.json({ accepted: completeNarrationJob(userId, id, result) }, { headers: NO_STORE });
  } catch (error) {
    return routeErrorResponse(error);
  }
}
