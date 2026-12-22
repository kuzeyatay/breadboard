import { voiceToolContract } from '../speech/voice-prompt.ts';
import { systemPromptText } from "../system-prompts/service.ts";
import { researchAnswerContract } from "../research/directive.ts";
import type { ResearchPlan } from "../research/types.ts";
import type { HermesSurface } from "./config.ts";
import type { CapabilityDecision } from "./capability-policy.ts";
import { loopStateSection } from "../loopx/governance.ts";
import { goalModeSection, type GoalModeState } from "../goal-mode.ts";
import { capsEmphasisSection } from "./caps-emphasis.ts";
import { isMcpAuthoringRequest, MCP_AUTHORING_TURN, MCP_INSTALLER_CONNECTION } from "./mcp-installer-context.ts";
import { BOT_CREATION_TURN, isWorkspaceBotRequest } from "./workspace-context.ts";
import { chatPlotGuide, replyDepthPolicy, replyKind, type ExplanationPassage } from "./explanation-turn.ts";
import { studyContinuity, type StudyHistory } from "../conversations/study-context.ts";
import { asksAboutSlides, directControl, onlyCurrentPrompt } from "../conversations/study-focus.ts";
import { boundPromptContext, COMPOSED_SYSTEM_PROMPT_LIMIT, HERMES_SYSTEM_PROMPT_LIMIT, TURN_CONTEXT_MARKER } from "./prompt-budget.ts";

export function chatCorePrompt(userId?: number | null): string {
  return [systemPromptText("chat-core", userId), systemPromptText("conversation-references", userId)].filter(Boolean).join("\n\n");
}

export function sourceReadingPolicy(question: string) {
  const visuals = "Stop when the text answers the question. Open an image only for a requested visual detail or a specific gap in the text.";
  if (/\b(?:lectures?|slides?|pdfs?|handouts?|chapters?)\b/i.test(question)
      && replyKind(question, [], true) === "overview") {
    return "Read supplied text or garden_get_source_excerpt view=markdown first, following nextOffset. For long works use view=page_index to find representative sections supporting the central point. " + visuals;
  }
  if ((asksAboutSlides(question) || /\b(?:page|slide|p\.)\s*#?\d+\b/i.test(question))
      && !/\b(?:every|all|list|each|whole|entire|complete|coverage)\b/i.test(question)) {
    return "Check the actual page. Reuse its text or read garden_get_source_excerpt view=markdown at its pdfPage. " + visuals;
  }
  if (!/\b(?:lectures?|slides?|pdfs?|handouts?|course|chapters?)\b/i.test(question)
    || !/\b(?:all|every|each|whole|cover(?:age|s|ed)?|list|entire|chronological|complete)\b/i.test(question)) return "";
  return "For PDF coverage, read garden_get_source_excerpt view=markdown across pages, following nextOffset. Use pdfPage and throughPage for ranges. Reuse verified reads. " + visuals;
}

/** Shared legacy style for routes outside the normal assistant loop. */
export function responseStylePrompt(userId?: number | null): string {
  return [systemPromptText("response-style", userId), systemPromptText("conversation-references", userId)].filter(Boolean).join("\n\n");
}

export function composeHermesSystemPrompt(input: {
  userId?: number | null;
  surface: HermesSurface;
  decision: CapabilityDecision;
  commandBypass?: boolean;
  gardenEditApproval?: boolean;
  additional?: string;
  /**
   * Context that reads the same on every turn of a conversation (inventories,
   * standing rules). It stays in the system message, ahead of the turn-context
   * marker, so the runtime can keep the provider's prompt cache warm.
   */
  stableAdditional?: string;
  persona?: string;
  /** The user's message for request-specific tool guidance and emphasis. */
  userText?: string;
  /** Plain submission without attachments, continuations or an active task. */
  standaloneRequest?: boolean;
  /** Recent user turns for short conversational follow-ups. Never appended here. */
  priorRequests?: readonly string[];
  /** Same conversation only. Project a relevant earlier step after the cached prefix. */
  studyHistory?: StudyHistory;
  /** A page selection can arrive without a saved chat-message reference. */
  pagePassage?: ExplanationPassage;
  /**
   * The conversation whose LoopX goal governs this turn. Passed by the surfaces
   * that can hold a long-running objective; omitting it composes without a
   * `loop_state` section, which is also what an ungoverned conversation gets.
   */
  conversationPublicId?: string | null;
  /**
   * Concise when the message was sent. `adhdMode` remains the transport
   * key for compatibility with clients that were already open during rename.
   */
  adhdMode?: boolean;
  /** Spoken replies keep the full agent loop, with a concise conversational style. */
  voice?: boolean;
  /** External messaging clients have no in-chat graph renderer. */
  inlinePlots?: boolean;
  /** The goal governing this conversation, when it already holds one. */
  goalMode?: GoalModeState | null;
  /**
   * The Goal skill was selected for this turn. With no state alongside it, this
   * is the turn that starts a goal and the section tells the model to create
   * one; with state, the goal already exists and the flag changes nothing.
   */
  goalSkillSelected?: boolean;
  /** Compatibility input; supplied evidence belongs in the turn context. */
  suppliedEvidence?: string;
  /** Compatibility input; explanations use the shared chat instructions. */
  explanationFocus?: boolean;
  /** The existing grounding decision, not mere availability of web tools. */
  requiresWebEvidence?: boolean;
  /** The existing classification for a web-grounded or tracked research turn. */
  researchPlan?: ResearchPlan | null;
}): string {
  const decision = input.decision;
  const readSystemPrompt = (id: string) => systemPromptText(id, input.userId);
  const sections = [chatCorePrompt(input.userId)];
  const turnPolicies: string[] = [];
  // Policies that vary each turn follow everything that does not. All policies
  // still accompany every applicable submission.
  const appendTurnPolicy = (policy: string) => turnPolicies.push(policy);
  if (decision.allowedTools.includes("garden_get_source_excerpt") && !input.voice)
    appendTurnPolicy(sourceReadingPolicy(input.userText ?? ""));
  if (decision.selectedConnections?.includes(MCP_INSTALLER_CONNECTION) && isMcpAuthoringRequest(input.userText ?? "")) {
    appendTurnPolicy(MCP_AUTHORING_TURN);
  }
  if (decision.allowedTools.includes("bot_manage") && isWorkspaceBotRequest(input.userText ?? "")) {
    appendTurnPolicy(BOT_CREATION_TURN);
  }
  if (input.adhdMode) sections.push(readSystemPrompt("concise-mode"));
  const voiceSection = input.voice ? readSystemPrompt("voice-conversation") : '';
  sections.push(readSystemPrompt(input.surface === "quartz_ai" ? "quartz-surface" : "chat-surface"));
  if (decision.mode === "scoped_implementation") sections.push(readSystemPrompt("scoped-implementation"));

  // These sections describe native output formats and tool protocols. They do
  // not plan, grade or rewrite the answer. Reasoning belongs to the main turn.
  const toolContracts: Array<[string, string]> = [
    ["garden_get_page_context", "garden-page-history"],
    ["garden_discover_sources", "garden-sources"],
    ["map_search", "geographic-grounding"],
    ["image_search", "image-results"],
    ["garden_get_source_figure", "garden-image-replies"],
    ["weather_forecast", "weather-results"],
    ["product_search", "product-search"],
    ["chat_search", "chat-search"],
    ["book_archive_search", "book-archive"],
    ["chat_send_message", "chat-coordination"],
    ["notifications_read", "notifications"],
    ["breadboard_process_status", "process-status"],
    ["breadboard_usage", "usage-status"],
  ];
  for (const [tool, contract] of toolContracts) {
    if (decision.allowedTools.includes(tool)) sections.push(readSystemPrompt(input.voice && voiceToolContract(contract) !== undefined ? `voice-${contract}` : contract));
  }
  if (decision.allowedTools.includes("websearch")) {
    if (input.requiresWebEvidence) appendTurnPolicy(readSystemPrompt("web-grounding"));
    // Keep source attribution guidance out of the cached prefix and quick lookups.
    const { researchPlan } = input;
    if (researchPlan && researchPlan.intent !== "simple_lookup" &&
        (input.requiresWebEvidence || decision.allowedTools.includes("research_begin"))) {
      appendTurnPolicy(researchAnswerContract(researchPlan));
    }
  }
  const capabilityContext = [
    "# server_capability_decision",
    ...(decision.allowedTools.includes("garden_propose_page_revision") ? [
      input.gardenEditApproval && input.surface !== "quartz_ai"
        ? "YOLO is on. For requested Garden Markdown edits, read the page and call garden_propose_page_revision directly. The owner's edit saves immediately. Use reviewOnly for a requested preview or an intentional large cut the tool flags for review."
        : "For requested Garden Markdown edits, read the page and use garden_propose_page_revision for review.",
      "Trust the tool result. Applied means saved, so summarize the change without asking for approval. Pending means awaiting review. If the source changed, reread it and retry the exact edit.",
    ] : []),
    ...(input.commandBypass && decision.allowedTools.includes("terminal_execute_command")
      ? ["Standing approval is active for terminal commands on this turn. Call terminal_execute_command and use its result. Only report waiting for approval when a tool reports a pending request."]
      : []),
    `Task classification: ${decision.mode}`,
    `Implementation required: ${decision.implementationRequired ? "yes" : "no"}`,
    `Authorized roots: ${decision.authorizedRoots.join(", ") || "none"}`,
    `Authorized path patterns: ${decision.authorizedPathPatterns.join(", ") || "none"}`,
    `Exact delete targets: ${decision.authorizedDeleteTargets?.join(", ") || "none"}`,
    `Allowed operations: ${decision.allowedOperations.join(", ") || "knowledge_work"}`,
    ...(decision.allowedTools.includes("workspace_write") ? [
      "This chat can read, create and edit files in its workspace on every turn. Use workspace_read, workspace_write and workspace_patch for that work.",
      ...(decision.allowedTools.includes("terminal_execute_command") ? [
        "For a local project outside the workspace, use terminal_execute_command. Its path and command approval controls apply.",
      ] : []),
      ...(decision.allowedTools.includes("speech_synthesize") ? [
        "When you assemble a video yourself (screencast, slide or app walkthrough with ffmpeg), voice it with speech_synthesize, never an OS voice (SAPI/System.Speech, say, espeak, pyttsx3). Keep the frame clean: no slide or step counters such as \"01 / 13\" or \"Demo 1 of 2\", no all-caps eyebrow or title text, no breadcrumb bars over the footage; sentence-case titles only where they help.",
      ] : []),
    ] : []),
    `Allowed command patterns: ${decision.allowedCommandPatterns.join(", ") || "none"}`,
    `Expires at: ${decision.expiresAt ?? "end of turn"}`,
    "This record describes authority; it does not grant anything beyond the tool controls.",
  ].join("\n");
  const loopState = loopStateSection(input.conversationPublicId, input.surface);
  // The pending objective frames the evidence. Keep the current question's
  // guidance closest to the answer, even after a long writing task.
  // Only this server position is read by history_context.py. Nothing is
  // removed from the stored history or from a new call on this turn.
  const omitOlderReads = input.standaloneRequest && !input.voice &&
    !input.requiresWebEvidence && !input.researchPlan && !input.suppliedEvidence &&
    !input.studyHistory?.selection && input.surface === "dashboard_terminal" &&
    (directControl(input.userText ?? "") || onlyCurrentPrompt(input.userText ?? ""));
  const turnHeader = [
    omitOlderReads && "<!-- breadboard:omit-prior-reads:v1 -->",
    capabilityContext, !input.voice && loopState,
  ].filter(Boolean).join("\n\n");
  if (input.voice && loopState) appendTurnPolicy(loopState);
  const goal = goalModeSection(input.goalMode ?? null, process.env, {
    skillSelected: input.goalSkillSelected === true,
    continuationPrompt: readSystemPrompt("goal-continuation"),
    budgetPrompt: readSystemPrompt("goal-budget"),
  });
  if (goal) appendTurnPolicy(goal);
  const shouted = capsEmphasisSection({ userText: input.userText });
  if (shouted) appendTurnPolicy(shouted);
  // Nearest the question, after evidence. Voice and Concise set their own length.
  if (!input.voice && !input.adhdMode) {
    const continuity = studyContinuity(input.userText ?? "", input.studyHistory);
    if (continuity) appendTurnPolicy(continuity);
    appendTurnPolicy(replyDepthPolicy(input.userText, input.priorRequests,
      input.surface === "garden_chat" || Boolean(input.studyHistory?.selection || input.pagePassage || input.suppliedEvidence || continuity),
      input.studyHistory?.selection ?? input.pagePassage, input.inlinePlots));
  }
  const ending = [
    input.persona?.trim() ?? "",
    !input.voice && input.inlinePlots !== false && chatPlotGuide(input.adhdMode),
    readSystemPrompt(input.voice ? "voice-artifacts" : "artifact-delivery"),
  ].filter(Boolean).join("\n\n");
  const policy = sections.filter(Boolean).join("\n\n");
  const voiceAuthority = input.voice ? capabilityContext : '';
  const turnPolicy = turnPolicies.filter(Boolean).join("\n\n");
  const composedLimit = Math.min(COMPOSED_SYSTEM_PROMPT_LIMIT,
    HERMES_SYSTEM_PROMPT_LIMIT - readSystemPrompt("runtime-base").length - 8_000);
  const stable = input.stableAdditional?.trim() ?? "";
  const context = boundPromptContext(input.additional?.trim() ?? "", composedLimit - policy.length - stable.length - turnHeader.length - TURN_CONTEXT_MARKER.length - ending.length - voiceSection.length - turnPolicy.length - 16);
  // Everything after the marker changes turn to turn: the grant (its expiry
  // alone differs every time), memory, retrieved evidence and per-request
  // policies. Hermes delivers that part on the current user message and keeps
  // only the part before it in the system message, so the system message and
  // the history behind it stay cached across turns. See
  // split_ephemeral_system_prompt in hermes-agent/agent/turn_context.py.
  if (!input.voice) {
    return [policy, stable, ending, TURN_CONTEXT_MARKER, turnHeader, context, turnPolicy].filter(Boolean).join("\n\n");
  }
  // Keep the spoken-turn contract after the large optional capability catalog.
  // Available tools must not turn a conversation into unsolicited investigation.
  // Changing grant expiry must not invalidate the stable capability catalog on
  // every spoken turn. Authority remains explicit and enforced at tool calls.
  return [policy, stable, context, turnPolicy, ending, voiceAuthority, voiceSection].filter(Boolean).join("\n\n");
}
