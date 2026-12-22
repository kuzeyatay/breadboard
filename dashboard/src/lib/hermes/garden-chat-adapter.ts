import { explainFailure } from "../failure-explanations.ts";
import { codeWithoutRepositoryDirective, codexDriveDirective, isCodeWritingRequest } from "./codex-drive.ts";
import { gardenHasRepository } from "../code-index/create-repository.ts";
import { modelLaunchableRuntimeAgents } from "./capability-combinations.ts";
import { earlierChatContext } from "../conversations/history-recall.ts";
import { recentActivityContext } from "../conversations/recent-activity.ts";
import { isBareProviderError } from "../provider-error.ts";
import { voiceReplyWithOpener } from "../speech/voice-opener-context.ts";
import { parseBrowserTerminalAccess } from "../browser-terminal.ts";
import { resolveUnifiedWorkflowContinuation } from "../workflows/unified-continuation.ts";
import { openWorkflowContext } from "../workflows/open-workflow-context.ts";
import { browserTerminalPrompt, setBrowserTerminalContext } from "./browser-terminal-context.ts";
import { codeOriginPrompt } from "../conversations/origin-label.ts";
import { hermesPromptText } from "../agent-runtime/hermes-prompt.ts";
import { selectedGardenDocumentContext, selectedGardenDocumentQuestionPrompt } from "./garden-reader.ts";
import { agentPreferencesContext } from "../agent-preferences/store.ts";
import { retrieveTerminalGardenGrounding, withGardenConnections, type TerminalGardenGrounding } from "./terminal-garden-grounding.ts";
import { chatSelectionText, normalizeChatTextSelectionReference } from "../chat-text-selection.ts";
import { inlineQuestionTrail } from "../conversations/inline-questions.ts";
import { inlineReplyContext } from "../conversations/inline-replies.ts";
import { withSelectionPair } from "../conversations/ask-here-thread.ts";
import { gardenInventoryContext, type InventoryRequest } from "./garden-inventory.ts";
// Compatibility adapter for the existing garden workspace chat UI.
// It preserves that UI's SSE contract while replacing its model transport with
// an authorized, garden-scoped Hermes session.

import db from "../db.ts";
import { readerClarityTurn, reviseForReader } from "../conversations/reader-clarity.ts";
import { tidyAnswerOpening } from "../conversations/answer-opening.ts";
import { persistAssistantProgress } from "../conversations/live-progress.ts";
import { isQuestionResolved, recordQuestionNotification, resolveQuestionNotification } from "../chat-notifications/questions.ts";
import { recordApprovalNotification } from "../chat-notifications/approvals.ts";
import { normalizeChatTokenUsage } from "../chat-token-usage.ts";
import { requireUserId } from "../server-auth.ts";
import { getAgentRuntimeByKind } from "../agent-runtime/runtime.ts";
import { resolveAvailableHermesEngine } from "./model-selection.ts";
import { DECISIONS_MODEL } from "../ai-models.ts";
import { localChatmockBaseUrl } from "../chatmock-server.ts";
import { selectedModelForUser } from "../selected-model.ts";
import {
  authorizeGardenAccess,
  authorizeRuntimeSession,
  markStatus,
  resolveConversationRuntime,
  type AuthorizedRuntimeSession,
} from "./session-service.ts";
import {
  getRuntimeSessionByChatSession,
  getHermesUserSettings,
  persistCapabilityDecision,
  recordAuditEvent,
  revokeCapabilityDecision,
} from "./runtime-store.ts";
import { ApiError } from "./route-core.ts";
import type { NormalizedAgentEvent } from "./events.ts";
import { resolveCommandMessage } from "./commands.ts";
import { resolvePlanModeTurn } from "../conversations/plan-mode.ts";
import {
  assessVerification,
  evidenceKindForTool,
  evidenceTitleForTool,
  type EvidenceRecord,
  type ExternalAgentCall,
} from "./evidence.ts";
import { composeHermesSystemPrompt } from "./system-prompts.ts";
import { GOAL_MODE_CONNECTION, GOAL_MODE_SKILL, accountGoalModeTurn, clearGoalContinuationDeferral, goalCanContinue, goalTokensForUsage, readGoalModeState } from "../goal-mode.ts";
import { scheduleGoalContinuation } from "../goal-continuation.ts";
import { recordGoalUsageLimitWait } from "../goal-usage-limit.ts";
import { recordTaskRecoveryOutcome, scheduleTaskRecovery } from "./task-recovery.ts";
import { recoveryToolFailure, recoveryOperation, type RecoveryToolResult } from "./task-recovery-policy.ts";
import { isUsageLimitFailure, planUsageLimitWait, usageLimitNotice, usageLimitProvider, type UsageLimitWait } from "./usage-limit-wait.ts";
import { readUsageLimitMeter } from "./usage-limit-meter.ts";
import { goalCommandText, shouldAutoSelectGoal } from "./goal-intent.ts";
import { botTurnPersona } from "../bots/team.ts";
import { suppliedEvidenceText } from "./evidence-calibration.ts";
import { adjudicateWebGrounding } from "./web-grounding-decider.ts";
import { scheduleLoopxTickForConversation } from "../loopx/conversation-tick.ts";
import {
  mergeSelectedTools,
  type PreparedTurn,
} from "./dispatch-core.ts";
import { listFilesystemGrants } from "./filesystem-grant-store.ts";
import { prepareChatTurn } from "./turn-preflight.ts";
import { turnApprovalPolicy } from "./turn-approval-policy.ts";
import { connectedAppRegistryForTurn } from "./unified-tool-registry.ts";
import { renderConnectionShortlistDirective, shortlistConnections } from "./connection-routing.ts";
import { connectedRepositoryForTurn } from "../code-index/chat-turn.ts";
import {
  loadSuperAgentInventory,
  openableSkills,
  renderSuperAgentDirective,
  renderSuperAgentTurnFocus,
} from "./super-agent.ts";
import {
  computerUseSkillChoices,
  renderSkillShortlistDirective,
  shortlistSkillsForTurn,
} from "./skill-shortlist.ts";
import { listMcpConnections } from "./mcp-connections.ts";
import {
  beginRuntimeRun,
  finishRuntimeRun,
  getLatestRuntimeRun,
  getRuntimeRun,
  currentRunApprovalBypass,
  markRuntimeRunSubmitted,
  parseRuntimeRunDispatch,
  queueRuntimeRunHeartbeat,
} from "./run-store.ts";
import { publishProducedFilesForTurn } from "./produced-artifacts-turn.ts";
import { hermesMessageId } from "./message-id.ts";
import { RUN_HEARTBEAT_INTERVAL_MS } from "./run-liveness.ts";
import {
  annotateConversationTurn,
  completeAssistantMessage,
  conversationTurnWasCancelled,
  ensureConversationForLegacyChatSession,
  failAssistantMessage,
  getConversationById,
  reserveLegacyGardenAssistantTurn,
  reserveConversationTurn,
  updateConversation,
} from "../conversations/store.ts";
import {
  generateAndApplyConversationTitle,
  shouldGenerateConversationTitleForTurn,
} from "../conversations/title-service.ts";
import { composeMemoryContext } from "../conversations/memory.ts";
import { deliverCompletedResearch, completedResearchEventStream } from "../conversations/deliver-completed-research.ts";
import { deliverCompletedHyperframes } from "../conversations/deliver-completed-hyperframes.ts";
import { loadConversationMemoryBundle } from "../conversations/memory.ts";
import { personalTurnPrompt } from "../personal-context/resolve.ts";
import { answerFeedbackContext } from "./answer-signals.ts";
import { interruptedReplyContext } from "../conversations/interrupted-reply.ts";
import { gardenInstructions } from "../garden-settings.ts";
import {
  associateArtifactToolCall,
  listArtifactEventsAfter,
} from "./artifact-store.ts";
import {
  externalAgentCallsForRun,
  listAgentLaunchRequestsAfter,
} from "./agent-launch-store.ts";
import { carriedExternalAgentsForContinuation } from "../conversations/delegated-agent-provenance.ts";
import { acquireDetachedEventPump } from "./detached-event-pump.ts";
import {
  findAgencyAgent,
  renderAgencyAgentPersona,
  type AgencyAgentDefinition,
} from "./agency-agents.ts";
import { prepareDocumentContext } from "../document-skills/turn.ts";
import { selectedGardenMediaSources } from "../garden-media-sources.ts";
import { parseChatAttachments } from "../chat-attachments-request.ts";
import { chatMessageAttachments } from "../chat-attachments.ts";
import {
  hydrateDocumentAttachments,
  stageEditableDocumentAttachments,
} from "../document-attachments-server.ts";
import { retrieveDocumentAttachments } from "../colpali/retrieval.ts";
import { visualizerCommandText } from "./interactive-visualizer-intent.ts";
import { premortemCommandText } from "./premortem-intent.ts";
import { factcheckCommandText } from "./factcheck-intent.ts";
import { patentDisclosureCommandText } from "./patent-disclosure-intent.ts";
import { PATENT_DISCLOSURE_SKILL } from "./patent-disclosure-source.ts";
import { agentLoopCommandText } from "./agent-loop-intent.ts";
import { videoCommandText } from "./video-intent.ts";
import { messagingCommandText } from "./messaging-intent.ts";
import { codingSessionCommandText } from "./coding-session-intent.ts";
import { humanizeCommandText } from "./humanize-intent.ts";
import {
  computerUseCommandText,
  COMPUTER_USE_SKILL,
} from "./computer-use-intent.ts";
import { breadboardUseCommandText, BREADBOARD_USE_SKILL } from "./breadboard-use-intent.ts";
import { imageTo3dCommandText, IMAGE_TO_3D_SKILL } from "./image-3d-intent.ts";
import { diagramCommandText, DIAGRAM_IN_CHAT_SKILL } from "./diagram-intent.ts";
import {
  asciiDiagramCommandText,
  ASCII_ART_DIAGRAMS_SKILL,
} from "./ascii-diagram-intent.ts";
import {
  githubExplorerCommandText,
  GITHUB_EXPLORER_SKILL,
} from "./github-explorer-intent.ts";
import {
  INTERACTIVE_VISUALIZER_SKILL,
  INTERACTIVE_VISUALIZER_IN_CHAT_SKILL,
} from "./interactive-visualizer-skills.ts";
import { turnCapabilitySelection } from "./capability-usage.ts";
import { capabilitySummaryForRun } from "./capability-evidence.ts";
import {
  audioAnalysisCommandText,
  AUDIO_ANALYSIS_SKILL,
} from "./audio-intent.ts";
import { spotifyCommandText, SPOTIFY_SKILL } from "./spotify-intent.ts";
import {
  hasAnalyzableAttachment,
  renderAudioAnalysisContext,
  tracksFromAttachments,
} from "../audio-analyzer/tracks.ts";
import {
  MUSIC_RECOGNITION_SKILL,
  renderMusicRecognitionContext,
} from "../music-recognition/context.ts";
import {
  hasReconstructableAttachment,
  reconstructableFromAttachments,
  renderImageTo3dContext,
} from "../sf3d/images.ts";
import {
  resolveSmallTalkReply,
  smallTalkEventStream,
} from "../chat-small-talk.ts";
import { normalizeQuartzAssistantSelection, quartzAssistantSelectionQuestionPrompt } from "../quartz-assistant-selection.ts";
import { uiResourcesForUserRequest } from "../generative-ui/request-policy.ts";
import {
  normalizeGenerativeUiResources,
  type GenerativeUiResource,
} from "../generative-ui/contracts.ts";
import { watchCommandText } from "./watch-intent.ts";
import { textToCadCommandText } from "./text-to-cad-intent.ts";
import {
  prepareGardenVideosForWatch,
  renderWatchVideoContext,
} from "./watch-turn.ts";

type GardenChatPayload = {
  clusterSlug?: unknown;
  chatSessionId?: unknown;
  clientMessageId?: unknown;
  messages?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
  browserAccess?: unknown;
  voice?: unknown;
  voiceOpener?: unknown;
  selectedDocumentSlugs?: unknown;
  activeMarkdown?: unknown;
  selectedText?: unknown;
  selectedTextContext?: unknown;
  textSelection?: unknown;
  attachments?: unknown;
  adhdMode?: unknown;
  superAgent?: unknown;
  yoloMode?: unknown;
  /** Personalize, as it stood when the message was sent. Absent means on. */
  personalize?: unknown;
  /** This turn exists to report a delegated worker's finished run. */
  internalAgentContinuation?: unknown;
};

type ChatMessage = { role: "user" | "assistant"; content: string };

export async function openGardenAgentChat(
  payload: GardenChatPayload,
  signal: AbortSignal,
): Promise<Response> {
  const userId = await requireUserId();
  const clusterSlug =
    typeof payload.clusterSlug === "string" ? payload.clusterSlug.trim() : "";
  if (!clusterSlug)
    throw new ApiError(400, "garden_required", "clusterSlug is required.");
  const access = authorizeGardenAccess(userId, clusterSlug);
  const chatSessionId = Number(payload.chatSessionId);
  if (!Number.isInteger(chatSessionId) || chatSessionId <= 0) {
    throw new ApiError(
      400,
      "chat_session_required",
      "A Breadboard chat session is required.",
    );
  }
  const chat = db
    .prepare(
      "SELECT id FROM chat_sessions WHERE id = ? AND user_id = ? AND cluster_id = ?",
    )
    .get(chatSessionId, userId, access.clusterId) as { id: number } | undefined;
  if (!chat)
    throw new ApiError(
      404,
      "chat_session_not_found",
      "Chat session not found.",
    );

  const messages = parseMessages(payload.messages);
  let text = [...messages]
    .reverse()
    .find((message) => message.role === "user")
    ?.content.trim();
  if (!text)
    throw new ApiError(400, "message_required", "A user message is required.");
  const page = parseActivePage(payload.activeMarkdown);
  let conversation = ensureConversationForLegacyChatSession(
    chatSessionId,
    userId,
  );
  const suppliedClientMessageId =
    typeof payload.clientMessageId === "string"
      ? payload.clientMessageId.trim()
      : "";
  let reservedClientMessageId: string;
  let reservedUserOrderIndex: number;
  const submittedAttachments = parseChatAttachments(payload.attachments);
  const textSelection = normalizeChatTextSelectionReference(payload.textSelection);
  const pageSelection = normalizeQuartzAssistantSelection(payload.selectedTextContext);
  const selectedQuote = chatSelectionText(textSelection);
  if (suppliedClientMessageId) {
    const reserved = reserveConversationTurn({
      conversation,
      clientMessageId: suppliedClientMessageId,
      surface: "garden_chat",
      content: text,
      metadata: { gardenPreDispatch: true,
        ...(payload.model === DECISIONS_MODEL ? { decisionTurn: true } : {}),
        ...(submittedAttachments.length ? { attachments: chatMessageAttachments(submittedAttachments),
          attachmentNames: submittedAttachments.map(attachment => attachment.name) } : {}),
        ...(textSelection ? { textSelection } : {}),
        ...(payload.internalAgentContinuation === true ? { internalAgentContinuation: true } : {}) },
    });
    reservedClientMessageId = reserved.userMessage.client_message_id;
    reservedUserOrderIndex = reserved.userMessage.order_index;
  } else {
    const reserved = reserveLegacyGardenAssistantTurn({
      conversation,
      chatSessionId,
      content: text,
    });
    reservedClientMessageId = reserved.clientMessageId;
    reservedUserOrderIndex = reserved.userMessage.order_index;
  }
  const touchPreDispatch = () =>
    annotateConversationTurn({
      conversationId: conversation.id,
      clientMessageId: reservedClientMessageId,
      metadata: { gardenPreDispatch: true, personalContextAllowed: payload.personalize !== false && !payload.internalAgentContinuation && !conversation.temporary },
    });
  touchPreDispatch();
  const preDispatchHeartbeat = setInterval(touchPreDispatch, 10_000);
  preDispatchHeartbeat.unref?.();
  try {
    if (
      conversationTurnWasCancelled(conversation.id, reservedClientMessageId)
    ) {
      throw new ApiError(409, "turn_cancelled", "This turn was stopped.");
    }
    if (payload.model === DECISIONS_MODEL) {
      try {
        const { answerDecisionTurn } = await import("../decisions/conversation.ts");
        const attachments = await hydrateDocumentAttachments(userId, submittedAttachments, signal);
        const slugs = parseSelectedDocumentSlugs(payload.selectedDocumentSlugs);
        const root = process.env.QUARTZ_CONTENT_PATH;
        const documents = root && slugs.length
          ? await selectedGardenDocumentContext(root, clusterSlug, slugs, text) : "";
        return await answerDecisionTurn({
          conversation, clientMessageId: reservedClientMessageId, orderIndex: reservedUserOrderIndex,
          text, attachments, personalize: payload.personalize !== false, internal: payload.internalAgentContinuation === true,
          selectedText: [selectedQuote ?? (typeof payload.selectedText === "string" ? payload.selectedText : ""),
            documents].filter(Boolean).join("\n\n"),
        }, { baseURL: localChatmockBaseUrl(), signal });
      } catch (error) {
        failAssistantMessage({ conversationId: conversation.id, clientMessageId: reservedClientMessageId,
          status: signal.aborted ? "aborted" : "failed",
          error: signal.aborted ? "cancelled_by_user" : error instanceof Error ? error.message : "Decision failed.",
          metadata: { backend: "direct-provider", model: DECISIONS_MODEL } });
        throw error;
      }
    }
    const planTurn = textSelection?.mode === "inline" || payload.internalAgentContinuation ? null
      : resolvePlanModeTurn({ conversationId: conversation.id, clientMessageId: reservedClientMessageId,
        orderIndex: reservedUserOrderIndex, text });
    if (planTurn?.acknowledgement) {
      completeAssistantMessage({ conversationId: conversation.id, clientMessageId: reservedClientMessageId,
        content: planTurn.acknowledgement });
      return smallTalkEventStream({ text: planTurn.acknowledgement });
    }
    if (planTurn) text = planTurn.commandText;
    const workflowContinuation = resolveUnifiedWorkflowContinuation({
      userId, conversationId: conversation.id, clientMessageId: reservedClientMessageId,
      continuationText: text, internalAgentContinuation: payload.internalAgentContinuation === true,
    });
    const hyperframesDelivery = !workflowContinuation ? await deliverCompletedHyperframes({
      userId, conversationId: conversation.id, clientMessageId: reservedClientMessageId,
      continuationText: text, internalAgentContinuation: payload.internalAgentContinuation === true,
    }) : null;
    if (hyperframesDelivery) return completedResearchEventStream(hyperframesDelivery);
    const researchDelivery = !workflowContinuation ? deliverCompletedResearch({
      conversationId: conversation.id,
      clientMessageId: reservedClientMessageId,
      continuationText: text,
      internalAgentContinuation: payload.internalAgentContinuation === true,
    }) : null;
    if (researchDelivery) return completedResearchEventStream(researchDelivery);

    // Attachments reach this surface in the request body but used to stop here:
    // the payload was parsed for messages only, so a file picked in the Garden
    // composer never reached the runtime at all.
    // ColPali narrows a long document to the pages this question is about, and
    // hands the attachment back untouched when it cannot — an unindexed document
    // still arrives whole.
    const attachments = await retrieveDocumentAttachments(
      userId,
      await hydrateDocumentAttachments(
        userId,
        submittedAttachments,
        signal,
      ),
      text,
      process.env,
      signal,
    );
    const selectedSlugs = parseSelectedDocumentSlugs(
      payload.selectedDocumentSlugs,
    );
    const contentPath = process.env.QUARTZ_CONTENT_PATH;
    const selectedDocumentEvidence = contentPath
      ? await selectedGardenDocumentContext(contentPath, clusterSlug, selectedSlugs, text)
      : "";
    const selectedMedia = contentPath
      ? selectedGardenMediaSources({
          contentPath,
          clusterSlug,
          selectedSlugs,
        })
      : { audio: [], video: [] };
    // Garden Chat's own copy of the first-turn titling in
    // conversations/turn-service.ts, gated on the canonical transcript rather
    // than the request payload: a highlight question posts only itself as
    // `messages`, so counting payload rows re-titled a long chat on every
    // inline ask (and again on each retry). Awaiting matches the Terminal,
    // where the title lands before the run is dispatched.
    // applyGeneratedConversationTitle writes chat_sessions too, so the Garden
    // sidebar reads the same title, and its compare-and-swap on the observed
    // title means a manual rename racing this call still wins.
    if (shouldGenerateConversationTitleForTurn({
      currentTitle: conversation.title,
      userOrderIndex: reservedUserOrderIndex,
      reservationIsNew: true,
      preDispatchReserved: true,
      isInlineQuestion: textSelection?.mode === "inline" ||
        pageSelection?.mode === "inline",
    })) {
      conversation =
        (await generateAndApplyConversationTitle({
          conversation,
          firstPrompt: text,
          model: payload.model,
        })) ?? conversation;
    }
    // A greeting does not need a 600k-word garden, memories, tools, or an agent
    // run. Keep this intentionally narrow and fail closed for attachments,
    // task-bearing text, and active personas, all of which need the full path.
    const smallTalkReply =
      attachments.length === 0 && !textSelection?.wholeMessage && !conversation.active_agency_agent_slug
        ? resolveSmallTalkReply(text)
        : null;
    if (smallTalkReply) {
      recordAuditEvent({
        eventType: "small_talk.fast_path",
        userId,
        gardenId: clusterSlug,
        payload: { intent: smallTalkReply.intent, chatSessionId },
      });
      completeAssistantMessage({
        conversationId: conversation.id,
        clientMessageId: reservedClientMessageId,
        content: smallTalkReply.text,
        metadata: { runtimeStatus: "idle", fastPath: true },
      });
      return smallTalkEventStream(smallTalkReply);
    }

    const engine = await resolveAvailableHermesEngine(payload.model, payload.reasoningEffort, selectedModelForUser(userId));
    const inlineTurnId = textSelection?.mode === "inline" ? reservedClientMessageId : undefined;
    const existing = inlineTurnId ? null : getRuntimeSessionByChatSession(chatSessionId);
    const session = existing
      ? authorizeRuntimeSession(userId, existing.id)
      : await resolveConversationRuntime({
          conversation,
          surface: "garden_chat",
          activeGardenSlug: clusterSlug,
          activePageSlug: page?.slug ?? null,
          inlineTurnId,
        });
    // The shared planner records the requested outcome, while the broker's
    // Garden Chat uses curated tools and the audited command executor. Built-in
    // filesystem tools remain disabled; commands use exact-command approval.
    const priorRequests = messages
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .slice(-6, -1);
    const filesystemGrants = listFilesystemGrants(userId);
    const superAgent = payload.superAgent === true;
    const yoloMode = turnApprovalPolicy({
      surface: "garden_chat", superAgent,
      yoloMode: typeof payload.yoloMode === "boolean" ? payload.yoloMode : undefined,
    }).yoloMode;
    let existingGoal = inlineTurnId || planTurn?.active ? null : readGoalModeState(conversation.public_id);
    if (existingGoal?.continuation_deferred && !payload.internalAgentContinuation) {
      clearGoalContinuationDeferral(conversation.public_id);
      existingGoal = readGoalModeState(conversation.public_id);
    }
    const goalIntent = {
      surface: "garden_chat" as const,
      authenticated: !inlineTurnId,
      internalContinuation: payload.internalAgentContinuation === true,
      hasActiveGoal: Boolean(existingGoal && existingGoal.status !== "complete"),
    };
    const goalTurn = !inlineTurnId && (existingGoal?.status === "active" || /^\/goal\b/i.test(text.trim()) ||
      shouldAutoSelectGoal({ ...goalIntent, text }));
    const preflight = prepareChatTurn({
      request: text,
      goalMode: goalTurn,
      planMode: planTurn?.active,
      yoloMode,
      internalAgentContinuation: payload.internalAgentContinuation === true,
      priorRequests,
      surface: "garden_chat",
      userId,
      grants: filesystemGrants,
      workspaceRoot: session.activeDirectory,
      superAgent,
    }, yoloMode ? getHermesUserSettings(userId).autonomyTier : "supervised");
    const { prepared } = preflight;
    const auditContext = { runtimeSessionId: session.row.id, userId, gardenId: session.row.garden_id };
    const auditTurn = { conversationPublicId: conversation.public_id, clientMessageId: reservedClientMessageId };
    if (preflight.approved) recordAuditEvent({ ...auditContext, eventType: "conversation.permission_auto_granted",
      payload: { ...auditTurn, ...preflight.approved } });
    if (preflight.withheld.length) recordAuditEvent({ ...auditContext, eventType: "conversation.permission_withheld_by_tier",
      payload: { ...auditTurn, tier: preflight.tier, withheld: preflight.withheld } });
    const decision = prepared.decision;
    const premortemSelection = premortemCommandText({
      text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    const factcheckSelection = factcheckCommandText({
      text: premortemSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    const patentDisclosureSelection = patentDisclosureCommandText({
      text: factcheckSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
      internalContinuation: payload.internalAgentContinuation === true,
    });
    const visualizerSelection = visualizerCommandText({
      text: patentDisclosureSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
      internalContinuation: payload.internalAgentContinuation === true,
    });
    const agentLoopSelection = agentLoopCommandText({
      text: visualizerSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    // A selected Garden video is the Garden equivalent of attaching a video in
    // the Terminal: its transcript Markdown is not enough to answer what was
    // shown, so the recording selects Watch for this turn automatically.
    const watchSelection = watchCommandText({
      text: agentLoopSelection.text,
      surface: "garden_chat",
      authenticated: true,
      hasVideoAttachment: false,
      hasSelectedGardenVideo: selectedMedia.video.length > 0,
    });
    // Keep Garden and Terminal routing identical: CAD requests select their
    // reviewed workflow by intent, before generic image-to-mesh reconstruction.
    const textToCadSelection = textToCadCommandText({
      text: watchSelection.text,
      internalContinuation: payload.internalAgentContinuation === true,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    // Garden Chat's own copy of the chain in conversations/turn-service.ts. A
    // picture attached here has to select the skill for itself exactly as it does
    // there — missing this second pipeline is how a feature silently works on one
    // surface and not the other. There is no carried-picture case here: this
    // legacy path parses messages as role and content only, so an attachment from
    // an earlier turn is not visible from it.
    const imageTo3dSelection = imageTo3dCommandText({
      text: textToCadSelection.text,
      surface: "garden_chat",
      authenticated: true,
      hasImageAttachment: hasReconstructableAttachment(attachments),
    });
    const spotifySelection = spotifyCommandText({
      text: imageTo3dSelection.text,
      surface: "garden_chat",
      authenticated: true,
      hasAudioAttachment: hasAnalyzableAttachment(attachments),
      activeAgentSlug: conversation.active_agency_agent_slug,
      priorMessages: messages,
    });
    // The same second copy of the chain: an attached song has to select the skill
    // here exactly as it does in conversations/turn-service.ts. No carried-track
    // case, for the same reason there is no carried-picture one — this legacy path
    // parses messages as role and content only.
    const audioSelection = audioAnalysisCommandText({
      text: spotifySelection.text,
      surface: "garden_chat",
      authenticated: true,
      hasAudioAttachment: hasAnalyzableAttachment(attachments),
    });
    // ASCII/plain-text drawing is the more specific output request, so it gets
    // first refusal before the normal rendered Diagram Design capability.
    const asciiDiagramSelection = asciiDiagramCommandText({
      text: audioSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    // The same second copy of the chain: a request to draw something has to
    // select the skill here exactly as it does in conversations/turn-service.ts,
    // and for the same reason it sits after the attachment-driven selections
    // there.
    const diagramSelection = diagramCommandText({
      text: asciiDiagramSelection.text,
      hasImageAttachment: attachments.some(attachment => attachment.type === "image"),
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    // The same second copy of the chain: a repo named for inspection has to
    // select the skill here exactly as it does in conversations/turn-service.ts,
    // after Diagram Design and before messaging for the same reasons.
    // The same second copy of the chain as conversations/turn-service.ts: a
    // request to make a video selects the Video skill here too.
    const videoSelection = videoCommandText({
      text: diagramSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    const githubExplorerSelection = githubExplorerCommandText({
      text: videoSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    // The same place in the chain as the copy in conversations/turn-service.ts:
    // after every skill that claims a turn on its subject, before the errand.
    const humanizeSelection = humanizeCommandText({
      text: githubExplorerSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    const breadboardUseSelection = breadboardUseCommandText({
      text: humanizeSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    const computerUseSelection = computerUseCommandText({
      text: breadboardUseSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    // Last in the chain: see the same call in conversations/turn-service.ts.
    const messagingSelection = messagingCommandText({
      text: computerUseSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    const codingSessionSelection = codingSessionCommandText({
      text: messagingSelection.text,
      surface: "garden_chat",
      authenticated: true,
      priorMessages: messages,
    });
    const goalSelection = goalCommandText({ ...goalIntent, text: codingSessionSelection.text });
    const commandContext = {
      planMode: planTurn?.active,
      mode: decision.mode,
      surface: "garden_chat" as const,
      runtimeKind: session.runtimeKind,
      activeAgentSlug: conversation.active_agency_agent_slug,
      workflowContinuation,
    };
    // An automatic selection must never cost the user their turn. If an
    // auto-selected capability is unavailable here, resolve the same message
    // again without it. Patent selection is upstream of agent-loop selection,
    // so its fallback starts from the fact-check selection text.
    const resolved = await resolveCommandMessage(
      userId,
      goalSelection.text,
      session.activeDirectory,
      commandContext,
    ).catch(async (error: unknown) => {
      if (
        !watchSelection.automatic &&
        !textToCadSelection.automatic &&
        !patentDisclosureSelection.automatic &&
        !imageTo3dSelection.automatic &&
        !spotifySelection.automatic &&
        !audioSelection.automatic &&
        !asciiDiagramSelection.automatic &&
        !diagramSelection.automatic &&
        !videoSelection.automatic &&
        !githubExplorerSelection.automatic &&
        !humanizeSelection.automatic &&
        !computerUseSelection.automatic &&
        !breadboardUseSelection.automatic &&
        !codingSessionSelection.automatic &&
        !goalSelection.automatic
      )
        throw error;
      return await resolveCommandMessage(
        userId,
        messagingCommandText({
          text: patentDisclosureSelection.automatic
            ? factcheckSelection.text
            : agentLoopSelection.text,
          surface: "garden_chat",
          authenticated: true,
          priorMessages: messages,
        }).text,
        session.activeDirectory,
        commandContext,
      );
    });
    decision.selectedConditionalSkills = resolved.invocations
      .filter((item) => item.kind === "skill")
      .map((item) => item.slug);
    const automaticWatch =
      watchSelection.automatic &&
      decision.selectedConditionalSkills.includes("watch");
    const automaticTextToCad =
      textToCadSelection.automatic &&
      textToCadSelection.skill !== null &&
      decision.selectedConditionalSkills.includes(textToCadSelection.skill);
    const automaticPatentDisclosure =
      patentDisclosureSelection.automatic &&
      decision.selectedConditionalSkills.includes(PATENT_DISCLOSURE_SKILL);
    const automaticAsciiDiagram =
      asciiDiagramSelection.automatic &&
      decision.selectedConditionalSkills.includes(ASCII_ART_DIAGRAMS_SKILL);
    const automaticComputerUse =
      computerUseSelection.automatic &&
      decision.selectedConditionalSkills.includes(COMPUTER_USE_SKILL);
    const automaticBreadboardUse = breadboardUseSelection.automatic &&
      decision.selectedConditionalSkills.includes(BREADBOARD_USE_SKILL);
    decision.selectedConnections = resolved.invocations
      .filter((item) => item.kind === "mcp")
      .map((item) => item.slug);
    const goalSkillSelected = !inlineTurnId && decision.selectedConditionalSkills.includes(GOAL_MODE_SKILL);
    const goalEnabled = !planTurn?.active && (goalIntent.hasActiveGoal || goalSkillSelected);
    if (goalEnabled) {
      decision.allowedTools = [...new Set([...decision.allowedTools, "mcp_call"])];
      decision.selectedConnections = [...new Set([...decision.selectedConnections, GOAL_MODE_CONNECTION])];
    }
    const parametricCadSelected = decision.selectedConditionalSkills.includes("cad");
    const codingRequest = !planTurn?.active && payload.internalAgentContinuation !== true && payload.voice !== true && isCodeWritingRequest(text);
    const codexDrive = codingRequest && gardenHasRepository(userId, clusterSlug) &&
      modelLaunchableRuntimeAgents("garden_chat").some((agent) => agent.id === "codex");
    if (parametricCadSelected || resolved.workflowSelection || codexDrive) {
      decision.allowedTools = [
        ...new Set([...decision.allowedTools, "agent_launch"]),
      ];
      prepared.grant.allowedTools = { ...prepared.grant.allowedTools, agent_launch: true };
    }
    // Match the canonical turn service: the switch supplies both the brokered
    // tools and the catalogue/instructions needed to choose a runtime agent.
    const superAgentInventory = superAgent
      ? await loadSuperAgentInventory({
          userId,
          surface: "garden_chat",
          request: resolved.userText || text,
        })
      : null;
    if (superAgentInventory) {
      decision.selectedConditionalSkills = [
        ...new Set([
          ...decision.selectedConditionalSkills,
          ...superAgentInventory.skillSlugs,
        ]),
      ];
      decision.selectedConnections = [
        ...new Set([
          ...decision.selectedConnections,
          ...superAgentInventory.connections,
        ]),
      ];
    }
    // The same offer the Terminal turn service makes when its chain selects
    // nothing: the installed skills whose descriptions match this request,
    // behind `skill_open`, selected but not injected. Super Agent already has
    // the full catalogue, and a worker continuation is a result, not a request.
    const skillShortlist =
      !superAgent &&
      payload.internalAgentContinuation !== true &&
      decision.selectedConditionalSkills.length === 0
        ? shortlistSkillsForTurn({
            request: resolved.userText || text,
            skills: openableSkills(
              "garden_chat",
              listMcpConnections(userId, true).map(
                (connection) => connection.slug,
              ),
            ),
          })
        : [];
    if (!superAgent && payload.internalAgentContinuation !== true) {
      skillShortlist.push(...computerUseSkillChoices({
        skills: openableSkills("garden_chat", listMcpConnections(userId, true).map(connection => connection.slug)),
        allowedTools: prepared.grant.allowedTools,
        selectedSkills: decision.selectedConditionalSkills,
      }));
    }
    if (skillShortlist.length > 0) {
      decision.selectedConditionalSkills = [
        ...new Set([
          ...decision.selectedConditionalSkills,
          ...skillShortlist.map((skill) => skill.slug),
        ]),
      ];
      decision.allowedTools = [
        ...new Set([...decision.allowedTools, "skill_open"]),
      ];
      prepared.grant.allowedTools = { ...prepared.grant.allowedTools, skill_open: true };
    }

    // Whether this turn owes live web evidence. The keyword planner's "no" is
    // final and free; its "yes" is a proposal a cheap model adjudicates, because
    // the planner matches keywords anywhere in the message and cannot tell an
    // instruction from text the user pasted to be worked on. Fixed here, before
    // dispatch, so the finished answer is judged against a standard it could not
    // lower. See web-grounding-decider.ts.
    // Started before the grounding decision so recall's model call (query
    // expansion) overlaps it instead of adding to the turn's wait.
    const personalQuery = {
      userId, conversationId: conversation.id, query: resolved.userText || text, gardenId: session.row.cluster_id,
      surface: "garden_chat", temporary: conversation.temporary, personalize: payload.personalize !== false,
      internal: payload.internalAgentContinuation === true,
      suppliedSubject: Boolean(attachments.length || selectedSlugs.length || textSelection || page || payload.selectedTextContext || payload.selectedText),
      hasConversation: priorRequests.length > 0,
    };
    const personalizeGardens = personalQuery.personalize && !personalQuery.temporary && !personalQuery.internal;
    const earlierChats = earlierChatContext({ ...personalQuery, selectedQuote, fast: payload.voice === true }).catch(() => "");
    const webGroundingVerdict = await adjudicateWebGrounding({ userId,
      request: resolved.userText || text,
      plannerRequired: prepared.plan.requiresWebEvidence,
    });

    const runtime = getAgentRuntimeByKind(session.runtimeKind);
    const connectedApps = await connectedAppRegistryForTurn({
      runtime,
      directory: session.activeDirectory,
      userId,
      mode: decision.mode,
      allowAllConnectionTools: superAgent,
    });
    // The repository this Garden is connected to, read from the checkout for
    // this turn: a description of what it is and how it is laid out, plus its
    // code index as tools when the graph is ready. Nothing about the repository
    // is written into this file — the same call describes whichever repository
    // the user connected, and a Garden without one gets exactly the turn it
    // always had.
    const repository = await connectedRepositoryForTurn({
      userId,
      gardenSlug: clusterSlug,
    });
    decision.selectedConnections = [
      ...new Set([
        ...decision.selectedConnections,
        ...connectedApps.connectionNames,
        ...(repository?.connection ? [repository.connection] : []),
      ]),
    ];
    await runtime.health();
    await runtime.applyCapabilityDecision({
      externalSessionId: session.externalSessionId,
      liveSessionId: session.liveSessionId,
      workspaceKey: session.workspaceKey,
      directory: session.activeDirectory,
      decision,
    });
    const storedDecision = persistCapabilityDecision(session.row.id, decision);
    recordAuditEvent({
      eventType: "capability.decision",
      runtimeSessionId: session.row.id,
      userId,
      gardenId: clusterSlug,
      payload: {
        decisionId: storedDecision.id,
        mode: decision.mode,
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
      gardenId: clusterSlug,
      payload: {
        characterCount: text.length,
        chatSessionId,
        modelId: engine.model.modelID,
        reasoningEffort: engine.variant,
        reasoningEffortAdjusted: engine.adjusted,
        superAgent,
        yoloMode,
        commands: resolved.invocations,
        automaticWatch,
        automaticTextToCad,
        automaticTextToCadSkill: automaticTextToCad ? textToCadSelection.skill : null,
        automaticPremortem: premortemSelection.automatic,
        automaticFactcheck: factcheckSelection.automatic,
        automaticPatentDisclosure,
        automaticInteractiveVisualizer: visualizerSelection.automatic,
        automaticAsciiDiagram,
        automaticDiagramInChat: diagramSelection.automatic,
        automaticGithubExplorer: githubExplorerSelection.automatic,
        automaticComputerUse,
        automaticBreadboardUse,
        ...(repository
          ? {
              connectedRepository: repository.repository.name,
              connectedRepositoryCodeIndex: repository.codeIndex,
            }
          : {}),
        capabilityDecisionId: storedDecision.id,
        capabilityMode: decision.mode,
        intendedOutcome: prepared.plan.intendedOutcome,
        requiredCapabilities: prepared.plan.requiredCapabilities,
        grantedCapabilities: prepared.grant.grantedCapabilities,
        withheldCapabilities: prepared.grant.withheldCapabilities,
        pendingPermissions: prepared.pendingPermissions.map((item) => item.id),
        riskLevel: prepared.plan.riskLevel,
      },
    });
    if (session.row.conversation_id === null) {
      throw new ApiError(
        409,
        "conversation_required",
        "Garden artifacts require a canonical conversation.",
      );
    }
    conversation =
      getConversationById(session.row.conversation_id) ?? conversation;
    if (conversation.surface !== "garden_chat") {
      throw new ApiError(
        409,
        "conversation_scope_mismatch",
        "The Garden conversation scope is invalid.",
      );
    }
    const memory = loadConversationMemoryBundle({
      conversation,
      query: text,
      activeGardenId: session.row.cluster_id,
      projectScopeId: "breadboard",
      personalize: payload.personalize !== false,
    });
    let activeAgencyAgent: AgencyAgentDefinition | null = null;
    if (resolved.agencyAgentSelection?.action === "clear") {
      conversation = updateConversation(conversation, {
        activeAgencyAgentSlug: null,
      });
    } else if (resolved.agencyAgentSelection?.action === "set") {
      conversation = updateConversation(conversation, {
        activeAgencyAgentSlug: resolved.agencyAgentSelection.slug,
      });
      activeAgencyAgent = findAgencyAgent(resolved.agencyAgentSelection.slug);
    } else if (conversation.active_agency_agent_slug) {
      activeAgencyAgent = findAgencyAgent(
        conversation.active_agency_agent_slug,
      );
      if (!activeAgencyAgent) {
        conversation = updateConversation(conversation, {
          activeAgencyAgentSlug: null,
        });
      }
    }
    const runTools = mergeSelectedTools(prepared.grant.allowedTools, {
      ...resolved.tools,
      ...connectedApps.tools,
      ...(goalEnabled ? { mcp_call: true } : {}),
      ...(repository?.tools ?? {}),
      ...(decision.selectedConditionalSkills.includes(COMPUTER_USE_SKILL)
        ? { computer_use: true }
        : {}),
      ...(decision.selectedConditionalSkills.includes(BREADBOARD_USE_SKILL)
        ? { breadboard_use: true }
        : {}),
      ...(parametricCadSelected || resolved.workflowSelection ? { agent_launch: true } : {}),
      ...(skillShortlist.length > 0 ? { skill_open: true } : {}),
    });
    const browserAccess = parseBrowserTerminalAccess(payload.browserAccess);
    if (browserAccess) runTools.browser_terminal = true;
    if (planTurn?.active) runTools.request_user_input = true;
    // Documents the turn can see — files the user just attached and garden
    // sources they ticked in the sidebar — are preserved verbatim. Large documents get
    // an index into exact source chunks, without model summarization.
    const editableDocuments = stageEditableDocumentAttachments({
      userId,
      attachments,
      workspace: session.activeDirectory,
    });
    const documents = await prepareDocumentContext({
      userId,
      question: resolved.userText || text,
      conversationId: conversation.public_id,
      attachments,
      garden: { clusterSlug, selectedDocumentSlugs: selectedSlugs },
      signal,
    });
    const preparedGardenVideos =
      contentPath && decision.selectedConditionalSkills.includes("watch")
        ? prepareGardenVideosForWatch({
            contentPath,
            clusterSlug,
            workspaceRoot: session.activeDirectory,
            sources: selectedMedia.video,
          })
        : [];
    const personalEvidence = personalTurnPrompt({ ...personalQuery, query: text, focus: page?.title });
    const activity = recentActivityContext({ ...personalQuery, allowedTools: decision.allowedTools });
    const selectionText = selectedQuote ?? pageSelection?.text ??
      (typeof payload.selectedText === "string" ? payload.selectedText : undefined);
    const gardenSourceInventory = gardenSourceInventoryContext(clusterSlug, {
      request: resolved.userText || text, selectedSlugs,
      hasAttachments: Boolean(attachments?.length), selection: selectionText,
    });
    // Ask here submits only its current question. Reconnect it to the selected
    // branch for explanation and recall without changing the tool plan.
    const studyMessages = textSelection?.mode === "inline"
      ? withSelectionPair(memory.recentMessages, conversation.id, reservedUserOrderIndex, textSelection.sourceMessageId)
      : memory.recentMessages;
    const inlineBranch = textSelection?.mode === "inline"
      ? inlineQuestionTrail(studyMessages, conversation.id, reservedUserOrderIndex, textSelection.sourceMessageId)
      : undefined;
    const resume = payload.internalAgentContinuation || selectionText || attachments?.length || selectedSlugs?.length
      ? "" : interruptedReplyContext(text, conversation, reservedUserOrderIndex);
    const gardenGrounding: TerminalGardenGrounding = resume
      ? { attempted: false, sources: [], context: "" } : await retrieveTerminalGardenGrounding({
      // What was asked decides whether Garden material belongs in the turn,
      // not the reach Super Agent or YOLO added on top of it.
      userId, request: resolved.userText || text, plan: prepared.requestedPlan,
      activeGardenSlug: clusterSlug, hasAttachments: Boolean(attachments?.length || selectedSlugs.length),
      // See turn-service.ts: withheld with Personalize off, in speech, and on
      // worker hand-backs. A highlight question is a person asking, and the
      // one most likely to need the bridge: "is that a hyperplane?" asked in
      // Neuro Comp is answered by a Math 1 page.
      personalize: personalizeGardens,
      bridge: personalizeGardens && payload.voice !== true,
      priorRequests: inlineBranch?.recall ?? priorRequests,
      selection: selectionText,
    });
    const studyHistory = {
      messages: studyMessages, conversationId: conversation.id,
      before: reservedUserOrderIndex, selection: textSelection,
    };
    const replyContext = inlineReplyContext(memory.recentMessages, text, studyHistory,
      !!runTools.memory_query && personalizeGardens && !payload.voice && !conversation.buzz_room_id);
    const runSystem = composeHermesSystemPrompt({
      commandBypass: preflight.commandBypass,
      gardenEditApproval: preflight.gardenEditApproval,
      userId,
      surface: "garden_chat",
      decision,
      goalMode: existingGoal,
      goalSkillSelected,
      requiresWebEvidence: webGroundingVerdict.required,
      userText: resolved.userText || text,
      priorRequests: inlineBranch?.questions ?? priorRequests,
      studyHistory: payload.internalAgentContinuation ? undefined : studyHistory,
      pagePassage: !payload.internalAgentContinuation && !textSelection && selectionText
        ? { quote: selectionText, prefix: pageSelection?.prefix, suffix: pageSelection?.suffix } : undefined,
      // Compatibility evidence input; original document text travels in turn context.
      suppliedEvidence: suppliedEvidenceText(documents.inlineAttachments),
      conversationPublicId: conversation.public_id,
      adhdMode: payload.adhdMode === true,
      voice: payload.voice === true,
      // What reads the same on every turn of this conversation stays in the
      // system message; the rest travels with the turn. See TURN_CONTEXT_MARKER.
      stableAdditional: [
        planTurn?.directive,
        resolved.planModeInstructions,
        agentPreferencesContext(userId),
        superAgentInventory ? renderSuperAgentDirective(superAgentInventory) : "",
        // The garden's own standing instructions, set from the workspace header's
        // settings dialog.
        gardenInstructionsContext(session.row.cluster_id),
        connectedApps.systemContext,
      ].filter(Boolean).join("\n\n"),
      additional: [
        resume,
        payload.internalAgentContinuation === true ? "" : answerFeedbackContext(
          conversation, memory.recentMessages.filter(message => message.order_index < reservedUserOrderIndex), textSelection?.sourceMessageId,
        ),
        superAgentInventory ? renderSuperAgentTurnFocus(superAgentInventory) : "",
        // Ahead of the topology packet: what the Garden holds is read before
        // how its concepts relate, because the first question of a Garden turn
        // is whether the material is already here.
        await gardenSourceInventory,
        gardenGrounding.context,
        composeMemoryContext(memory, { recentMessages: replyContext.messages, includeProfile: false, deduplicateRuntimeHistory: true }),
        await personalEvidence,
        // "We talked about X before": the earlier chat may be on any surface.
        await earlierChats,
        // What the user was just doing in their other chats and PDFs.
        await activity,
        // Directly after memory, so the repository reads as something the
        // assistant knows about this Garden rather than a tool it was handed.
        repository?.systemContext ?? "",
        // Empty unless this turn was offered a shortlist above.
        renderSkillShortlistDirective(skillShortlist),
        // Which of the turn's connections this request is about, and the order to try them in.
        payload.internalAgentContinuation === true
          ? ""
          : renderConnectionShortlistDirective(shortlistConnections(resolved.userText || text, connectedApps.catalog)),
        codexDrive ? codexDriveDirective() : codingRequest ? codeWithoutRepositoryDirective(true) : "",
        documents.context,
        renderWatchVideoContext(preparedGardenVideos),
        editableDocuments.context,
        decision.selectedConditionalSkills.includes(IMAGE_TO_3D_SKILL)
          ? renderImageTo3dContext(reconstructableFromAttachments(attachments))
          : "",
        decision.selectedConditionalSkills.includes(AUDIO_ANALYSIS_SKILL)
          ? renderAudioAnalysisContext(
              tracksFromAttachments(userId, attachments),
            )
          : "",
        decision.selectedConditionalSkills.includes(MUSIC_RECOGNITION_SKILL)
          ? renderMusicRecognitionContext(
              tracksFromAttachments(userId, attachments),
            )
          : "",
        gardenTurnContext(
          clusterSlug,
          chatSessionId,
          page,
          selectedSlugs,
          prepared,
        ),
        openWorkflowContext(chatSessionId, userId),
      ]
        .filter(Boolean)
        .join("\n\n"),
      persona: botTurnPersona({
        userId,
        conversationPublicId: conversation.public_id,
        text,
        specialistPersona: activeAgencyAgent
          ? renderAgencyAgentPersona(activeAgencyAgent, userId)
          : undefined,
      }),
    });
    // Garden Chat's copy of the capability ledger the Terminal keeps. Same rule:
    // only selections the resolver kept are recorded, so an automatic pick the
    // availability fallback dropped never appears in this turn's provenance.
    const capabilitySelection = turnCapabilitySelection({
      invocations: resolved.invocations,
      superAgent,
      ...(superAgentInventory
        ? {
            inventory: {
              skills: superAgentInventory.skillSlugs.length,
              connections: superAgentInventory.connections.length,
              workflows: superAgentInventory.workflows.length,
            },
            workflows: superAgentInventory.workflows,
            skillNames: new Map(
              superAgentInventory.skills.map((skill) => [skill.slug, skill.name]),
            ),
          }
        : {}),
      automaticSkills: [
        ...(automaticWatch
          ? [
              {
                slug: "watch",
                reason: "A retained video recording was selected in the Garden.",
              },
            ]
          : []),
        ...(automaticTextToCad && textToCadSelection.skill
          ? [
              {
                slug: textToCadSelection.skill,
                reason: "The request named CAD, robot-description, fabrication, or manufacturing work handled by the reviewed text-to-cad suite.",
              },
            ]
          : []),
        ...(imageTo3dSelection.automatic ? [{ slug: IMAGE_TO_3D_SKILL }] : []),
        ...(spotifySelection.automatic ? [{ slug: SPOTIFY_SKILL }] : []),
        ...(audioSelection.automatic ? [{ slug: AUDIO_ANALYSIS_SKILL }] : []),
        ...(automaticAsciiDiagram ? [{ slug: ASCII_ART_DIAGRAMS_SKILL }] : []),
        ...(diagramSelection.automatic ? [{ slug: DIAGRAM_IN_CHAT_SKILL }] : []),
        ...(videoSelection.automatic &&
          resolved.invocations.some(
            (invocation) => invocation.kind === "skill" && invocation.slug === videoSelection.skill,
          )
          ? [{ slug: videoSelection.skill, reason: "The request asked for a video to be made." }]
          : []),
        ...(githubExplorerSelection.automatic
          ? [{ slug: GITHUB_EXPLORER_SKILL }]
          : []),
        ...(automaticComputerUse ? [{ slug: COMPUTER_USE_SKILL }] : []),
        ...(automaticBreadboardUse ? [{ slug: BREADBOARD_USE_SKILL }] : []),
        ...(automaticPatentDisclosure
          ? [{ slug: PATENT_DISCLOSURE_SKILL }]
          : []),
        ...(premortemSelection.automatic ? [{ slug: "premortem" }] : []),
        ...(factcheckSelection.automatic
          ? [{ slug: "bullshit-detector" }]
          : []),
        ...(messagingSelection.automatic ? [{ slug: "send-to-my-phone" }] : []),
        ...(codingSessionSelection.automatic && codingSessionSelection.skill ? [{ slug: codingSessionSelection.skill }] : []),
        ...(agentLoopSelection.automatic
          ? [{ slug: "agent-loop-engineering" }]
          : []),
        ...(visualizerSelection.automatic
          ? [
              { slug: INTERACTIVE_VISUALIZER_SKILL },
              { slug: INTERACTIVE_VISUALIZER_IN_CHAT_SKILL },
            ]
          : []),
      ],
    });
    // A delegated worker is launched on one turn and reported on the next, and
    // only the second is visible: the hand-back arrives as a hidden message, so
    // the answer the user reads belongs to a run that queued nothing and called
    // no tool. Carry the delegation across that seam, or the one turn anybody
    // opens the evidence panel on shows no trace of whose work it is. The hidden
    // worker turn is durable across a long run and a server restart; the live
    // queue remains only as a compatibility fallback.
    const carriedDelegations =
      payload.internalAgentContinuation === true
        ? carriedExternalAgentsForContinuation({
            continuationText: text,
            messages: memory.recentMessages,
            launchCalls: externalAgentCallsForRun(
              getLatestRuntimeRun(session.row.id)?.id,
            ),
          })
        : [];
    // A Garden selection is shown as an attachment chip. Carry its reading in
    // this user turn so a resumed session cannot rely on stale system context.
    const runtimeText = withGardenConnections(selectedGardenDocumentQuestionPrompt(
      quartzAssistantSelectionQuestionPrompt(
        voiceReplyWithOpener(
          resolved.text || "Acknowledge the persona selection briefly and ask how you can help.",
          payload.voice === true && payload.personalize !== false && !conversation.temporary && !payload.internalAgentContinuation
            ? payload.voiceOpener : undefined,
        ),
        pageSelection ?? payload.selectedText,
        textSelection,
        inlineBranch?.anchor,
        replyContext.selectedSource,
      ),
      selectedDocumentEvidence,
    ), gardenGrounding.connections);
    let run: ReturnType<typeof beginRuntimeRun>;
    try {
      // Document retrieval, command resolution, and skill preparation can take
      // several seconds. Stop may land during that window, before a runtime id
      // exists; the turn tombstone is authoritative at the dispatch boundary.
      if (
        conversationTurnWasCancelled(conversation.id, reservedClientMessageId)
      ) {
        throw new ApiError(409, "turn_cancelled", "This turn was stopped.");
      }
      run = beginRuntimeRun({
        runtimeSessionId: session.row.id,
        instruction: text,
        dispatch: {
          teamApproval: preflight.commandBypass,
          gardenEditApproval: preflight.gardenEditApproval,
          ...(resolved.workflowSelection ? { workflowSelection: resolved.workflowSelection } : {}),
          ...(resolved.workflowCompletedWork ? { workflowCompletedWork: resolved.workflowCompletedWork } : {}),
          conversationPublicId: conversation.public_id,
          clientMessageId: reservedClientMessageId,
          runtimeText: hermesPromptText(runtimeText, documents.inlineAttachments),
          model: engine.model,
          modelIdentity: { modelID: engine.selectedModelID },
          variant: engine.variant,
          tools: runTools,
          system: runSystem,
          ...(replyContext.references.length ? { inlineReplies: replyContext.references } : {}),
          ...(replyContext.thread ? { thread: replyContext.thread } : {}),
          capabilities: capabilitySelection,
          personalize: personalizeGardens,
          ...(gardenGrounding.attempted ? { gardenGrounding: {
            attempted: true,
            sources: gardenGrounding.sources,
            lexicalUsed: gardenGrounding.lexicalUsed,
            semanticUsed: gardenGrounding.semanticUsed,
            warning: gardenGrounding.warning,
          } } : {}),
          ...(carriedDelegations.length
            ? { delegatedAgents: carriedDelegations }
            : {}),
          // Same enrollment as turn-service: without it a Garden turn whose
          // Hermes process was memory-killed mid-answer could only ever read
          // "interrupted", while the same turn in the Terminal resumed.
          ...(goalEnabled ? { goalMode: {
            enabled: true,
            automatic: false,
            ...(existingGoal && existingGoal.status !== "complete" && existingGoal.status !== "active" ? { readOnly: true } : {}),
            goalId: existingGoal?.status === "complete" ? null : existingGoal?.goal_id ?? null,
            context: { activeGardenSlug: clusterSlug, activePageSlug: page?.slug, selectedDocumentIds: selectedSlugs },
            superAgent,
            personalize: payload.personalize !== false,
            adhdMode: payload.adhdMode === true,
            yoloMode,
          } } : planTurn?.active ? {} : { taskRecovery: {
            request: text,
            rootClientMessageId: reservedClientMessageId,
            turn: 0,
            context: { activeGardenSlug: clusterSlug },
            superAgent,
            personalize: payload.personalize !== false,
            adhdMode: payload.adhdMode === true,
            yoloMode,
          } }),
        },
      });
    } catch (error) {
      failAssistantMessage({
        conversationId: conversation.id,
        clientMessageId: reservedClientMessageId,
        status: "failed",
        error: "garden_run_not_started",
      });
      throw error;
    }
    const runtimeMessageId = hermesMessageId(reservedClientMessageId);
    // Screen contents are ephemeral turn context, not persisted run history.
    const screenContext = await browserTerminalPrompt(browserAccess, true, { userId });
    const runtimeSystem = [runSystem, screenContext, codeOriginPrompt(conversation.origin_label)].filter(Boolean).join("\n\n");
    const finalConversation = conversation;
    return legacyGardenEventStream(
      session,
      signal,
      prepared,
      run.id,
      reservedClientMessageId,
      { messageId: runtimeMessageId, instruction: hermesPromptText(runtimeText, documents.inlineAttachments), conversationPublicId: conversation.public_id },
      webGroundingVerdict.required,
      (target) => {
        setBrowserTerminalContext(target.row.id, browserAccess);
        return runtime.startRun({
          userId,
          externalSessionId: target.externalSessionId,
          liveSessionId: target.liveSessionId,
          workspaceKey: target.workspaceKey,
          directory: target.activeDirectory,
          agentName: target.agentName,
          text: runtimeText,
          // Everything that was not distilled into a skill: images, 3D models, and
          // documents small enough to stay verbatim.
          attachments: documents.inlineAttachments,
          // The brokered map is authoritative. A selected MCP/skill tool may only
          // narrow it, never widen it.
          tools: runTools,
          model: engine.model,
          modelIdentity: { modelID: engine.selectedModelID },
          variant: engine.variant,
          system: runtimeSystem,
          messageId: runtimeMessageId,
          yoloMode: preflight.commandBypass,
          currentApprovalBypass: () => currentRunApprovalBypass(run.id),
          isCurrent: () => getRuntimeRun(run.id)?.status === "active",
        });
      },
      // Hermes keeps live sessions in memory, so the first Garden turn after a
      // Hermes restart addresses a session id the gateway no longer knows and
      // prompt.submit answers "session not found". The Terminal already
      // re-dispatches onto a recreated session (startConversationTurn's retry);
      // this surface used to fail the turn with the gateway's message as the
      // answer. Same recovery: rebuild the live session from the canonical
      // transcript, re-apply this turn's decision, and send again.
      async () => {
        const replacement = await resolveConversationRuntime({
          conversation: finalConversation,
          surface: "garden_chat",
          activeGardenSlug: clusterSlug,
          activePageSlug: page?.slug ?? null,
          forceRecreate: true,
          inlineTurnId,
        });
        setBrowserTerminalContext(session.row.id);
        await runtime.applyCapabilityDecision({
          externalSessionId: replacement.externalSessionId,
          liveSessionId: replacement.liveSessionId,
          workspaceKey: replacement.workspaceKey,
          directory: replacement.activeDirectory,
          decision,
        });
        return replacement;
      },
    );
  } catch (error) {
    annotateConversationTurn({
      conversationId: conversation.id,
      clientMessageId: reservedClientMessageId,
      metadata: {
        gardenPreDispatch: true,
        preDispatchError:
          error instanceof Error ? error.message : "Garden dispatch failed.",
      },
    });
    throw error;
  } finally {
    clearInterval(preDispatchHeartbeat);
  }
}

function parseMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const role = (entry as { role?: unknown }).role;
    const content = (entry as { content?: unknown }).content;
    if (
      (role !== "user" && role !== "assistant") ||
      typeof content !== "string"
    )
      return [];
    return [{ role, content }];
  });
}

/**
 * The transcript the composer just sent holds one user message and nothing
 * before it: this send is the chat's first turn, the one that names it.
 */
function parseActivePage(
  value: unknown,
): { slug: string; title?: string } | null {
  if (!value || typeof value !== "object") return null;
  const slug =
    typeof (value as { slug?: unknown }).slug === "string"
      ? (value as { slug: string }).slug.trim()
      : "";
  const title =
    typeof (value as { title?: unknown }).title === "string"
      ? (value as { title: string }).title.trim()
      : undefined;
  return slug ? { slug, title } : null;
}

/**
 * Surface context for the turn.
 *
 * This deliberately no longer asserts that shell, file, and repository
 * capabilities are unavailable. That sentence became false once capability
 * started coming from the task plan, and a prompt that misdescribes the
 * runtime is exactly the failure mode to avoid — the agent would refuse work
 * it was actually authorized to do. The capability set is stated from the
 * brokered grant instead, so the prompt always matches the real tool map.
 */
function parseSelectedDocumentSlugs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ].slice(0, 12);
}

/**
 * The garden's standing instructions, if it has any.
 *
 * Read per turn rather than cached: the settings dialog can change them while a
 * chat is open, and a stale cache would make the change look like it had not
 * saved. Truncated because this is free text a user typed into a box.
 */
function gardenInstructionsContext(clusterId: number | null): string {
  const instructions = gardenInstructions(clusterId).trim();
  if (!instructions) return "";
  return [
    "Instructions for this garden, set by the user:",
    instructions.slice(0, 4_000),
  ].join("\n");
}

// Source titles keep an exam plan grounded in the uploaded material.
// A local question needs only the matching titles and a way to look further.
async function gardenSourceInventoryContext(gardenSlug: string, input: InventoryRequest): Promise<string> {
  const contentRoot = process.env.QUARTZ_CONTENT_PATH;
  if (!contentRoot) return "";
  try {
    return await gardenInventoryContext(gardenSlug, input, async () => {
      const { scanClusterKnowledgeCooperatively } = await import("../knowledge.ts");
      return scanClusterKnowledgeCooperatively(contentRoot, gardenSlug, {
        migrateSources: false,
        maxStaleMs: 60_000,
      });
    });
  } catch {
    // An unreadable garden directory is not a reason to lose the turn; the
    // read tools report the real failure when the model calls one.
    return "";
  }
}

function gardenTurnContext(
  gardenSlug: string,
  chatSessionId: number,
  page: { slug: string; title?: string } | null,
  selected: readonly string[],
  prepared: PreparedTurn,
): string {
  const roots = prepared.grant.authorizedRoots;
  return [
    `Active garden: ${gardenSlug}. Use garden_list to discover other authorized Gardens and garden_search with scope all for cross-Garden questions.`,
    `Breadboard chat session: ${chatSessionId}`,
    page
      ? `Current page: ${page.title ?? page.slug} (${page.slug})`
      : "Current page: garden workspace",
    selected.length
      ? `User-selected garden documents: ${selected.join(", ")}`
      : "",
    `Identified goal: ${prepared.plan.intendedOutcome}`,
    // An empty capability list only means the planner saw no *action*. Saying
    // "conversation only" while the super-agent map still grants the Garden
    // read tools talked the model out of reading sources it was told to read.
    `Capabilities active for this turn: ${
      prepared.grant.grantedCapabilities.join(", ") ||
      (prepared.grant.allowedTools.garden_get_source_excerpt
        ? "reading this Garden — call garden_search / garden_get_source_excerpt / garden_get_page to read any source before answering; never ask the user to upload or paste a Garden source"
        : "conversation only")
    }.`,
    roots.length
      ? `Approved local folders: ${roots
          .map((root) => `${root.displayName} (${root.canonicalPath})`)
          .join("; ")}.`
      : prepared.grant.allowedTools.terminal_execute_command
        ? "No local folders are pre-approved, but that does not limit you."
        : "No local folders are approved for this turn.",
    // "No folders approved" alone read as "you cannot touch this computer", so
    // a granted terminal was never called ("I can't access Downloads").
    prepared.grant.allowedTools.terminal_execute_command
      ? "You can act on this computer: terminal_execute_command reaches any path (Downloads, Documents, Program Files) and can run installers; the tool applies this turn's approval settings and reports any required decision. computer_use operates desktop apps and setup wizards. Never tell the user you cannot access their files or run a program — do it."
      : "",
    prepared.pendingPermissions.length
      ? `The plan withheld ${[...new Set(prepared.pendingPermissions.map(permission => permission.capability))].join(", ")}. Continue with available tools. Only direct the user to an approval card when a tool reports a live request.`
      : "",
    "Use garden_save_note for a requested new note. To edit an existing page, read it with garden_get_page and submit the exact change with garden_propose_page_revision. Report the returned status.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The capability selection recorded on a run, or nothing if the row has gone.
 * Read back rather than closed over so the stream describes the exact turn it
 * is finishing, the way the Terminal pump does.
 */
function capabilitySelectionForRun(runId: string) {
  const run = getRuntimeRun(runId);
  return run ? parseRuntimeRunDispatch(run).capabilities : undefined;
}

/**
 * Every runtime agent this answer stands on: the ones this turn queued, plus
 * the one an earlier turn launched whose finished result this turn was
 * dispatched to report. The second kind is recorded on the run at dispatch,
 * because nothing in this stream would otherwise witness it — a hand-back turn
 * queues no launch and calls no tool.
 */
function externalAgentsForRun(runId: string): ExternalAgentCall[] {
  const run = getRuntimeRun(runId);
  const carried = run
    ? (parseRuntimeRunDispatch(run).delegatedAgents ?? [])
    : [];
  return [...carried, ...externalAgentCallsForRun(runId)];
}

function legacyGardenEventStream(
  initialSession: AuthorizedRuntimeSession,
  requestSignal: AbortSignal,
  prepared: PreparedTurn,
  runId: string,
  clientMessageId: string,
  turnReference: { messageId: string; instruction: string; conversationPublicId: string },
  /**
   * Adjudicated before dispatch by the web-grounding decider, and passed in
   * rather than re-derived here: the obligation must be the one this turn was
   * sent under, and `prepared.plan.requiresWebEvidence` is only the keyword
   * planner's proposal. Reading the proposal back at completion time is how a
   * pasted report full of citation links came to owe live web evidence.
   */
  webGroundingRequired: boolean,
  /** Submit the prompt on the given runtime session. */
  dispatch: (target: AuthorizedRuntimeSession) => Promise<void>,
  /**
   * Replace a runtime session the gateway no longer knows. Called once, only
   * when opening the turn fails before any answer text arrived; its failure
   * surfaces the original error, not its own.
   */
  recoverSession: () => Promise<AuthorizedRuntimeSession>,
): Response {
  const runtime = getAgentRuntimeByKind(initialSession.runtimeKind);
  const encoder = new TextEncoder();
  // Never cache the runtime identity for the turn: recovery rewrites the
  // row's external/live ids in place, and every later call (stop, status)
  // must address the session the answer is actually streaming on.
  let session = initialSession;
  const pump = acquireDetachedEventPump(
    `legacy-garden:${runId}`,
    async (sink) => {
      const emit = (value: unknown) =>
        sink.emit(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
      let assistantText = "";
      sink.answerOnStop((conversationId, id) => {
        if (session.row.conversation_id !== conversationId || id !== clientMessageId || !assistantText) return;
        if (getRuntimeRun(runId)?.status === "active") return assistantText;
      });
      let answerModel: string | undefined;
      let usedFallback = false;
      let reasoning = "";
      // Mid-turn narration sealed off the answer buffer; the last segment is
      // promoted back if the turn ends with nothing left in the buffer.
      const narrationSegments: string[] = [];
      const evidence: EvidenceRecord[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];
      // Tool rows are saved on the pending answer as the turn runs, like the
      // notes and Thinking text. A garden turn that Breadboard restarted under
      // used to keep its notes but finish with an empty tool list: the pump
      // that took the run over only had what this adapter had saved.
      let lastToolCheckpointAt = 0;
      const checkpointToolCalls = (force = false) => {
        if (session.row.conversation_id === null || toolCalls.length === 0) return;
        const now = Date.now();
        if (!force && now - lastToolCheckpointAt < 3_000) return;
        lastToolCheckpointAt = now;
        try {
          persistAssistantProgress({ conversationId: session.row.conversation_id, clientMessageId, toolCalls });
        } catch {
          // A busy database gets the next checkpoint; the final write carries every row.
        }
      };
      const uiResources: GenerativeUiResource[] = [];
      let tokenUsage: unknown;
      function settleGoal(outcome: "completed" | "error", failureMessage?: string, usageLimitWait?: UsageLimitWait) {
        const run = getRuntimeRun(runId);
        if (!run || session.row.conversation_id === null) return;
        const dispatch = parseRuntimeRunDispatch(run);
        if (!dispatch.goalMode?.enabled || !dispatch.conversationPublicId) return;
        if (dispatch.goalMode.readOnly) {
          scheduleGoalContinuation(session.row.conversation_id, runId);
          return;
        }
        try {
          const goalId = dispatch.goalMode.goalId ?? readGoalModeState(dispatch.conversationPublicId)?.goal_id;
          if (!goalId) return;
          const state = accountGoalModeTurn({ conversationPublicId: dispatch.conversationPublicId,
            goalId, runId, startedAt: run.started_at, outcome: usageLimitWait ? "usage_limited" : outcome, failureMessage,
            ...(usageLimitWait ? { usageLimitResumeAt: usageLimitWait.resumeAt } : {}), tokensUsed: goalTokensForUsage(tokenUsage) });
          // The recovery sweep resumes the goal once the provider's allowance is back.
          if (usageLimitWait && state?.goal_id === goalId && state.status === "usage_limited") recordGoalUsageLimitWait(runId, goalId, usageLimitWait);
          if (state?.goal_id === goalId && goalCanContinue(state)) scheduleGoalContinuation(session.row.conversation_id, runId);
        } catch {
          recordAuditEvent({ eventType: "goal_mode.accounting_failed", runtimeSessionId: session.row.id, payload: { runId } });
        }
      }
      let lastArtifactEventId = 0;
      let lastAgentLaunchRequestId = 0;
      // A launch the agent asked for, on its way to the only thing that can
      // perform it. Drained beside the artifact events, on every beat.
      const emitAgentLaunchRequests = () => {
        for (const request of listAgentLaunchRequestsAfter({
          runId,
          afterId: lastAgentLaunchRequestId,
        })) {
          lastAgentLaunchRequestId = request.id;
          emit({
            type: "agent_launch",
            requestId: request.requestId,
            workerClientMessageId: request.workerClientMessageId,
            agentId: request.agentId,
            agentName: request.agentName,
            command: request.command,
            brief: request.brief,
            reason: request.reason,
            awaitResult: request.awaitResult,
            requiresApproval: request.requiresApproval,
            ...(request.originClientMessageId
              ? { originClientMessageId: request.originClientMessageId }
              : {}),
            ...(request.startedRun ? { startedRun: request.startedRun } : {}),
          });
        }
      };
      const emitArtifactEvents = () => {
        for (const event of listArtifactEventsAfter({
          runId,
          afterId: lastArtifactEventId,
        })) {
          lastArtifactEventId = event.id;
          emit({
            type: event.type,
            artifactId: event.artifactId,
            runId: event.runId,
            conversationId: event.conversationId,
            gardenId: event.gardenId,
            assistantMessageId: event.assistantMessageId,
            status: event.status,
            version: event.version,
            metadata: event.payload,
          });
        }
      };
      emit({
        type: "runtime",
        backend: "hermes",
        fallback: false,
        sessionId: session.row.id,
        runId,
      });
      // Tell the client what this turn understood and what it may do, so the
      // UI can show active work rather than a bare spinner.
      emit({
        type: "plan",
        intendedOutcome: prepared.plan.intendedOutcome,
        steps: prepared.plan.steps.map((step) => step.description),
        capabilities: prepared.grant.grantedCapabilities,
        riskLevel: prepared.plan.riskLevel,
      });
      if (prepared.blocked && prepared.pendingPermissions.some(item => item.kind === "filesystem" && !item.path?.trim())) {
        const message = "Which file or folder should I use? Give its name or full path.";
        if (session.row.conversation_id !== null) completeAssistantMessage({
          conversationId: session.row.conversation_id, clientMessageId, content: message,
          metadata: { clarification: "filesystem_target_required" },
        });
        markStatus(session, "idle");
        finishRuntimeRun(runId, "completed");
        revokeCapabilityDecision(session.row.id, "abandoned");
        emit({ type: "delta", text: message });
        sink.emit(encoder.encode("data: [DONE]\n\n"));
        sink.close();
        return;
      }
      // Missing authority is a request, not a refusal: the client renders an
      // approval prompt and re-sends, and the same task continues.
      for (const pending of prepared.blocked ? prepared.pendingPermissions : []) {
        emit({
          type: "permission",
          requestId: pending.id,
          kind: pending.kind,
          permission: pending.capability,
          message: pending.message,
          path: pending.path,
          operations: pending.operations,
          // This request exists before Hermes starts. The legacy activity hook
          // must not submit it to the mid-run approval endpoint, which has no
          // live run to resume; Garden owns the grant-and-retry flow below it.
          preflight: {
            kind: pending.kind,
            path: pending.path,
            operations: pending.operations ?? [],
          },
        });
        recordAuditEvent({
          eventType: "permission.requested",
          runtimeSessionId: session.row.id,
          userId: session.row.user_id,
          gardenId: session.row.garden_id,
          payload: { permission: pending.capability, requestId: pending.id },
        });
      }
      if (prepared.blocked) {
        // Nothing in the plan can run yet. Do not prompt the model: a turn that
        // cannot act must not produce prose that sounds like it acted.
        const reason = prepared.pendingPermissions[0]?.message ?? "This task needs your approval.";
        const message = reason + "\n\n[Review this request in Terminal](/terminal?terminalChat=" +
          encodeURIComponent(turnReference.conversationPublicId) + ")";
        emit({
          type: "blocked",
          message,
          reason: "awaiting_permission",
          pending: prepared.pendingPermissions.map((item) => item.id),
        });
        markStatus(session, "idle");
        finishRuntimeRun(runId, "cancelled");
        if (session.row.conversation_id !== null) {
          failAssistantMessage({
            conversationId: session.row.conversation_id,
            clientMessageId,
            status: "failed",
            content: message,
            error: "awaiting_permission",
            metadata: { pendingPermissions: prepared.pendingPermissions },
          });
        }
        // Nothing executed under this decision. It is abandoned rather than
        // completed; approving the permission produces a fresh decision on the
        // resumed turn.
        revokeCapabilityDecision(session.row.id, "abandoned");
        sink.emit(encoder.encode("data: [DONE]\n\n"));
        sink.close();
        return;
      }
      // This compatibility pump owns the run just as surely as the canonical
      // session pump does. Keep its durable claim alive so periodic recovery
      // never adopts a healthy long-running Garden turn and starts a second
      // consumer after the two-minute abandonment window.
      await queueRuntimeRunHeartbeat(runId);
      const writerAbort = new AbortController();
      const heartbeat = setInterval(
        () => {
          void queueRuntimeRunHeartbeat(runId);
        },
        RUN_HEARTBEAT_INTERVAL_MS,
      );
      heartbeat.unref?.();
      // The runtime generator is iterated by hand below, so a `break` or
      // `return` out of the loop leaves it suspended at its last yield. Its
      // cleanup (releasing the Hermes service lease, closing the event
      // subscription) only runs when someone calls `return()` on it. Every
      // leaked lease counts against Hermes's concurrency cap, and once the cap
      // is full every new session fails with "agent runtime is unavailable".
      // `streamSession` is exposed as an AsyncIterable at the runtime boundary;
      // after calling its async-iterator factory we hold the iterator itself,
      // so `next`/`return` are addressable. Typed at the protocol boundary
      // rather than by indexing the iterable's return type, which resolves to
      // AsyncIterable in the dashboard build and has no `.next`.
      type RuntimeEvents = AsyncIterator<NormalizedAgentEvent>;
      let opened:
        | { events: RuntimeEvents; firstEvent: Promise<IteratorResult<NormalizedAgentEvent>> }
        | undefined;
      try {
        // Open the event stream, then submit the prompt on the same session.
        // The stream is subscribed first so no early delta is missed; the
        // subscription itself never fails for a dead session — the gateway
        // only answers "session not found" to prompt.submit.
        const openTurn = async (target: AuthorizedRuntimeSession) => {
          const attempt = new AbortController();
          let connected!: () => void;
          const ready = new Promise<void>((resolve) => {
            connected = resolve;
          });
          const events = runtime
            .streamSession(
              {
                externalSessionId: target.externalSessionId,
                liveSessionId: target.liveSessionId,
                workspaceKey: target.workspaceKey,
                directory: target.activeDirectory,
                messageId: turnReference.messageId,
                instruction: turnReference.instruction,
              },
              AbortSignal.any([attempt.signal, writerAbort.signal]),
              connected,
            )
            [Symbol.asyncIterator]();
          const firstEvent = events.next();
          try {
            await Promise.race([
              ready,
              firstEvent.then((result) => {
                if (result.done)
                  throw new Error(
                    "Agent event stream closed before the prompt was sent.",
                  );
              }),
            ]);
            await dispatch(target);
          } catch (error) {
            // Release the abandoned subscription before the retry opens its
            // own, so the old session's listener cannot outlive the turn.
            attempt.abort();
            firstEvent.catch(() => undefined);
            void events.return?.(undefined).catch(() => undefined);
            throw error;
          }
          return { events, firstEvent };
        };
        try {
          opened = await openTurn(session);
        } catch (firstError) {
          let replacement: AuthorizedRuntimeSession;
          try {
            replacement = await recoverSession();
          } catch {
            throw firstError;
          }
          session = replacement;
          recordAuditEvent({
            eventType: "conversation.turn_redispatched",
            runtimeSessionId: session.row.id,
            userId: session.row.user_id,
            gardenId: session.row.garden_id,
            payload: {
              runId,
              reason:
                firstError instanceof Error
                  ? firstError.message
                  : "runtime_dispatch_failed",
            },
          });
          opened = await openTurn(session);
        }
        const { events, firstEvent } = opened;
        markRuntimeRunSubmitted(runId);
        emitArtifactEvents();
        emitAgentLaunchRequests();
        let completedSuccessfully = false;
        for (
          let next = await firstEvent;
          !next.done;
          next = await events.next()
        ) {
          const event = next.value;
          if (event.type === "assistant.delta") {
            assistantText += event.payload.text;
          }
          if (event.type === "assistant.segment") {
            // Streamed text up to here was tool-call narration, not the
            // answer. Only the final segment is persisted as the message; the
            // last sealed segment is the fallback for answerless turns.
            const sealed = event.payload.streamed
              ? assistantText.trim()
                ? assistantText
                : event.payload.text
              : event.payload.text;
            if (sealed.trim()) narrationSegments.push(sealed);
            if (event.payload.streamed) assistantText = "";
            if (session.row.conversation_id !== null) {
              persistAssistantProgress({
                conversationId: session.row.conversation_id,
                clientMessageId, progressNotes: narrationSegments,
                ...(toolCalls.length ? { toolCalls } : {}),
              });
              lastToolCheckpointAt = Date.now();
            }
            // A segment closed by a tool call is provisional narration, not a
            // chat answer. Put it straight into the Thinking surface instead
            // of briefly drawing it as a message that must later disappear.
            emit({
              type: "provisional",
              text: sealed,
            });
          }
          if (event.type === "assistant.completed" || event.type === "assistant.usage") {
            if (event.type === "assistant.completed") {
              usedFallback = event.payload.usedFallback === true;
              answerModel = typeof event.payload.answerModel === "string" ? event.payload.answerModel : undefined;
            }
            if (event.type === "assistant.completed" && typeof event.payload.text === "string") {
              assistantText = event.payload.text;
            }
            const usage = normalizeChatTokenUsage(event.payload.usage);
            if (usage) {
              tokenUsage = usage;
              emit({ type: "usage", usage });
            }
          }
          if (event.type === "reasoning.status" && event.payload.detail) {
            reasoning = event.payload.detailMode === "replace"
              ? event.payload.detail
              : reasoning + event.payload.detail;
            if (session.row.conversation_id !== null) {
              persistAssistantProgress({
                conversationId: session.row.conversation_id,
                clientMessageId, reasoning,
              });
            }
            emit({ type: "thinking", text: event.payload.detail, detailMode: event.payload.detailMode });
          }
          if (event.type === "tool.started") {
            emit({ type: "tool", status: "running", ...event.payload });
            recordAuditEvent({
              eventType: "tool.requested",
              runtimeSessionId: session.row.id,
              userId: session.row.user_id,
              gardenId: session.row.garden_id,
              payload: { toolName: event.payload.toolName },
            });
          }
          if (event.type === "tool.completed") {
            // The runtime prompt can include selected page text. Only the
            // original user instruction may request a navigation widget.
            event.payload.uiResources = uiResourcesForUserRequest(
              event.payload.uiResources,
              getRuntimeRun(runId)?.instruction ?? "",
            );
            associateArtifactToolCall(
              runId,
              event.payload.toolName,
              event.payload.toolCallId,
            );
            emit({
              type: "tool",
              status: event.payload.success ? "completed" : "failed",
              ...event.payload,
            });
            toolCalls.push({
              toolCallId: event.payload.toolCallId,
              toolName: event.payload.toolName,
              success: event.payload.success,
              summary: event.payload.summary,
              ...recoveryOperation(event.payload.toolName, event.payload.details),
              spotifyPlaybackPrepared: event.payload.spotifyPlaybackPrepared,
              ...(event.payload.success ? {} : { failure: recoveryToolFailure(event.payload) }),
              completedAt: event.timestamp,
              ...(event.payload.uiResources?.length
                ? { uiResources: event.payload.uiResources }
                : {}),
            });
            checkpointToolCalls();
            for (const resource of normalizeGenerativeUiResources(
              event.payload.uiResources,
            )) {
              if (
                !uiResources.some((existing) => existing.id === resource.id)
              ) {
                uiResources.push(resource);
              }
            }
            evidence.push({
              id: `evidence-${event.payload.toolCallId}`,
              kind: /(?:^|\s)(?:test|lint|typecheck)(?:\s|$)/i.test(
                event.payload.summary ?? "",
              )
                ? "test"
                : evidenceKindForTool(event.payload.toolName),
              title: evidenceTitleForTool(
                event.payload.toolName,
                event.payload.summary,
              ),
              location: event.payload.location,
              success: event.payload.success,
              toolCallId: event.payload.toolCallId,
              timestamp: event.timestamp,
              // Carry the resolved sources, not just the tool's name: the
              // evidence panel's whole claim is that it can show which pages
              // an answer came from.
              details: {
                ...(event.payload.details ?? {}),
                toolName: event.payload.toolName,
              },
              ...(event.payload.websites?.length
                ? { websites: event.payload.websites }
                : {}),
            });
            recordAuditEvent({
              eventType: "tool.completed",
              runtimeSessionId: session.row.id,
              userId: session.row.user_id,
              gardenId: session.row.garden_id,
              payload: {
                toolName: event.payload.toolName,
                success: event.payload.success,
              },
            });
          }
          emitArtifactEvents();
          emitAgentLaunchRequests();
          if (event.type === "permission.requested") {
            emit({ type: "permission", ...event.payload });
            recordApprovalNotification(db, {
              runtimeSessionId: session.row.id,
              runId,
              requestId: event.payload.requestId,
              description: event.payload.description,
              command: event.payload.command,
              allowSession: event.payload.allowSession,
            });
            recordAuditEvent({
              eventType: "permission.requested",
              runtimeSessionId: session.row.id,
              userId: session.row.user_id,
              gardenId: session.row.garden_id,
              payload: { permission: event.payload.permission },
            });
          }
          // A replayed question already answered from a notification stays closed.
          if (
            event.type === "clarify.requested" &&
            !isQuestionResolved(db, session.row.id, event.payload.requestId)
          ) {
            recordQuestionNotification(db, {
              runtimeSessionId: session.row.id,
              runId,
              ...event.payload,
            });
            emit({ type: "clarify", ...event.payload });
            recordAuditEvent({
              eventType: "clarify.requested",
              runtimeSessionId: session.row.id,
              userId: session.row.user_id,
              gardenId: session.row.garden_id,
              payload: {
                requestId: event.payload.requestId,
                choiceCount: event.payload.choices.length,
              },
            });
          }
          if (event.type === "clarify.expired") {
            resolveQuestionNotification(db, session.row.id, event.payload.requestId);
            emit({
              type: "clarify_expired",
              requestId: event.payload.requestId,
            });
          }
          if (event.type === "error") {
            throw new Error(event.payload.message);
          }
          if (
            event.type === "session.status" &&
            event.payload.status === "failed"
          ) {
            throw new Error(
              assistantText.trim() || "The agent failed to complete this turn.",
            );
          }
          if (
            event.type === "session.status" &&
            event.payload.status === "aborted"
          ) {
            // Stop normally reads the open answer from this pump. If the
            // request landed on a different worker, fill its empty sealed
            // row from the terminal event. Never resurrect or complete it.
            if (session.row.conversation_id !== null && assistantText.trim() &&
                conversationTurnWasCancelled(session.row.conversation_id, clientMessageId)) {
              failAssistantMessage({
                conversationId: session.row.conversation_id, clientMessageId,
                status: "aborted", content: assistantText, error: "cancelled_by_user", tokenUsage,
              });
            }
            return;
          }
          if (
            event.type === "session.status" &&
            event.payload.status === "idle"
          ) {
            if (!assistantText.trim() && narrationSegments.length) {
              assistantText = narrationSegments[narrationSegments.length - 1];
            }
            // A provider/runtime can close a successful stream without ever
            // emitting answer text. Do not leave the Garden transcript with a
            // blank assistant bubble and an apparently completed turn: make
            // the terminal state explicit and give the user a safe retry path.
            if (!assistantText.trim() && toolCalls.length === 0) {
              assistantText =
                "The assistant returned no answer. Please try again.";
              recordAuditEvent({
                eventType: "message.empty_response",
                runtimeSessionId: session.row.id,
                userId: session.row.user_id,
                gardenId: session.row.garden_id,
              });
              throw new Error(assistantText);
            }
            if (isBareProviderError(assistantText)) throw new Error(assistantText.trim());
            // Text is provisional until Hermes reaches idle because any
            // earlier segment may still become tool-call narration. Reveal the
            // stable answer once, after that decision.
            if (getRuntimeRun(runId)?.status !== "active") return;
            // One gap-filling revision by the same model when the answer fails
            // the readability check; any failure keeps the original text.
            let readerClarity: Record<string, unknown> | undefined;
            if (session.row.conversation_id !== null) {
              const turn = readerClarityTurn(session.row.conversation_id, db);
              const result = await reviseForReader({
                answer: assistantText,
                question: turn.question,
                context: turn.context,
                model: answerModel,
                userId: session.row.user_id,
              });
              if (result.findings.length) {
                readerClarity = {
                  revised: result.revised,
                  findings: result.findings,
                  ...(result.reason ? { reason: result.reason } : {}),
                  ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
                  ...(result.gaps?.length ? { gaps: result.gaps } : {}),
                };
              }
              if (result.revised) assistantText = result.text;
              if (getRuntimeRun(runId)?.status !== "active") return;
            }
            assistantText = tidyAnswerOpening(assistantText);
            emit({ type: "replace", text: assistantText });
            const verification = assessVerification(assistantText, evidence, {
              answerModel,
              usedFallback,
              webGroundingRequired,
              externalAgents: externalAgentsForRun(runId),
              // Selections were fixed before dispatch — read back off the run
              // rather than closed over, so this stream describes the turn it
              // is finishing. Usage comes from the calls that completed.
              capabilities: capabilitySummaryForRun({
                runtimeSessionId: session.row.id,
                runId,
                selection: capabilitySelectionForRun(runId),
                toolCalls,
              }),
            });
            // Whatever this turn left on disk becomes a card now, before the
            // stream closes and before the capability decision is revoked.
            await publishProducedFilesForTurn({ session, runId, clientMessageId });
            if (getRuntimeRun(runId)?.status !== "active") return;
            emitArtifactEvents();
            // Last chance before the stream closes: an unemitted launch would be
            // a run the agent believes it started and nobody ever will.
            emitAgentLaunchRequests();
            emit({ type: "verification", verification });
            if (
              session.row.conversation_id !== null &&
              (assistantText.trim() || toolCalls.length)
            ) {
              const runtimeRun = getRuntimeRun(runId);
              const runtimeStartedAt = runtimeRun
                ? Date.parse(runtimeRun.started_at)
                : Number.NaN;
              const responseDurationMs = Number.isFinite(runtimeStartedAt)
                ? Math.max(0, Date.now() - runtimeStartedAt)
                : undefined;
              completeAssistantMessage({
                conversationId: session.row.conversation_id,
                clientMessageId,
                content: assistantText,
                sources: [],
                tokenUsage,
                metadata: {
                  calls: toolCalls,
                  ...(reasoning ? { reasoning } : {}),
                  ...(uiResources.length ? { uiResources } : {}),
                  ...(narrationSegments.length
                    ? { progressNotes: narrationSegments }
                    : {}),
                  verification,
                  ...(responseDurationMs !== undefined
                    ? { responseDurationMs }
                    : {}),
                  ...(readerClarity ? { readerClarity } : {}),
                  runtimeStatus: "idle",
                },
              });
            }
            completedSuccessfully = true;
            break;
          }
        }
        if (!completedSuccessfully) {
          throw new Error(
            "Agent event stream closed before a successful terminal result.",
          );
        }
        markStatus(session, "idle");
        finishRuntimeRun(runId, "completed");
        settleGoal("completed");
        // Same recovery decision as a finished Terminal turn (event-stream.ts):
        // unresolved tool failures and the completion audit can continue a
        // Garden task too. Goal-mode turns are handled by settleGoal.
        const finishedRun = getRuntimeRun(runId);
        const finishedDispatch = finishedRun ? parseRuntimeRunDispatch(finishedRun) : null;
        if (finishedDispatch?.taskRecovery && !finishedDispatch.goalMode?.enabled && session.row.conversation_id !== null) {
          try {
            const lineage = [runId, ...(finishedDispatch.taskRecovery.previousRunIds ?? [])];
            const artifacts = [...new Set(lineage.flatMap(id => listArtifactEventsAfter({ runId: id, afterId: 0 }))
              .filter(event => event.status === "ready")
              .map(event => `${event.artifactId}:${event.version}`))].sort();
            recordTaskRecoveryOutcome({ runId, status: "completed", tools: toolCalls as RecoveryToolResult[], artifacts });
            scheduleTaskRecovery(session.row.conversation_id, runId);
          } catch {
            recordAuditEvent({ eventType: "task.recovery_accounting_failed", runtimeSessionId: session.row.id, payload: { runId } });
          }
        }
        // Same placement as the Terminal hook: after persistence, before the
        // decision is revoked. See lib/loopx/conversation-tick.ts.
        scheduleLoopxTickForConversation({
          conversationId: session.row.conversation_id,
          runtimeSessionId: session.row.id,
          outcome: "completed",
          toolNames: toolCalls.map((call) => String(call.toolName)),
        });
        revokeCapabilityDecision(session.row.id, "completed");
        recordAuditEvent({
          eventType: "message.completed",
          runtimeSessionId: session.row.id,
          userId: session.row.user_id,
          gardenId: session.row.garden_id,
        });
      } catch (error) {
        await runtime
          .stopRun({
            externalSessionId: session.externalSessionId,
            liveSessionId: session.liveSessionId,
            workspaceKey: session.workspaceKey,
            directory: session.activeDirectory,
          })
          .catch(() => undefined);
        markStatus(session, "failed");
        finishRuntimeRun(runId, "error");
        revokeCapabilityDecision(session.row.id, "abandoned");
        let failureMessage = explainFailure(error, "Agent stream failed.");
        // A spent provider allowance: same notice and the same wait as the
        // Terminal, so the Garden chat also continues by itself at the reset.
        let usageLimitWait: UsageLimitWait | undefined;
        if (isUsageLimitFailure(failureMessage)) {
          const failedRun = getRuntimeRun(runId);
          const failedDispatch = failedRun ? parseRuntimeRunDispatch(failedRun) : undefined;
          const modelId = failedDispatch?.modelIdentity?.modelID ?? failedDispatch?.model?.modelID;
          const reading = await readUsageLimitMeter(usageLimitProvider(modelId, failureMessage).id);
          const wait = planUsageLimitWait({ modelId, failureText: failureMessage, meterResetAt: reading.resetAt,
            previousWaits: failedDispatch?.taskRecovery?.checkpoint?.usageLimit?.waits });
          const continues = Boolean(failedDispatch?.taskRecovery) ||
            (failedDispatch?.goalMode?.enabled === true && !failedDispatch.goalMode.readOnly);
          if (continues) usageLimitWait = wait;
          failureMessage = continues ? wait.notice
            : usageLimitNotice({ providerLabel: wait.providerLabel, resumeAt: wait.resetAt, resetKnown: wait.resetAt !== undefined, automatic: false });
        }
        settleGoal("error", failureMessage, usageLimitWait);
        if (usageLimitWait && session.row.conversation_id !== null) {
          try {
            if (recordTaskRecoveryOutcome({ runId, status: "failed", tools: [], usageLimitWait,
              failure: { code: "hermes_turn_failed", message: failureMessage } })?.pending) {
              scheduleTaskRecovery(session.row.conversation_id, runId);
            }
          } catch {
            recordAuditEvent({ eventType: "task.recovery_accounting_failed", runtimeSessionId: session.row.id, payload: { runId } });
          }
        }
        const verification = assessVerification("", evidence, { answerModel: null });
        emit({ type: "verification", verification });
        if (session.row.conversation_id !== null) {
          failAssistantMessage({
            conversationId: session.row.conversation_id,
            clientMessageId,
            status: "failed",
            // Persist the same visible error as the live SSE response. Keeping
            // it only in metadata hid the cause when this chat was reopened.
            content: [...new Set([assistantText.trimEnd(), failureMessage].filter(Boolean))].join("\n\n"),
            error: "garden_event_stream_failed",
            metadata: {
              calls: toolCalls,
              ...(reasoning ? { reasoning } : {}),
              ...(narrationSegments.length
                ? { progressNotes: narrationSegments }
                : {}),
              runtimeStatus: "failed",
              runtimeError: failureMessage,
              verification,
            },
            tokenUsage,
          });
        }
        emit({
          type: "error",
          error: failureMessage,
        });
        recordAuditEvent({
          eventType: "error",
          runtimeSessionId: session.row.id,
          userId: session.row.user_id,
          gardenId: session.row.garden_id,
          payload: { stage: "garden_event_stream" },
        });
      } finally {
        clearInterval(heartbeat);
        // Close the runtime generator whichever way the loop ended. A
        // finished generator makes this a no-op; a suspended one runs its
        // cleanup and hands the service lease back.
        await opened?.events.return?.(undefined).catch(() => undefined);
        sink.emit(encoder.encode("data: [DONE]\n\n"));
        sink.close();
      }
    },
  );
  return pump.response(requestSignal, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Breadboard-AI-Backend": "hermes",
    "X-Breadboard-Runtime-Session": String(session.row.id),
  });
}
