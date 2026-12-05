import { NextResponse } from "next/server";
import { requireUserId, routeErrorResponse, RouteError } from "@/lib/server-auth";
import { getSpeechSettings } from "@/lib/speech/settings";
import { transcribeElevenLabsAudio } from "@/lib/speech/elevenlabs";
import { transcribeWebAudio } from "@/lib/speech/web-speech";
import { voiceboxFetch, voiceboxResponseError } from "@/lib/speech/voicebox-client";
import { readVoiceboxBody, requireVoiceboxTranscript } from "@/lib/speech/voicebox-response";
import { readSpeechUpload, SPEECH_MULTIPART_OVERHEAD_BYTES } from "@/lib/speech/upload-body";

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export async function POST(request: Request) {
  try {
    const userId = await requireUserId();
    const settings = getSpeechSettings(userId);
    if (!settings.enabled) throw new RouteError(409, "Speech is turned off in Intelligence → Settings → Speech.");
    const tooLarge = "Dictation recordings may be at most 25 MB.";
    const incoming = await readSpeechUpload(request, MAX_AUDIO_BYTES + SPEECH_MULTIPART_OVERHEAD_BYTES,
      tooLarge, body => body.formData());
    const file = incoming.get("file");
    if (!(file instanceof File) || file.size === 0) throw new RouteError(400, "No microphone recording was received.");
    if (file.size > MAX_AUDIO_BYTES) throw new RouteError(413, tooLarge);

    if (settings.speechProvider === "chatgpt") {
      throw new RouteError(409, "Subscription dictation requires the browser audio connection. Reload Breadboard and try again.");
    }

    if (settings.speechProvider === "elevenlabs") {
      return NextResponse.json(await transcribeElevenLabsAudio(userId, file, file.name || "dictation.webm", settings.transcriptionLanguage, request.signal));
    }
    if (settings.speechProvider === "openaiweb") {
      return NextResponse.json(await transcribeWebAudio(userId, file, file.name || "dictation.webm", settings.transcriptionLanguage, request.signal));
    }
    const outgoing = new FormData();
    outgoing.set("file", file, file.name || "dictation.webm");
    outgoing.set("model", settings.transcriptionModel);
    if (settings.transcriptionLanguage) outgoing.set("language", settings.transcriptionLanguage);
    const response = await voiceboxFetch(
      "/transcribe",
      { method: "POST", body: outgoing, signal: request.signal },
      10 * 60_000,
    );
    const body = await readVoiceboxBody(response);
    // A model download is accepted work, but it is not a transcription yet.
    // Preserve Voicebox's 202 so the composer can wait and retry the same WAV.
    if (response.status === 202) {
      return NextResponse.json(
        {
          error: voiceboxResponseError(body, "Voicebox is preparing the local transcription model."),
          downloading: true,
        },
        { status: 202 },
      );
    }
    if (!response.ok) {
      const message = voiceboxResponseError(body, "Voicebox could not transcribe this recording.");
      return NextResponse.json(
        { error: message },
        { status: response.status },
      );
    }
    return NextResponse.json(requireVoiceboxTranscript(body));
  } catch (error) {
    return routeErrorResponse(error);
  }
}
