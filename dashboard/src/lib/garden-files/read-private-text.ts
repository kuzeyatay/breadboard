import type { gardenFileContext } from "./server.ts";
import { GardenFileError } from "./store.ts";
import { gardenFilePreview } from "./preview.ts";
import { inSpacesFolder } from "../office/types.ts";

export async function readPrivateText(gardenId: string, id: string, request: Request,
                                      resolveContext: typeof gardenFileContext) {
  const owner = Number(request.headers.get("x-breadboard-read-owner"));
  async function authorized() {
    // All reads, including metadata-only hits, use the session's current
    // ownership. The client header only detects a changed account.
    const { store, scope } = await resolveContext(gardenId, true);
    if (scope.gardenId !== gardenId || !Number.isSafeInteger(owner) || owner <= 0 ||
        scope.ownerId !== owner || scope.userId !== owner)
      throw new GardenFileError(403, "file_owner_changed", "Sign in again to open this file.");
    const file = store.get(scope, id);
    return { store, scope, file };
  }
  const { store, scope, file } = await authorized();
  if (file.kind !== "file" || file.visibility !== "private" || file.capabilities.viewer !== "text" ||
      inSpacesFolder(file.folder) || file.size > 256 * 1024) return { file };
  if (request.headers.get("x-breadboard-read-version") === file.revision + "/" + file.version)
    return { file, reading: { owner, unchanged: true } };
  const preview = await gardenFilePreview(store, scope, id).catch(error => {
    // Let the regular viewer offer Download and Retry for unsupported text.
    if (error instanceof GardenFileError && (error.code === "file_not_text" || error.code === "file_text_encoding"))
      return null;
    throw error;
  });
  const latest = await authorized();
  if (latest.scope.clusterId !== scope.clusterId || latest.file.revision !== file.revision ||
      latest.file.version !== file.version || latest.file.visibility !== "private")
    throw new GardenFileError(409, "file_changed", "This file changed. Open it again.");
  if (preview?.kind !== "text" || typeof preview.text !== "string" || preview.truncated) return { file };
  return { file, reading: { owner, text: preview.text } };
}
