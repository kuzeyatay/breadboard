import { RouteError } from "@/lib/server-auth";

export async function readVoiceboxBody(response: Response): Promise<unknown> {
  if (!response.body) return null;
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof RouteError) throw error;
    if (!response.ok || response.status === 202 || response.headers.get("content-length") === "0") return null;
    throw new RouteError(502, "Voicebox returned an unreadable JSON response.");
  }
}

export function requireVoiceboxTranscript(body: unknown): { text: string } {
  if (!body || typeof body !== "object" || !("text" in body) || typeof body.text !== "string") {
    throw new RouteError(502, "Voicebox returned an incomplete transcription. Please retry the recording.");
  }
  return body as { text: string };
}
