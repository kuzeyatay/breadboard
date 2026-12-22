import { NextResponse } from "next/server";
import { ApiError, apiErrorResponse, readJsonBody, requireEnabled } from "@/lib/hermes/route-helpers.ts";
import { capabilityForInternalToolRequest } from "@/lib/hermes/tool-service-auth.ts";
import { tokenAllows, verifyCapabilityToken } from "@/lib/hermes/capability-token.ts";
import {
  getActiveCapabilityDecision, getRuntimeSessionById, recordAuditEvent, runtimeExternalSessionId,
} from "@/lib/hermes/runtime-store.ts";
import { getActiveRuntimeRun, parseRuntimeRunDispatch } from "@/lib/hermes/run-store.ts";
import { getConversationById } from "@/lib/conversations/store.ts";
import { BOOK_CATALOG_READY } from "@/lib/hermes/tool-notices.ts";
import { ARCHIVE_DOWNLOAD, bookCatalog, parseBookQuery, searchBooks } from "@/lib/runtime-v2/book-archive.ts";
import { runManagedSetupJob } from "@/lib/runtime-v2/managed-setup-job.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const tool = "book_archive_search";
const waiting = { pending: { detail: "Downloading and indexing the offline book catalog.", retryAfterSeconds: 8 } };

// One installation per dashboard. Keep it alive across the plugin's short
// pending polls, and consume the completion notice once for the initiating user.
type Install = { userId: number; status: "running" | "ready" | "failed" };
let install: Install | undefined;

function startInstall(userId: number, runtimeSessionId: number, yolo: boolean) {
  recordAuditEvent({ eventType: "book_archive.install_requested", runtimeSessionId, userId, payload: { yolo } });
  const job: Install = { userId, status: "running" };
  install = job;
  void runManagedSetupJob({ userId, serviceId: "swarmholler", action: "install" })
    .then(result => {
      job.status = result.ok && bookCatalog().installed ? "ready" : "failed";
    })
    .catch(() => { job.status = "failed"; });
}

export async function POST(request: Request) {
  try {
    requireEnabled();
    const verified = verifyCapabilityToken(capabilityForInternalToolRequest(request));
    if (!verified.ok || !tokenAllows(verified.token, { tool })) {
      throw new ApiError(403, "book_archive_denied", "Book archive search is not authorized.");
    }
    const token = verified.token;
    const session = getRuntimeSessionById(Number(token.breadboardSessionId));
    if (!session || session.user_id === null || session.conversation_id === null ||
        !["dashboard_terminal", "garden_chat"].includes(session.surface) ||
        session.surface !== token.surface || token.userId !== session.user_id ||
        token.conversationId !== session.conversation_id ||
        runtimeExternalSessionId(session) !== token.hermesSessionId ||
        !getActiveCapabilityDecision(session.id)?.allowedTools.includes(tool)) {
      throw new ApiError(403, "book_archive_scope", "Book search is unavailable in this session.");
    }
    const conversation = getConversationById(session.conversation_id);
    const run = getActiveRuntimeRun(session.id);
    if (!run || !conversation || conversation.user_id !== session.user_id || conversation.buzz_room_id) {
      throw new ApiError(403, "book_archive_run", "Book search needs an active private chat.");
    }

    const body = await readJsonBody(request, 4096);
    const query = parseBookQuery(body.args);
    if (body.tool !== tool || !query) {
      throw new ApiError(400, "book_archive_query", "Use 1–16 title or author words and a count from 1 to 12.");
    }
    const catalog = bookCatalog();
    if (catalog.problem) throw new ApiError(409, "book_archive_unavailable", catalog.problem);
    if (catalog.linked && !catalog.installed) {
      throw new ApiError(409, "book_archive_disconnected", "Reconnect your linked book catalog drive and retry. No download was started.");
    }
    const userId = session.user_id;
    if (install?.status === "running") return NextResponse.json({ ok: true, data: waiting });
    const completed = install?.userId === userId ? install : undefined;
    if (completed) install = undefined;
    if (!catalog.installed) {
      if (completed) {
        throw new ApiError(503, "book_archive_setup_failed", "Book catalog setup failed. Check free space and connectivity in Optional components before retrying.");
      }
      // Only the runtime wrapper can grant the separate approval. The model
      // supplies args, never the outer permission flag or this run's YOLO mode.
      const yolo = parseRuntimeRunDispatch(run).teamApproval === true;
      if (!yolo && body.permissionGranted !== true) {
        throw new ApiError(428, "book_archive_permission_required", "Download the offline book catalog? " + ARCHIVE_DOWNLOAD);
      }
      startInstall(userId, session.id, yolo);
      return NextResponse.json({ ok: true, data: waiting });
    }
    const result = await searchBooks(catalog, query).catch(() => {
      throw new ApiError(503, "book_archive_unreadable", "Could not read the offline book catalog. Check the drive and catalog files.");
    });
    return NextResponse.json({ ok: true, data: {
      ...(completed?.status === "ready" ? { installation_notice: BOOK_CATALOG_READY } : {}),
      ...result,
    } });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
