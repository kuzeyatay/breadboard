import { fileError, fileJson, readFileJson } from "@/lib/garden-files/server.ts";
import { openChatDocumentInSpaces } from "@/lib/spaces/chat-attachment-import.ts";
import { requireUserId } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST { name }: the Spaces file for an attached Word, Excel, PowerPoint or OpenDocument
 * file, copied into Spaces the first time it is opened, so it opens in Breadboard's editor
 * and its edits are kept there.
 */
export async function POST(request: Request, { params }: { params: Promise<{ blobId: string }> }) {
  try {
    const userId = await requireUserId();
    const { blobId } = await params;
    const body = await readFileJson(request);
    const name = typeof body.name === "string" ? body.name : "";
    return fileJson({ file: await openChatDocumentInSpaces(userId, blobId, name) });
  } catch (error) { return fileError(error); }
}
