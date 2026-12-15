import { NextResponse } from "next/server";
import db from "@/lib/db";
import { requireUserId, routeErrorResponse } from "@/lib/server-auth";
import { normalizeGenerativeUiResources } from "@/lib/generative-ui/contracts";
import { COMPANION_WAIT_MS } from "@/lib/generative-ui/turn-flow";
import { parseChatTimestamp } from "@/lib/chat-time-separators";
import { ensureGadgetRendered, interactiveProgress } from "@/lib/generative-ui/interactive-answers";
import { getArtifactById, presentArtifact } from "@/lib/hermes/artifact-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Where an answer's interactive companion is: still being decided, streaming
 * (with the program so far), ready (with its resource), or not coming.
 */
export async function GET(request: Request) {
  let userId: number;
  try {
    userId = await requireUserId();
  } catch (error) {
    return routeErrorResponse(error);
  }
  const url = new URL(request.url);
  const publicId = url.searchParams.get("conversation") ?? "";
  const clientMessageId = url.searchParams.get("message") ?? "";
  if (!publicId || !clientMessageId || clientMessageId.length > 200) {
    return NextResponse.json({ error: "conversation and message are required" }, { status: 400 });
  }
  // Garden chats address their conversation by the legacy chat session id
  // (?chat=1121), Terminal chats by the public id; both must be followed or
  // a Garden turn's companion is never seen while it is being built.
  const conversation = (db.prepare(
    "SELECT id FROM conversations WHERE public_id = ? AND user_id = ?",
  ).get(publicId, userId) ?? (/^\d+$/.test(publicId)
    ? db.prepare(`
        SELECT c.id FROM chat_sessions s JOIN conversations c ON c.id = s.conversation_id
        WHERE s.id = ? AND s.user_id = ? AND c.user_id = ?
      `).get(Number(publicId), userId, userId)
    : undefined)) as { id: number } | undefined;
  if (!conversation) return NextResponse.json({ status: "unknown" });

  const message = db.prepare(`
    SELECT metadata, updated_at FROM conversation_message_reads
    WHERE conversation_id = ? AND client_message_id = ? AND role = 'assistant'
  `).get(conversation.id, clientMessageId) as { metadata: string | null; updated_at: string } | undefined;
  let metadata: Record<string, unknown> = {};
  try {
    metadata = message?.metadata ? JSON.parse(message.metadata) : {};
  } catch {
    metadata = {};
  }
  const stored = metadata.interactiveAnswer as { status?: string; kind?: string; resourceId?: string; artifactId?: string } | undefined;
  const live = interactiveProgress(conversation.id, clientMessageId);
  // The text commit can precede the scheduler import, and other workers have
  // their own progress map. Use the durable phase until its deadline.
  const interrupted = !live && (stored?.status === "routing" || stored?.status === "waiting" || stored?.status === "generating")
    && Date.now() - (parseChatTimestamp(message?.updated_at) ?? 0) >= COMPANION_WAIT_MS;
  const status = live?.status ?? (interrupted ? "failed" : stored?.status) ?? "unknown";
  const kind = live?.kind ?? stored?.kind;
  const resourceId = live?.resourceId ?? stored?.resourceId;
  const resource = resourceId
    ? normalizeGenerativeUiResources(metadata.uiResources).find((item) => item.id === resourceId)
    : undefined;
  const artifactId = live?.artifactId ?? stored?.artifactId;
  if (status === "ready" && artifactId) {
    try {
      await ensureGadgetRendered(artifactId);
    } catch (error) {
      console.error("[interactive-answers] gadget render failed", error);
    }
  }
  const artifactRow = status === "ready" && artifactId ? getArtifactById(artifactId) : null;
  const artifact = artifactRow && artifactRow.conversation_id === conversation.id && artifactRow.user_id === userId
    ? presentArtifact(artifactRow)
    : undefined;
  return NextResponse.json(
    {
      status,
      ...(kind ? { kind } : {}),
      ...(status === "generating" && live?.partial ? { partial: live.partial } : {}),
      ...(resource ? { resource } : {}),
      ...(artifactId ? { artifactId } : {}),
      ...(artifact ? { artifact } : {}),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
