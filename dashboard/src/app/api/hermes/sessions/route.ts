import { NextResponse } from "next/server";
import { DECISIONS_MODEL } from "@/lib/ai-models";
import { ensurePrimaryConversation } from "@/lib/conversations/primary.ts";
import { botsStore } from "@/lib/bots/server.ts";
import { CODE_ORIGIN_LABEL } from "@/lib/conversations/origin-label.ts";
import db from "@/lib/db";
import { isPdfAssistantPageContext, isVideoAssistantPageContext } from "@/lib/pdf-assistant-scope.ts";
import { requireUserId } from "@/lib/server-auth";
import {
  apiErrorResponse,
  readJsonBody,
  requireEnabled,
  requireString,
  ApiError,
} from "@/lib/hermes/route-helpers.ts";
import {
  createConversation,
  createConversationWithInitialTurn,
  listConversationsForUser,
  presentConversation,
  summarizeConversationMessages,
  type CreateConversationInput,
} from "@/lib/conversations/store.ts";
import { authorizeGardenAccess } from "@/lib/hermes/session-service.ts";
import { HERMES_SURFACES, type HermesSurface } from "@/lib/hermes/config.ts";
import { presentHermesSessionSummary } from "@/lib/hermes/session-presentation.ts";
import { parseChatAttachments } from "@/lib/chat-attachments-request.ts";
import { chatMessageAttachments } from "@/lib/chat-attachments.ts";
import { normalizeChatTextSelectionReference } from "@/lib/chat-text-selection.ts";
import { scheduledChatReceiptForUser } from "@/lib/schedules/receipt-server.ts";

export const dynamic = "force-dynamic";

const MAX_SESSION_REQUEST_BYTES = 16 * 1024 * 1024;

function parseSurface(value: unknown): HermesSurface {
  if (typeof value === "string" && (HERMES_SURFACES as readonly string[]).includes(value)) {
    return value as HermesSurface;
  }
  throw new ApiError(400, "invalid_surface", "A valid surface is required.");
}

function parseInitialTurn(
  value: unknown,
  context: {
    userId: number;
    surface: HermesSurface;
    activeGardenSlug: string | null;
    activePageSlug: string | null;
  },
) {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "invalid_initial_turn", "The initial turn is invalid.");
  }
  const turn = value as Record<string, unknown>;
  const attachments = parseChatAttachments(turn.attachments);
  const textSelection = normalizeChatTextSelectionReference(turn.textSelection);
  if (turn.textSelection !== undefined && !textSelection) {
    throw new ApiError(
      400,
      "invalid_text_selection",
      "The selected-text reference is invalid.",
    );
  }
  const branchGroupId = typeof turn.branchGroupId === "string"
    ? turn.branchGroupId.slice(0, 128)
    : undefined;
  const responseStartedAt =
    typeof turn.responseStartedAt === "string" &&
    Number.isFinite(Date.parse(turn.responseStartedAt))
      ? turn.responseStartedAt
      : undefined;
  const scheduledChatReceipt = scheduledChatReceiptForUser(
    context.userId,
    turn.scheduleReceiptId,
  );
  const preDispatchRecovery = {
    // Agent mode is the only first-turn path that can be resumed without a
    // browser-owned provider response body. Keep the mode with the durable
    // placeholder so a reload cannot accidentally change which runtime owns
    // the already-submitted prompt.
    agentMode: turn.model !== DECISIONS_MODEL && (turn.voice === true || turn.agentMode !== false),
    ...(turn.voice === true ? { voice: true } : {}),
    ...(typeof turn.model === "string" && turn.model.trim()
      ? { model: turn.model.trim().slice(0, 240) }
      : {}),
    ...(typeof turn.reasoningEffort === "string" && turn.reasoningEffort.trim()
      ? { reasoningEffort: turn.reasoningEffort.trim().slice(0, 32) }
      : {}),
    superAgent: turn.superAgent === true,
    adhdMode: turn.adhdMode === true,
    personalize: turn.personalize !== false,
    yoloMode: typeof turn.yoloMode === "boolean" ? turn.yoloMode : turn.superAgent === true,
  };
  return {
    clientMessageId: requireString(
      turn.clientMessageId,
      "initialTurn.clientMessageId",
      128,
    ),
    surface: context.surface,
    content: requireString(turn.text, "initialTurn.text", 100_000),
    metadata: {
      ...(turn.model === DECISIONS_MODEL ? { decisionTurn: true } : {}),
      activeGardenSlug: context.activeGardenSlug,
      activePageSlug: context.activePageSlug,
      attachmentNames: attachments.map((attachment) => attachment.name),
      attachments: chatMessageAttachments(attachments),
      ...(responseStartedAt ? { responseStartedAt } : {}),
      ...(branchGroupId ? { branchGroupId } : {}),
      ...(textSelection ? { textSelection } : {}),
      ...(turn.internalAgentContinuation === true
        ? { internalAgentContinuation: true }
        : {}),
      ...(scheduledChatReceipt ? { scheduledChatReceipt } : {}),
      preDispatchRecovery,
    },
  };
}

// The terminal is the user's conversation hub. Other rails remain scoped to
// their source surface; the stored source of each conversation never changes.
export async function GET(request: Request) {
  try {
    const userId = await requireUserId();
    requireEnabled();
    const surface = parseSurface(new URL(request.url).searchParams.get("surface"));
    const botChats = surface === "dashboard_terminal"
      ? botsStore().defaultChatSummaries(userId, ensurePrimaryConversation(userId).id) : null;
    const conversations = listConversationsForUser(userId)
      .filter((conversation) => surface === "dashboard_terminal" || conversation.surface === surface);
    const messageSummaries = summarizeConversationMessages(
      conversations.map((conversation) => conversation.id),
    );
    const sessions = conversations.map((conversation) => ({
      ...presentHermesSessionSummary(conversation, messageSummaries.get(conversation.id)),
      ...botChats?.get(conversation.id),
    }));
    return NextResponse.json({ sessions });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

// New chats are durable before an Hermes runtime is needed. The returned
// id is opaque and stable, but deliberately scoped to its creation surface.
export async function POST(request: Request) {
  try {
    const userId = await requireUserId();
    requireEnabled();
    const body = await readJsonBody(request, MAX_SESSION_REQUEST_BYTES);
    const requestedSurface = parseSurface(body.surface ?? "dashboard_terminal");
    const workspaceSlug = typeof body.workspaceSlug === "string" && body.workspaceSlug.trim()
      ? body.workspaceSlug.trim()
      : undefined;
    if (workspaceSlug && requestedSurface !== "dashboard_terminal") {
      throw new ApiError(400, "invalid_workspace_surface", "Workspace selection is only available in the terminal.");
    }
    // A terminal-created workspace chat must be the same conversation that
    // the workspace opens, including its legacy history link and message mirror.
    const surface = workspaceSlug ? "garden_chat" : requestedSurface;
    const title = typeof body.title === "string" ? body.title.slice(0, 200) : undefined;
    const gardenSlug = workspaceSlug ?? (typeof body.gardenSlug === "string" && body.gardenSlug.trim()
      ? body.gardenSlug.trim()
      : undefined);
    const garden = gardenSlug ? authorizeGardenAccess(userId, gardenSlug) : null;
    const pageSlug = typeof body.pageSlug === "string"
      ? body.pageSlug.slice(0, 500)
      : null;
    const initialTurn = parseInitialTurn(body.initialTurn, {
      userId,
      surface,
      activeGardenSlug: garden?.slug ?? null,
      activePageSlug: pageSlug,
    });
    // Temporary is fixed at creation, like the surface: a chat that has already
    // spoken can neither claim the promise retroactively nor lose it. The
    // toggle in the UI therefore always starts a new conversation.
    const conversationInput: CreateConversationInput = {
      userId,
      title,
      surface,
      originLabel: body.sideChat === true ? "Side chat" : isPdfAssistantPageContext(surface, pageSlug) ? "PDF Assistant" : isVideoAssistantPageContext(surface, pageSlug) ? "Video Assistant" : surface === 'dashboard_terminal' && body.voice === true ? 'Voice' : surface === "dashboard_terminal" && body.browser === true
        ? "Browser"
        : undefined,
      temporary: body.sideChat === true || body.temporary === true,
      scopeKind: surface === "quartz_ai" && garden
        ? "page"
        : garden
          ? "garden"
          : "global",
      defaultGardenId: garden?.clusterId ?? null,
      linkToGardenWorkspace: Boolean(workspaceSlug),
    };
    const conversation = initialTurn
      ? createConversationWithInitialTurn({
          conversation: conversationInput,
          turn: initialTurn,
        }).conversation
      : createConversation(conversationInput);
    // Bread in VS Code: a workspace chat keeps its garden link and still reads "Code: <title>" in the Terminal.
    if (body.code === true) {
      db.prepare("UPDATE conversations SET origin_label = ? WHERE id = ?").run(CODE_ORIGIN_LABEL, conversation.id);
      conversation.origin_label = CODE_ORIGIN_LABEL;
    }
    // A conversation is the durable owner; creating it must not depend on
    // enough Windows commit being available to cold-start Hermes. The ordinary
    // turn flow resolves the runtime only when the browser opens its event
    // stream, and a failed start remains a retryable reserved turn.
    return NextResponse.json({
      initialTurnReserved: initialTurn !== null,
      session: {
        ...presentConversation(conversation),
        surface,
        agentName: "breadboard-assistant",
        gardenId: garden?.slug ?? null,
        pageSlug,
        activeDirectory: null,
        filesystemMode: "restricted",
        capabilityMode: "knowledge",
        messages: [],
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
