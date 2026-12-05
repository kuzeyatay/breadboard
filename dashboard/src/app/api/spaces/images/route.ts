import sharp from "sharp";
import { resolveChatmockBaseUrl } from "@/lib/chatmock-server";
import { ComfyUiError } from "@/lib/comfyui/client.ts";
import { renderComfyUiImage } from "@/lib/comfyui/service.ts";
import { fileError, fileJson, readFileJson } from "@/lib/garden-files/server.ts";
import { ArtifactImageServiceError, generateArtifactImage } from "@/lib/hermes/artifact-image-service.ts";
import { requireUserId } from "@/lib/server-auth";
import { ownedGardenScope, saveToSpaces } from "@/lib/spaces/garden-save.ts";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const userId = await requireUserId();
    const body = await readFileJson(request);
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt || prompt.length > 4000) return fileJson({ error: "Describe the image in 1 to 4,000 characters." }, 400);
    if (typeof body.gardenId !== "string" || !body.gardenId) return fileJson({ error: "Choose where to save the image." }, 400);
    if (body.generator !== "basic" && body.generator !== "comfyui") return fileJson({ error: "Choose an image generator." }, 400);

    ownedGardenScope(userId, body.gardenId);
    const { signal } = request;
    signal.throwIfAborted();
    const { buffer } = body.generator === "comfyui"
      ? await renderComfyUiImage({ prompt }, { signal })
      : await generateArtifactImage({ userId, baseURL: resolveChatmockBaseUrl(request).baseURL, prompt, signal });
    signal.throwIfAborted();
    const image = await sharp(buffer).metadata().catch(() => null);
    const extension = image?.format === "jpeg" ? "jpg" : image?.format;
    if (extension !== "png" && extension !== "jpg" && extension !== "webp") {
      return fileJson({ error: "The generator returned an unreadable image. Try generating it again." }, 502);
    }
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : prompt.split(/\s+/).slice(0, 6).join(" ");
    const file = await saveToSpaces(userId, { gardenId: body.gardenId, title, extension }, new Blob([buffer as BlobPart]).stream(), signal);
    return fileJson({ file }, 201);
  } catch (error) {
    if (request.signal.aborted) return fileJson({ error: "Image generation was cancelled." }, 499);
    if (error instanceof ArtifactImageServiceError || error instanceof ComfyUiError) {
      return fileJson({ error: error.message, code: error.code }, error.status);
    }
    return fileError(error);
  }
}
