import { selectedModelForUser } from "@/lib/selected-model";
import { chatTextSelectionQuestionPrompt, normalizeChatTextSelectionReference } from "@/lib/chat-text-selection.ts";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth/next";
import { authOptions } from "@/lib/auth-options";
import {
  apiErrorResponse,
  ApiError,
  readJsonBody,
  requireEnabled,
  requireString,
} from "@/lib/hermes/route-helpers.ts";
import {
  createSessionForSurface,
  authorizeQuartzRuntimeSession,
  markStatus,
} from "@/lib/hermes/session-service.ts";
import { getAgentRuntimeByKind } from "@/lib/agent-runtime/runtime.ts";
import {
  appendRuntimeMessage,
  listRuntimeMessages,
  persistCapabilityDecision,
  recordAuditEvent,
} from "@/lib/hermes/runtime-store.ts";
import {
  authorizeQuartzAccess,
  assembleQuartzContext,
  corsHeaders,
  enforceRateLimit,
  clientIp,
  newClientToken,
  quartzSystemContext,
  type QuartzGraphInput,
} from "@/lib/hermes/quartz-support.ts";
import { resolveCommandMessage } from "@/lib/hermes/commands.ts";
import { resolveAvailableHermesEngine } from "@/lib/hermes/model-selection.ts";
import { prepareTurn, mergeSelectedTools } from "@/lib/hermes/dispatch-core.ts";
import { listFilesystemGrants } from "@/lib/hermes/filesystem-grant-store.ts";
import { composeHermesSystemPrompt } from "@/lib/hermes/system-prompts.ts";
import {
  createConversation,
  getConversationById,
  getConversationForUser,
} from "@/lib/conversations/store.ts";
import { startConversationTurn } from "@/lib/conversations/turn-service.ts";
import {
  getRuntimeSessionByConversation,
  getRuntimeSessionById,
} from "@/lib/hermes/runtime-store.ts";
import { resolveConversationRuntime } from "@/lib/hermes/session-service.ts";
import { startSessionEventPump } from "@/lib/hermes/event-stream.ts";

export const dynamic = "force-dynamic";

async function optionalUserId(): Promise<number | null> {
  const session = await getServerSession(authOptions);
  const id = Number((session?.user as { id?: string } | undefined)?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
}

export async function OPTIONS(request: Request) {
  return new Response(null, {
    status: 204,
    headers: corsHeaders(request.headers.get("origin")),
  });
}

function assertQuartzConversationScope(
  conversation: NonNullable<ReturnType<typeof getConversationById>>,
  input: { gardenId: string; clusterId: number; pageSlug: string },
) {
  if (
    conversation.surface !== "quartz_ai" ||
    conversation.default_garden_id !== input.clusterId
  ) {
    throw new ApiError(404, "session_not_found", "Session not found.");
  }
  const runtime = getRuntimeSessionByConversation(conversation.id);
  if (
    !runtime ||
    runtime.surface !== "quartz_ai" ||
      runtime.garden_id !== input.gardenId ||
      runtime.page_slug !== input.pageSlug
  ) {
    throw new ApiError(404, "session_not_found", "Session not found.");
  }
}

// POST: send a message from the Quartz page AI panel. The browser talks only to
// this dashboard endpoint (never Hermes). On the first turn it creates a
// page-scoped quartz_ai runtime session (anonymous readers get a client token
// that binds the session to their browser) and enriches it with authorized page
// context. Read-only by default; any write is a proposal via garden tools.
export async function POST(request: Request) {
  const cors = corsHeaders(request.headers.get("origin"));
  try {
    requireEnabled();
    const userId = await optionalUserId();
    const body = await readJsonBody(request);

    const context = (
      body.context && typeof body.context === "object" ? body.context : {}
    ) as {
      gardenId?: string;
      pageSlug?: string;
      pageTitle?: string;
      visiblePageContent?: string;
      selectedText?: string;
      graph?: QuartzGraphInput;
    };
    const gardenId = requireString(context.gardenId, "context.gardenId", 200);
    const pageSlug = requireString(context.pageSlug, "context.pageSlug", 400);
    if (body.suggestionsOnly === true) {
      const headers={...cors,"Cache-Control":"private, no-store"};
      const {isOwner}=authorizeQuartzAccess(gardenId,userId);
      if (!userId || !isOwner || body.temporary === true) return NextResponse.json({prompts:[]},{headers});
      const {getHermesUserSettings}=await import("@/lib/hermes/runtime-store.ts");
      const personalize=getHermesUserSettings(userId).composerSwitches.personalize !== false;
      const {learnedEvidence}=await import("@/lib/personal-context/suggestions.ts");
      const {focusEvidence}=await import("@/lib/personal-context/rank.ts");
      const focus=String(context.pageTitle || pageSlug).slice(0,180);
      const records=personalize ? focusEvidence(await learnedEvidence(userId,gardenId),focus).slice(0,3) : [];
      const learned=records.map(r=>r.title+" — "+r.summary);
      // The page being read grounds both the openers and the completions.
      const pageText=typeof context.visiblePageContent==="string" ? context.visiblePageContent.replace(/\s+/gu," ").trim().slice(0,8_000) : "";
      const page=pageText ? {title:focus,text:pageText} : null;
      const draft=typeof body.draft==="string"?body.draft.slice(0,2000):"";
      if (draft) {
        if (!page && !records.length) return NextResponse.json({completion:null},{headers});
        const {generateSentenceCompletion}=await import("@/lib/sentence-completion-service.ts");
        const completion=await generateSentenceCompletion({userId,draft,messages:[],learned,page,signal:request.signal});
        return NextResponse.json({completion},{headers});
      }
      if (page) {
        const {generatePdfSuggestions}=await import("@/lib/chat-prompt-suggestion-service.ts");
        const {keptPromptSuggestion}=await import("@/lib/prompt-suggestion-cache.ts");
        const {createHash}=await import("node:crypto");
        const model=selectedModelForUser(userId);
        const key=createHash("sha256").update(JSON.stringify(["quartz-page-v1",userId,model,focus,pageText,learned])).digest("hex");
        const kept=await keptPromptSuggestion(key,async()=>{
          const questions=await generatePdfSuggestions({kind:"web",title:focus,pageNumber:1,pageText,model,learned});
          return questions.length ? JSON.stringify(questions) : null;
        });
        if (kept) return NextResponse.json({prompts:JSON.parse(kept)},{headers});
      }
      return NextResponse.json({prompts:records.map(r=>r.suggestedPrompt).filter(Boolean)},{headers});
    }
    const text = requireString(body.text, "text", 20_000);
    const selection = normalizeChatTextSelectionReference(body.textSelection);
    const reply = selection?.wholeMessage && selection.mode === "chat" ? selection : undefined;
    // Use the selected statement to interpret a short question. The text
    // itself remains in the existing page context and never becomes policy.
    const quote = reply?.quote || (typeof context.selectedText === "string" && context.selectedText);
    const pagePassage = quote ? { quote } : undefined;
    const prepareOnly = body.prepareOnly === true;
    // Same server-owned engine resolution as the terminal: the provider is
    // fixed and unknown model/effort values are rejected with a 400.
    const model = body.model ?? selectedModelForUser(userId);
    const engine = await resolveAvailableHermesEngine(model, body.reasoningEffort);

    // Access control + rate limiting (public readers).
    const { cluster } = authorizeQuartzAccess(gardenId, userId);
    if (userId === null) enforceRateLimit(`${clientIp(request)}:${gardenId}`);
    const pageContext = await assembleQuartzContext(
      cluster,
      pageSlug,
      context.graph,
      userId,
    );
    const systemContext = quartzSystemContext(
      pageContext,
      context.selectedText,
    );

    // Signed-in Quartz uses the same canonical conversation and runtime as the
    // Terminal and Garden Chat. Anonymous readers continue below on their
    // browser-token-bound, public-only runtime and never touch private memory.
    if (userId !== null) {
      const suppliedConversationId =
        typeof body.sessionId === "string" ? body.sessionId : null;
      let conversation = suppliedConversationId?.startsWith("conv_")
        ? getConversationForUser(suppliedConversationId, userId)
        : null;
      if (
        !conversation &&
        Number.isInteger(Number(body.sessionId)) &&
        Number(body.sessionId) > 0
      ) {
        const legacy = getRuntimeSessionById(Number(body.sessionId));
        if (legacy?.user_id === userId && legacy.conversation_id !== null) {
          conversation = getConversationById(legacy.conversation_id);
        }
      }
      if (conversation) {
        assertQuartzConversationScope(conversation, {
          gardenId,
          clusterId: cluster.id,
          pageSlug,
        });
      }
      conversation ??= createConversation({
        userId,
        title: context.pageTitle ?? pageSlug,
        surface: "quartz_ai",
        scopeKind: "page",
        defaultGardenId: cluster.id,
        temporary: body.temporary === true,
      });

      if (prepareOnly) {
        await resolveConversationRuntime({
          conversation,
          surface: "quartz_ai",
          activeGardenSlug: gardenId,
          activePageSlug: pageSlug,
        });
        return NextResponse.json(
          {
            sessionId: conversation.public_id,
            clientToken: null,
            prepared: true,
          },
          { headers: cors },
        );
      }
      const clientMessageId = requireString(
        body.clientMessageId,
        "clientMessageId",
        128,
      );
      const result = await startConversationTurn({
        conversation,
        clientMessageId,
        text,
        surface: "quartz_ai",
        textSelection: reply,
        surfaceContext: {
          activeGardenSlug: gardenId,
          activePageSlug: pageSlug,
          pageTitle: context.pageTitle,
          selectedText: context.selectedText,
          graphContext: context.graph,
          authorizedContext: systemContext,
        },
        personalize: body.personalize !== false && cluster.user_id === userId,
        model,
        reasoningEffort: body.reasoningEffort,
        retry: body.retry === true,
      });
      if (result.accepted) startSessionEventPump(result.session);
      return NextResponse.json(
        {
          sessionId: conversation.public_id,
          accepted: result.accepted,
          ...(!result.accepted && "blocked" in result
            ? { blocked: true, pendingPermissions: result.pendingPermissions }
            : {}),
        },
        { headers: cors },
      );
    }

    const existingSessionId = Number(body.sessionId);
    const clientToken =
      typeof body.clientToken === "string" ? body.clientToken : null;

    if (Number.isInteger(existingSessionId) && existingSessionId > 0) {
      // Continue an existing page session.
      const session = authorizeQuartzRuntimeSession(existingSessionId, {
        userId,
        clientToken,
      });
      if (
        session.row.garden_id !== gardenId ||
        session.row.page_slug !== pageSlug
      ) {
        return NextResponse.json(
          { error: "Session context does not match this page." },
          { status: 404, headers: cors },
        );
      }
      if (prepareOnly) {
        return NextResponse.json(
          { sessionId: session.row.id, clientToken, prepared: true },
          { headers: cors },
        );
      }
      const priorRequests = listRuntimeMessages(session.row.id)
        .filter((message) => message.role === "user")
        .slice(-8)
        .map((message) => message.content);
      const prepared = prepareTurn({
        request: text,
        priorRequests,
        surface: "quartz_ai",
        userId,
        // Anonymous readers have no grants and are isolated; an authenticated
        // reader gets the same capability here as on any other surface.
        grants: userId === null ? [] : listFilesystemGrants(userId),
        workspaceRoot: session.activeDirectory,
        isolated: userId === null,
      });
      const decision = prepared.decision;
      const resolved = await resolveCommandMessage(
        userId,
        text,
        session.activeDirectory,
        {
          mode: decision.mode,
          surface: "quartz_ai",
          runtimeKind: session.runtimeKind,
        },
      );
      appendRuntimeMessage({
        runtimeSessionId: session.row.id,
        role: "user",
        content: text,
      });
      const runtime = getAgentRuntimeByKind(session.runtimeKind);
      await runtime.applyCapabilityDecision({
        externalSessionId: session.externalSessionId,
        liveSessionId: session.liveSessionId,
        workspaceKey: session.workspaceKey,
        directory: session.activeDirectory,
        decision,
      });
      const storedDecision = persistCapabilityDecision(
        session.row.id,
        decision,
      );
      recordAuditEvent({
        eventType: "capability.decision",
        runtimeSessionId: session.row.id,
        userId,
        gardenId,
        payload: {
          decisionId: storedDecision.id,
          mode: "knowledge",
          implementationRequired: false,
          decisionReason: decision.decisionReason,
          decisionSource: decision.decisionSource,
        },
      });
      markStatus(session, "busy");
      recordAuditEvent({
        eventType: "message.submitted",
        runtimeSessionId: session.row.id,
        userId,
        gardenId,
        payload: {
          surface: "quartz_ai",
          pageSlug,
          hasSelection: Boolean(reply || context.selectedText),
          hasGraph: Boolean(context.graph),
          commands: resolved.invocations,
          modelId: engine.model.modelID,
          reasoningEffort: engine.variant,
          capabilityDecisionId: storedDecision.id,
          capabilityMode: decision.mode,
        },
      });
      await runtime.startRun({
        userId,
        externalSessionId: session.externalSessionId,
        liveSessionId: session.liveSessionId,
        workspaceKey: session.workspaceKey,
        directory: session.activeDirectory,
        agentName: session.agentName,
        text: reply ? chatTextSelectionQuestionPrompt(resolved.text, reply) : resolved.text,
        // The brokered map is authoritative; a selector may only narrow it.
        tools: mergeSelectedTools(prepared.grant.allowedTools, resolved.tools),
        system: composeHermesSystemPrompt({
          userId,
          surface: "quartz_ai",
          decision,
          userText: resolved.userText || text,
          pagePassage,
          additional: systemContext,
        }),
        model: engine.model,
        modelIdentity: { modelID: engine.selectedModelID },
        variant: engine.variant,
      });
      startSessionEventPump(session);
      return NextResponse.json(
        { sessionId: session.row.id, accepted: true },
        { headers: cors },
      );
    }

    // First turn: create a page-scoped session enriched with authorized context.
    const issuedClientToken = userId === null ? newClientToken() : null;
    const created = await createSessionForSurface({
      userId,
      surface: "quartz_ai",
      title: context.pageTitle ?? pageSlug,
      gardenSlug: gardenId,
      pageSlug,
      clientToken: issuedClientToken,
    });

    if (prepareOnly) {
      return NextResponse.json(
        {
          sessionId: created.row.id,
          clientToken: issuedClientToken,
          prepared: true,
        },
        { headers: cors },
      );
    }

    const prepared = prepareTurn({
      request: text,
      surface: "quartz_ai",
      userId,
      // Anonymous readers have no grants and are isolated; an authenticated
      // reader gets the same capability here as on any other surface.
      grants: userId === null ? [] : listFilesystemGrants(userId),
      workspaceRoot: created.activeDirectory,
      isolated: userId === null,
    });
    const decision = prepared.decision;
    const resolved = await resolveCommandMessage(
      userId,
      text,
      created.activeDirectory,
      {
        mode: decision.mode,
        surface: "quartz_ai",
        runtimeKind: created.runtimeKind,
      },
    );
    appendRuntimeMessage({
      runtimeSessionId: created.row.id,
      role: "user",
      content: text,
    });
    const runtime = getAgentRuntimeByKind(created.runtimeKind);
    await runtime.applyCapabilityDecision({
      externalSessionId: created.externalSessionId,
      liveSessionId: created.liveSessionId,
      workspaceKey: created.workspaceKey,
      directory: created.activeDirectory,
      decision,
    });
    const storedDecision = persistCapabilityDecision(created.row.id, decision);
    recordAuditEvent({
      eventType: "capability.decision",
      runtimeSessionId: created.row.id,
      userId,
      gardenId,
      payload: {
        decisionId: storedDecision.id,
        mode: "knowledge",
        implementationRequired: false,
        decisionReason: decision.decisionReason,
        decisionSource: decision.decisionSource,
      },
    });
    markStatus(created, "busy");
    recordAuditEvent({
      eventType: "message.submitted",
      runtimeSessionId: created.row.id,
      userId,
      gardenId,
      payload: {
        surface: "quartz_ai",
        pageSlug,
        hasSelection: Boolean(reply || context.selectedText),
        hasGraph: Boolean(context.graph),
        commands: resolved.invocations,
        modelId: engine.model.modelID,
        reasoningEffort: engine.variant,
        capabilityDecisionId: storedDecision.id,
        capabilityMode: decision.mode,
      },
    });
    await runtime.startRun({
      userId,
      externalSessionId: created.externalSessionId,
      liveSessionId: created.liveSessionId,
      workspaceKey: created.workspaceKey,
      directory: created.activeDirectory,
      agentName: created.agentName,
      text: reply ? chatTextSelectionQuestionPrompt(resolved.text, reply) : resolved.text,
      // The brokered map is authoritative; a selector may only narrow it.
      tools: mergeSelectedTools(prepared.grant.allowedTools, resolved.tools),
      system: composeHermesSystemPrompt({
        userId,
        surface: "quartz_ai",
        decision,
        userText: resolved.userText || text,
        pagePassage,
        additional: systemContext,
      }),
      model: engine.model,
      modelIdentity: { modelID: engine.selectedModelID },
      variant: engine.variant,
    });
    startSessionEventPump(created);

    return NextResponse.json(
      {
        sessionId: created.row.id,
        clientToken: issuedClientToken,
        accepted: true,
      },
      { headers: cors },
    );
  } catch (error) {
    const response = apiErrorResponse(error);
    for (const [key, value] of Object.entries(cors))
      response.headers.set(key, value);
    return response;
  }
}
