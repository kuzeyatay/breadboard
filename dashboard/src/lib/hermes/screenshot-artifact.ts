import { getConversationMessageByClientId } from "../conversations/store.ts";
import { importArtifactImage } from "./artifact-image-service.ts";
import { presentArtifact } from "./artifact-store.ts";
import { ApiError } from "./route-core.ts";
import { getActiveRuntimeRun, parseRuntimeRunDispatch, type RuntimeRunRow } from "./run-store.ts";
import { runtimeExternalSessionId, type RuntimeSessionRow } from "./runtime-store.ts";

/** Publish only the image returned by the desktop for this call. */
export async function attachScreenshot(
  capture: { screenshot?: { dataUrl?: string }; title?: string },
  session: RuntimeSessionRow,
  run: RuntimeRunRow,
  conversationPublicId: string,
  sourceTool: "breadboard_use" | "browser_terminal",
) {
  const dataUrl = capture.screenshot?.dataUrl;
  const prefix = "data:image/jpeg;base64,";
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(prefix) || dataUrl.length <= prefix.length) {
    throw new ApiError(502, "screenshot_missing", "The desktop did not return a screenshot to attach.");
  }
  const { clientMessageId } = parseRuntimeRunDispatch(run);
  const hermesSessionId = runtimeExternalSessionId(session);
  const message = session.conversation_id && clientMessageId
    ? getConversationMessageByClientId(session.conversation_id, clientMessageId, "assistant")
    : null;
  if (!message || !session.user_id || !session.conversation_id || !hermesSessionId || session.surface === "quartz_ai") {
    throw new ApiError(409, "screenshot_reply_missing", "This screenshot has no active reply to attach to.");
  }
  const artifact = await importArtifactImage({
    context: {
      userId: session.user_id, runtimeSessionId: session.id, hermesSessionId,
      conversationId: session.conversation_id, conversationPublicId,
      runId: run.id, clusterId: session.cluster_id, surface: session.surface,
    },
    buffer: Buffer.from(dataUrl.slice(prefix.length), "base64"),
    filename: "screenshot.jpg",
    title: capture.title?.trim() ? `Screenshot — ${capture.title.trim().slice(0, 180)}` : "Screenshot",
    assistantMessageId: message.id,
    sourceTool,
    // Electron encoded these pixels itself. Preserve that exact capture.
    scrubProvenance: false,
    beforePublish: () => {
      if (getActiveRuntimeRun(session.id)?.id !== run.id) {
        throw new ApiError(409, "screenshot_reply_ended", "This screenshot's reply has finished.");
      }
    },
  });
  return presentArtifact(artifact);
}
