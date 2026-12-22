"use client";

import { chatQuestionSelections } from "@/lib/chat-text-selection";
import { closeInlineAnswer, openInlineAnswer, type InlineAnswerTree } from "@/lib/open-inline-answers";
import { IMPLEMENT_PLAN_COMMAND } from "@/lib/proposed-plan";
import { notificationMessageKeys } from "@/lib/chat-notification-visibility";
import { sendDesktopTabsCommand } from "@/lib/desktop-browser-tabs";
import { useBrowserInlineAnswer } from "./use-browser-inline-answer";
import { SuggestionEmptyStatePresence } from "./suggestion-presence";
import { BROWSER_REVEAL_TERMINAL_EVENT, type BrowserInlineNestedThread } from "@/lib/browser-inline-answer";

// Shared conversation UI for Hermes-backed surfaces. Renders streaming
// assistant output, reasoning, tool activity, source citations, permission
// prompts, an abort control, and error/reconnect state — without ever exposing
// raw internal event JSON. The dashboard terminal, garden chat, and Quartz panel
// all embed this so the runtime experience stays consistent and the surface
// wrappers stay thin.

import { voiceHostMessages } from "@/lib/speech/voice-host-messages";
import { delegatedResponsePresentation, isDelegationPrompt } from "@/lib/hermes/delegated-response";
import TurnEditReview, { TurnEditReviewsProvider } from "./turn-edit-review";
import LiveCodeChanges from "./live-code-changes";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import ChatMarkdown, {
  type ChatTextAnnotation,
} from "@/app/components/chat-markdown";
import ChatTimeSeparator from "@/app/components/chat-time-separator";
import { CourseCorrectionBubble } from "@/app/components/steered-assistant-response";
import { useSteerOnSend } from "./use-steer-on-send";
import ChatModelChangeSeparator from "@/app/components/chat-model-change-separator";
import ChatMessageAttachments from "@/app/components/chat-message-attachments";
import { reusableChatAttachments, visibleChatMessageText } from "@/lib/chat-attachments";
import ChatVideoLinkEmbeds from "@/app/components/chat-video-link-embed";
import AssistantComposer, {
  type ComposerAttachment,
} from "@/app/components/assistant-composer";

import { useTextHighlights } from "@/app/components/use-text-highlights";
import { TextHighlightSaveStatus } from "@/app/components/text-highlight-save-status";
import { applyAutoHumanizeOutcome, useAutoHumanize } from "@/app/components/humanizer/use-auto-humanize";
import { messageRewriteReview } from "@/app/components/humanizer/rewrite-status";
import { modelVerification } from "@/lib/hermes/evidence";
import { regenerateResponseText } from "@/app/components/chat/regenerate-response";
import AssistantMessageActions, {
  MessageActionsSlot,
  type AssistantResponseBranch,
} from "@/app/components/assistant-message-actions";
import {
  chatAutoScrollResponseKey,
  useChatAutoScroll,
  useChatVirtualBridge,
} from "@/app/components/use-chat-auto-scroll";
import VirtualizedMessageList from "@/app/components/chat/virtualized-message-list";
import {
  chatRowKey,
  estimateChatRowHeight,
} from "@/app/components/chat/chat-row-identity";
import type { AttachmentPreparation } from "../use-attachment-preparation";
import UploadTurnPreview from "../upload-turn-preview";
import BreadboardLoader from "@/app/components/breadboard-loader";
import ChatJumpToBottom from "@/app/components/chat-jump-to-bottom";
import { useComposerInset } from "@/app/components/chat/use-composer-inset";
import { useSmoothStreamText } from "@/app/components/chat/use-smooth-stream-text";
import { ReplyText, useLoadingTextReveal } from "@/app/components/loading-text-reveal";
import ChatDisclaimer from "@/app/components/chat/chat-disclaimer";
import SideChatSurface from "@/app/components/side-chat-surface";
import { useConfirmDialog } from "@/app/components/confirm-dialog";
import { chatAnswerReadingId } from "@/lib/chat-reading-dwell-client";
import ChatMessageRail, {
  type ChatMessageRailItem,
} from "@/app/components/chat-message-rail";
import ActivityPanel, { ClarificationCard } from "./activity-panel";
import { BotConversationProvider, BotConversationIdentity, MentionedBot } from "../bots/bot-conversation";
import InlineBrowserRun from "./inline-browser-run";
import InlineAgentBrowserRun from "./inline-agent-browser-run";
import InlineArtifactCards, {
  InlineArtifactCardsProvider,
  useInlineArtifactPrefetch,
} from "./inline-artifact-cards";
import { ARTIFACT_BROWSER_EVENT } from "./artifact-viewer";
import InlineProposalCards, { InlineProposalCardsProvider } from "./inline-proposal-cards";
import InlineConversationMap, {
  type InlineConversationMapKind,
} from "./inline-conversation-map";
import InlineSpotifyPlayer from "./inline-spotify-player";
import GenerativeUiRenderer from "./generative-ui-renderer";
import InteractiveAnswerWatcher, {
  answerSaved,
  InteractiveAnswerContent,
  useTurnCompanion,
} from "./interactive-answer-watcher";
import InlineDeepResearchRun from "./inline-deep-research-run";
import InlineMaxResearchRun from "./inline-max-research-run";
import { useMaxResearchProgress } from "./use-max-research-progress";
import InlineAgentReachRun from "./inline-agent-reach-run";
import InlineGetDocRun from "./inline-get-doc-run";
import InlineMeetingNotesRun from "./inline-meeting-notes-run";
import type { MeetingRecording } from "@/lib/meeting-notes/use-meeting-recorder";
import InlineDeepTutorRun from "./inline-deep-tutor-run";
import InlineMusicProducerRun from "./inline-music-producer-run";
import InlineCareerOpsRun from "./inline-career-ops-run";
import InlineOpenExecutiveRun from "./inline-openexecutive-run";
import InlineVibeTradingRun from "./inline-vibe-trading-run";
import InlineStockAnalystRun from "./inline-stock-analyst-run";
import InlineDeerFlowRun from "./inline-deer-flow-run";
import InlineTradingAgentsRun from "./inline-tradingagents-run";
import type { TradingAgentsRequest } from "@/lib/tradingagents/identity.ts";
import InlineOpenPlanterRun from "./inline-openplanter-run";
import InlineSocialsManagerRun from "./inline-socials-manager-run";
import InlineHardwareBlueprintRun from "./inline-hardware-blueprint-run";
import InlineParametricCadRun from "./inline-parametric-cad-run";
import InlineHyperframesRun from "./inline-hyperframes-run";
import InlineResource2SkillRun from "./inline-resource2skill-run";
import InlineMatraixRun from "./inline-matraix-run";
import InlineBoltSlidesRun from "./inline-bolt-slides-run";
import InlineClassroomRun from "./inline-classroom-run";
import InlineGodsEyeRun from "./inline-gods-eye-run";
import InlineOpenMontageRun from "./inline-openmontage-run";
import InlineOpenworkRun from "./inline-openwork-run";
import InlineOpenscienceRun from "./inline-openscience-run";
import InlinePraxistRun from "./inline-praxist-run";
import InlineInboxZeroRun from "./inline-inbox-zero-run";
import InlineVimaxRun from "./inline-vimax-run";
import InlineVoxDirectorRun from "./inline-vox-director-run";
import InlineMoneyPrinterRun from "./inline-money-printer-run";
import InlineLegalRun from "./inline-legal-run";
import InlineWardrobeRun from "./inline-wardrobe-run";
import InlineShortsRun from "./inline-shorts-run";
import InlineFormsmithRun from "./inline-formsmith-run";
import InlineVideoUseRun from "./inline-video-use-run";
import type { ShortsRequest } from "@/lib/shorts/identity.ts";
import type { FormsmithRequest } from "@/lib/shaper/identity.ts";
import InlineOpenCodeRun from "./inline-opencode-run";
import InlineRufloRun from "./inline-ruflo-run";
import ScheduledChatReceiptCard from "./scheduled-chat-receipt-card";
import { UserMessageText } from "./command-text";
import CollapsibleUserMessage from "@/app/components/chat/collapsible-user-message";
import { sentBubbleRef } from "@/lib/sent-message-entrance";
import SavePromptDialog from "./save-prompt-dialog";
import {
  restoreQueuedFollowUpDraft,
  useQueuedFollowUps,
} from "./queued-follow-ups";
import {
  DEFAULT_ASSISTANT_REASONING_EFFORT,
  type AssistantReasoningEffort,
} from "@/lib/assistant-reasoning";
import type { IntelligenceMode } from "@/lib/intelligence-modes";
import {
  externalAgentAbortUrls,
  externalAgentRunInFlight,
  isExternalAgentRunMessage,
  type AgentMessage,
  type ActivityItem,
  type AgentRunState,
  type ConnectionState,
  type ClarificationPrompt,
  type PermissionPrompt,
  type UseAgentSessionResult,
} from "./use-agent-session";
import type { HermesSurface } from "@/lib/hermes/config.ts";
import {
  productForAction,
  type GenerativeUiAction,
} from "@/lib/generative-ui/contracts.ts";
import { requiresGeographicGrounding } from "@/lib/map/grounding.ts";
import { spotifyPlayerAssistantIndex } from "@/lib/hermes/spotify-intent.ts";
import { assistantVisibleContent } from "@/lib/hermes/assistant-visible-content";
import type { LocalWorkflowSummary } from "@/lib/workflows/types";
import {
  externalAgentCardContent,
  type ExternalAgentTerminalResult,
} from "@/lib/conversations/external-agent-runs";
import { chatTimeSeparatorLabels } from "@/lib/chat-time-separators";
import {
  interleaveProgressNotes,
  indexCourseCorrections,
} from "@/lib/steered-response";
import InlineProgressNotes, { holdAnswer, ThinkingRow, TypeInAnswer } from "./inline-progress-notes";
import { useIntermediateResponses } from "./use-intermediate-responses";
import {
  applyBranchVariant,
  cloneMessages,
  createConversationBranch,
  messageBranchId,
  previousUserMessageIndex,
  retryTargetUserMessageIndex,
  type ConversationBranchGroup,
} from "./conversation-branches";
import { loadConversationBranches, saveConversationBranches } from "./conversation-branch-cache";
import {
  ChatSelectionMenu,
  InlineSelectionAnswerPopover,
  QuotedChatSelection,
  readRegionSelection,
  SelectableAssistantMarkdown,
  SelectionComposerContext,
  type ChatTextSelectionCandidate,
  type FloatingAnchorRect,
} from "@/app/components/chat-text-selection-ui";
import {
  chatTextSelectionsOverlap,
  appendMessageReply,
  removeMessageReply,
  wholeMessageReply,
  normalizeChatTextSelectionReference,
  type ChatTextSelectionReference,
} from "@/lib/chat-text-selection";
import { useStarredMessageJump, type StarredMessageTarget } from "../use-starred-message-jump";
import {
  DEFAULT_CHAT_HIGHLIGHT_COLOR,
  isChatHighlightColor,
  normalizeChatHighlightNote,
  type ChatHighlightColor,
} from "@/lib/chat-highlights";
import {
  delegatedAgentActivityLabelForMessage,
  delegatedAgentCompletedLabelForMessage,
  delegatedAgentOutcomeLabelForMessage,
  delegatedWorkersForMessage,
  interruptedDelegationMessage,
  delegatedWorkersOutcome,
  delegatedWorkersOutcomeNote,
  delegatedContinuationPreamble,
  delegatedThinkingUpdates,
  delegatedResearchProgressForMessage,
  delegatedAgentStartedAtForMessage,
  delegatedTurnCarriedDurationMs,
  delegatedTurnTotalUsage,
  supersededDelegationAssistantIndices,
  continuedAssistantIndices,
  continuedReplyParts,
  isExternalMessagingRow,
  mergeReplyParts,
} from "@/lib/hermes/super-agent-activity";

interface Props {
  starredMessageTarget?: StarredMessageTarget | null;
  messages: AgentMessage[];
  /** Saves turns answered outside the runtime; ChatGPT voice copies into the chat with it. */
  appendExternalAgentTurn?: UseAgentSessionResult["appendExternalAgentTurn"];
  connection: ConnectionState;
  /** Work performed by a document reader before the answer request is sent. */
  preparationLabel?: string;
  runState: AgentRunState;
  /**
   * A durable runtime run still owns this conversation even if the browser's
   * event stream disconnected and `runState` fell back to a terminal-looking
   * local state. The history rail already reads this authority from storage;
   * the open transcript and composer must read it too.
   */
  persistedRunActive?: boolean;
  /**
   * An external agent launch that has not reached the transcript yet. The turn
   * only becomes visible once its run id comes back, and the composer must
   * already be queueing during that window.
   */
  externalRunLaunching?: boolean;
  /**
   * A model-delegated worker is somewhere in its hand-off — queued behind the
   * turn that asked for it, starting, running, or finished and waiting to be
   * handed back. It is passed in rather than read off the transcript because
   * for most of that span there is nothing in the transcript to read: the run
   * has no card, no chat connection, and often no row of its own yet.
   */
  delegationInFlight?: boolean;
  /**
   * This chat is off the record. Only the transcript's appearance changes here:
   * what the user says is drawn on a broken outline, so the thing that will not
   * be kept looks unlike the thing that will. Every rule behind that promise
   * lives on the server.
   */
  temporaryChat?: boolean;
  personalizedSuggestions?: boolean;
  suggestionPageTitle?: string | null;
  suggestionPage?: import('@/lib/browser-terminal').SuggestionPage | null;
  /** Side chats may retain starred answers while staying out of history. */
  sideChat?: boolean;
  steerError: string | null;
  error: string | null;
  pendingPermission: PermissionPrompt | null;
  pendingClarification?: ClarificationPrompt | null;
  activities: ActivityItem[];
  input: string;
  onInputChange: (value: string) => void;
  /** Breadboard-owned actions emitted by typed generative UI renderers. */
  onGenerativeUiAction?: (action: GenerativeUiAction) => void;
  activeProductComparison?: {
    resourceId: string;
    productIds: readonly string[];
  } | null;
  /**
   * Lent by the owner when it needs to focus the composer itself — putting the
   * caret after an opener it just dropped in, for instance. Left out, the panel
   * keeps its own.
   */
  composerTextareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  onSubmit: (voice?: import('@/lib/speech/voice-request').VoiceRequestOptions) => void;
  /** Rendered directly above the composer — currently the agent-launch prompt. */
  beforeComposer?: ReactNode;
  webSelection?: { requestId: string; reference: ChatTextSelectionReference; conversationId?: string } | null;
  /** A document reader shares the panel's selection draft and answer controls. */
  selectionDraft?: {
    value: ChatTextSelectionReference | null;
    onChange: React.Dispatch<React.SetStateAction<ChatTextSelectionReference | null>>;
    onCancel?: (selection: ChatTextSelectionReference) => void;
  };
  sourceAnswer?: {
    selection: ChatTextSelectionReference;
    anchor: FloatingAnchorRect;
    loading?: boolean;
    error?: string | null;
    onClose: () => void;
    onDelete: () => void;
  };
  onRunWorkflow?: (workflow: LocalWorkflowSummary, input: string) => void | Promise<void>;
  onAskSelection?: (
    question: string,
    selection: ChatTextSelectionReference,
    attachments?: readonly ComposerAttachment[],
    voice?: import('@/lib/speech/voice-request').VoiceRequestOptions,
  ) => Promise<void>;
  /** When supplied, side answers have their own pending state and Stop. */
  onAbortInline?: (selectionId: string) => void;
  onSteer: (
    text: string,
    attachments: readonly ComposerAttachment[],
    textSelection?: ChatTextSelectionReference,
    /** Stable identity of this steer; a retry after a reload reuses it. */
    requestId?: string,
  ) => Promise<boolean>;
  /**
   * Whether a runtime run exists behind the working answer yet. No longer
   * gates Steer: `onSteer` (the session's `steer`) takes a correction at any
   * point of a working turn, shows it at once, and holds it until the run can
   * apply it; a turn that never gets a run sends it as the next message.
   */
  steerableRun?: boolean;
  /** Freeze reader context when a follow-up is queued, before it is dispatched. */
  captureQueuedAttachments?: () => ComposerAttachment[];
  onSendQueued: (
    text: string,
    attachments: readonly ComposerAttachment[],
    textSelection?: ChatTextSelectionReference,
  ) => Promise<void>;
  onEditMessage?: (
    messageIndex: number,
    text: string,
    branchGroupId: string,
    /** Attachments the person took off the message while editing it. */
    detachedAttachmentNames?: readonly string[],
  ) => void;
  onEditAssistantMessage?: (
    message: AgentMessage,
    content: string,
    verification?: AgentMessage["verification"],
    options?: { regenerate?: boolean },
  ) => Promise<boolean>;
  onSelectBranch?: (messages: AgentMessage[]) => void;
  /**
   * Remove one exchange — this message and the answer it produced — for good.
   * Absent on a transcript with nothing durable behind it to remove.
   */
  onDeleteMessage?: (
    message: AgentMessage,
    messageIndex: number,
  ) => void | Promise<unknown>;
  onAbort: () => void | Promise<void>;
  /** Stop also ends any pending delegated-agent hand-back owned by the surface. */
  onStopRequested?: (externalClientMessageIds: string[]) => void;
  /** A companion surface invokes the same complete cancellation as Stop. */
  stopControlRef?: React.RefObject<(() => void | Promise<void>) | null>;
  onPermissionDecision: (decision: "once" | "always" | "reject") => void;
  onClarificationAnswer?: (answer: string) => void;
  onRetryMessage?: (userMessageIndex: number, branchGroupId: string) => void;
  placeholder?: string;
  /** Clamp the model picker to the window (the PDF panel sits at the window's right edge). */
  viewportBoundedIntelligence?: boolean;
  emptyState?: React.ReactNode;
  /** The transcript is still being restored; show a loader, not the empty state. */
  loadingTranscript?: boolean;
  model?: string;
  models?: string[];
  onModelChange?: (model: string) => void;
  reasoningEffort?: AssistantReasoningEffort;
  onReasoningEffortChange?: (effort: AssistantReasoningEffort) => void;
  /** Modes the active model honours; forwarded straight to the composer. */
  intelligenceModes?: IntelligenceMode[];
  disabled?: boolean;
  onAddDocuments?: () => void;
  onOpenGardenChat?: (chatId: string) => void;
  onPasteFiles?: (files: File[]) => void | Promise<void>;
  attachmentPreparation?: AttachmentPreparation;
  attachments?: ComposerAttachment[];
  onRemoveAttachment?: (index: number) => void;
  onReplaceAttachment?: (index: number, attachment: ComposerAttachment) => void;
  /** Returns a queued message's files to the external composer owner for editing. */
  onRestoreQueuedAttachments?: (attachments: ComposerAttachment[]) => void;
  statusMessage?: string;
  compact?: boolean;
  sessionId?: string | null;
  botChat?: boolean;
  /**
   * The id assigned to the blank conversation currently on screen. Artifact
   * readiness must not turn that already-visible optimistic turn back into a
   * loading screen merely because its first send has just made it durable.
   */
  createdSessionId?: string | null;
  surface?: HermesSurface;
  /** Garden this panel belongs to; scheduled chats open inside it. */
  gardenSlug?: string | null;
  /** Active Agent TARS (browser operator) for this conversation, if selected. */
  browserAgent?: { id: string; name: string } | null;
  onClearBrowserAgent?: () => void;
  onSelectBrowserAgent?: () => void;
  /** Active Agent Browser (agent-browser runtime) for this conversation, if selected. */
  agentBrowserAgent?: { id: string; name: string } | null;
  onClearAgentBrowser?: () => void;
  onSelectAgentBrowser?: () => void;
  /** Active Agent Reach agent for this conversation, if selected. */
  agentReachAgent?: { id: string; name: string } | null;
  onClearAgentReach?: () => void;
  onSelectAgentReach?: () => void;
  getDocAgent?: { id: string; name: string } | null;
  onClearGetDoc?: () => void;
  onSelectGetDoc?: () => void;
  meetingNotesAgent?: { id: string; name: string } | null;
  onClearMeetingNotes?: () => void;
  onSelectMeetingNotes?: () => void;
  onMeetingRecorded?: (recording: MeetingRecording) => void;
  deepTutorAgent?: { id: string; name: string } | null;
  onClearDeepTutor?: () => void;
  onSelectDeepTutor?: () => void;
  musicProducerAgent?: { id: string; name: string } | null;
  careerOpsAgent?: { id: string; name: string } | null;
  onClearMusicProducer?: () => void;
  onClearCareerOps?: () => void;
  onSelectMusicProducer?: () => void;
  onSelectCareerOps?: () => void;
  openExecutiveAgent?: { id: string; name: string } | null;
  onClearOpenExecutive?: () => void;
  onSelectOpenExecutive?: () => void;
  vibeTradingAgent?: { id: string; name: string } | null;
  onClearVibeTrading?: () => void;
  onSelectVibeTrading?: () => void;
  stockAnalystAgent?: { id: string; name: string } | null;
  onClearStockAnalyst?: () => void;
  onSelectStockAnalyst?: () => void;
  deerFlowAgent?: { id: string; name: string } | null;
  onClearDeerFlow?: () => void;
  onSelectDeerFlow?: () => void;
  tradingAgentsAgent?: { id: string; name: string } | null;
  tradingAgentsSeed?: Partial<TradingAgentsRequest> | null;
  onClearTradingAgents?: () => void;
  onSelectTradingAgents?: () => void;
  onSubmitTradingAgents?: (request: TradingAgentsRequest) => void;
  shortsAgent?: { id: string; name: string } | null;
  shortsSeed?: Partial<ShortsRequest> | null;
  onClearShorts?: () => void;
  onSelectShorts?: () => void;
  onSubmitShorts?: (request: ShortsRequest) => void;
  formsmithAgent?: { id: string; name: string } | null;
  onClearFormsmith?: () => void;
  onSelectFormsmith?: () => void;
  onSubmitFormsmith?: (request: FormsmithRequest) => void;
  /** Active Deep Research agent for this conversation, if selected. */
  deepResearchAgent?: { id: string; name: string } | null;
  onClearDeepResearch?: () => void;
  onSelectDeepResearch?: () => void;
  /** Active OpenPlanter investigation agent for this conversation. */
  openPlanterAgent?: { id: string; name: string } | null;
  onClearOpenPlanter?: () => void;
  onSelectOpenPlanter?: () => void;
  /** The Socials Manager has no selectable agent; this only inserts its command token. */
  onSelectSocialsManager?: () => void;
  onSelectHardwareBlueprint?: () => void;
  onSelectParametricCad?: () => void;
  onSelectHyperframes?: () => void;
  onSelectResource2Skill?: () => void;
  onSelectMatraix?: () => void;
  onSelectBoltSlides?: () => void;
  onSelectClassroom?: () => void;
  onSelectGodsEye?: () => void;
  onSelectOpenMontage?: () => void;
  onSelectOpenwork?: () => void;
  onSelectOpenscience?: () => void;
  onSelectPraxist?: () => void;
  onSelectMaxResearch?: () => void;
  onSelectInboxZero?: () => void;
  onSelectVimax?: () => void;
  onSelectVoxDirector?: () => void;
  onSelectMoneyPrinter?: () => void;
  onSelectLegal?: () => void;
  onSelectWardrobe?: () => void;
  /** Active OpenCode agent for the repository linked to a Garden. */
  openCodeAgent?: { id: string; name: string } | null;
  onClearOpenCode?: () => void;
  onSelectOpenCode?: () => void;
  /** Active Codex coding agent for the repository linked to a Garden. */
  codexAgent?: { id: string; name: string } | null;
  onClearCodex?: () => void;
  onSelectCodex?: () => void;
  /** Active Ruflo hive-mind swarm for the repository linked to a Garden. */
  rufloAgent?: { id: string; name: string } | null;
  onClearRuflo?: () => void;
  onSelectRuflo?: () => void;
  onExternalAgentTerminal?: (
    clientMessageId: string,
    result: ExternalAgentTerminalResult,
  ) => void;
  /** A linked Video Use source was persisted onto its user turn. */
  onExternalAgentSourceReady?: () => void;
}

const INLINE_SELECTION_STORAGE_PREFIX = "breadboard:inline-selections:";
const DELETED_INLINE_SELECTION_STORAGE_PREFIX =
  "breadboard:deleted-inline-selections:";
const CHAT_HIGHLIGHT_STORAGE_PREFIX = "breadboard:chat-highlights:";

interface SavedChatHighlight extends Omit<ChatTextSelectionReference, "mode"> {
  color?: ChatHighlightColor;
  note?: string;
}

interface InlineSelectionThread {
  selection: ChatTextSelectionReference;
  question?: string;
  attachments?: ComposerAttachment[];
  answer?: string;
  reasoning?: string;
  progressNotes?: string[];
  pending: boolean;
  usage?: AgentMessage["usage"];
  responseDurationMs?: number;
  responseCompletedAt?: string;
  verification?: AgentMessage["verification"];
  startedAt?: string;
  /** The answer message's own id, so text inside the popover is selectable
   * and can host highlights and nested "Ask here" threads of its own. */
  answerMessageId?: string;
  starMessageId?: string;
  artifactMessageId?: string;
  /** The answer turn, for its interactive companion (OpenUI view or gadget). */
  clientMessageId?: string;
  uiResources?: AgentMessage["uiResources"];
  /** Every question asked on this highlight, oldest first (the last is this one). */
  attempts?: InlineSelectionThread[];
}

function normalizeInlineSelections(parsed: unknown): ChatTextSelectionReference[] {
  try {
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    return parsed.flatMap((value) => {
      const selection = normalizeChatTextSelectionReference(value);
      if (!selection || selection.mode !== "inline" || seen.has(selection.id)) {
        return [];
      }
      seen.add(selection.id);
      return [selection];
    });
  } catch {
    return [];
  }
}

function normalizeDeletedInlineSelectionIds(parsed: unknown): string[] {
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (value): value is string =>
      typeof value === "string" && value.length > 0 && value.length <= 160,
  );
}

function normalizeSavedChatHighlight(value: unknown): SavedChatHighlight | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const selection = normalizeChatTextSelectionReference({
    ...candidate,
    mode: "chat",
  });
  if (!selection) return null;
  const note = normalizeChatHighlightNote(candidate.note);
  return {
    id: selection.id,
    sourceMessageId: selection.sourceMessageId,
    start: selection.start,
    end: selection.end,
    quote: selection.quote,
    prefix: selection.prefix,
    suffix: selection.suffix,
    color: isChatHighlightColor(candidate.color)
      ? candidate.color
      : note ? undefined : DEFAULT_CHAT_HIGHLIGHT_COLOR,
    ...(note ? { note } : {}),
  };
}

function normalizeChatHighlights(parsed: unknown): SavedChatHighlight[] {
  try {
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    return parsed.flatMap((value) => {
      const highlight = normalizeSavedChatHighlight(value);
      if (!highlight || seen.has(highlight.id)) return [];
      seen.add(highlight.id);
      return [highlight];
    });
  } catch {
    return [];
  }
}

function messageSelectionSourceId(
  message: AgentMessage,
  messageIndex: number,
): string {
  return message.clientMessageId ?? message.id ?? `assistant-${messageIndex}`;
}

/**
 * A message paired with its position in the whole conversation. The rows the
 * transcript draws are a subset of the messages it holds, and everything the
 * row body does — editing, retrying, branching, "is this the newest answer" —
 * is expressed against the position in the full list, so it travels along.
 */
type TranscriptRow = { index: number; message: AgentMessage; replyParts?: number[] };

function externalAgentAbortTerminalResult(
  payload: unknown,
): ExternalAgentTerminalResult | null {
  if (!payload || typeof payload !== "object") return null;
  const direct = (payload as {
    terminal?: { outcome?: unknown; content?: unknown };
  }).terminal;
  if (
    direct &&
    ["completed", "failed", "aborted"].includes(String(direct.outcome)) &&
    typeof direct.content === "string"
  ) {
    return {
      outcome: direct.outcome as ExternalAgentTerminalResult["outcome"],
      content: direct.content,
    };
  }
  const run = (payload as {
    run?: {
      status?: unknown;
      result?: unknown;
      failure?: { message?: unknown };
    };
  }).run;
  if (!run || typeof run.status !== "string" || run.status === "running") {
    return null;
  }
  if (run.status === "completed") {
    return {
      outcome: "completed",
      content:
        typeof run.result === "string" && run.result.trim()
          ? run.result
          : "Research completed.",
    };
  }
  if (run.status === "failed") {
    return {
      outcome: "failed",
      content:
        typeof run.failure?.message === "string" && run.failure.message.trim()
          ? run.failure.message
          : "The research run failed.",
    };
  }
  if (run.status === "aborted") {
    return { outcome: "aborted", content: "Research was aborted." };
  }
  return null;
}

const transcriptRowKey = (row: TranscriptRow) =>
  chatRowKey(row.message, row.index);

const transcriptRowHeight = (row: TranscriptRow) =>
  row.message.modelChange
    ? 40
    : estimateChatRowHeight(row.message, { minimum: 88 });

/**
 * Decide whether this answer owes an inline native map from the request that
 * produced it. The map itself still reads only structured provider state; this
 * function decides presentation, never coordinates or route geometry.
 */
function inlineMapKindForAssistant(
  messages: AgentMessage[],
  assistantIndex: number,
): InlineConversationMapKind | null {
  // Delegated agents return their findings as hidden user-role messages. Those
  // findings are evidence, not a new request: prose such as "close to failure"
  // must never be reinterpreted as a request for nearby places.
  const userIndex = retryTargetUserMessageIndex(messages, assistantIndex);
  if (userIndex < 0) return null;
  const request = messages[userIndex];
  if (!request || request.role !== "user") return null;
  const priorRequests = messages
    .slice(0, userIndex)
    .filter(
      (message) =>
        message.role === "user" && message.internalAgentContinuation !== true,
    )
    .slice(-8)
    .map((message) => message.content);
  const assessment = requiresGeographicGrounding(request.content, {
    priorRequests,
  });
  if (!assessment.required) return null;
  if (
    assessment.asks.some((ask) =>
      ["route", "distance", "travel_time"].includes(ask),
    )
  ) {
    return "route";
  }
  if (
    assessment.asks.some((ask) =>
      ["recommendation", "proximity"].includes(ask),
    )
  ) {
    return "places";
  }
  return null;
}

export default function AgentRuntimePanel({
  starredMessageTarget,
  messages,
  appendExternalAgentTurn,
  connection,
  preparationLabel,
  runState,
  persistedRunActive = false,
  externalRunLaunching = false,
  delegationInFlight = false,
  temporaryChat = false,
  personalizedSuggestions = true,
  suggestionPageTitle,
  suggestionPage,
  sideChat = false,
  steerError,
  error,
  pendingPermission,
  pendingClarification = null,
  activities,
  input,
  onInputChange,
  onGenerativeUiAction,
  activeProductComparison = null,
  onSubmit,
  beforeComposer,
  selectionDraft,
  webSelection,
  sourceAnswer,
  onRunWorkflow,
  onAskSelection,
  onAbortInline,
  onSteer,
  captureQueuedAttachments,
  onSendQueued,
  onEditMessage,
  onEditAssistantMessage,
  onSelectBranch,
  onDeleteMessage,
  onAbort,
  onStopRequested,
  stopControlRef,
  onPermissionDecision,
  onClarificationAnswer,
  onRetryMessage,
  placeholder,
  viewportBoundedIntelligence = false,
  emptyState,
  loadingTranscript = false,
  model,
  models,
  onModelChange,
  reasoningEffort,
  onReasoningEffortChange,
  intelligenceModes,
  disabled,
  onAddDocuments,
  onOpenGardenChat,
  onPasteFiles,
  attachmentPreparation,
  attachments,
  onRemoveAttachment,
  onReplaceAttachment,
  onRestoreQueuedAttachments,
  statusMessage,
  compact,
  sessionId,
  botChat = false,
  createdSessionId = null,
  surface = "dashboard_terminal",
  gardenSlug = null,
  browserAgent,
  onClearBrowserAgent,
  onSelectBrowserAgent,
  agentBrowserAgent,
  onClearAgentBrowser,
  onSelectAgentBrowser,
  agentReachAgent,
  onClearAgentReach,
  onSelectAgentReach,
  getDocAgent,
  onClearGetDoc,
  onSelectGetDoc,
  meetingNotesAgent,
  onClearMeetingNotes,
  onSelectMeetingNotes,
  onMeetingRecorded,
  deepTutorAgent,
  onClearDeepTutor,
  onSelectDeepTutor,
  musicProducerAgent,
  careerOpsAgent,
  onClearMusicProducer,
  onClearCareerOps,
  onSelectMusicProducer,
  onSelectCareerOps,
  openExecutiveAgent,
  onClearOpenExecutive,
  onSelectOpenExecutive,
  vibeTradingAgent,
  onClearVibeTrading,
  onSelectVibeTrading,
  stockAnalystAgent,
  onClearStockAnalyst,
  onSelectStockAnalyst,
  deerFlowAgent,
  onClearDeerFlow,
  onSelectDeerFlow,
  tradingAgentsAgent,
  tradingAgentsSeed,
  onClearTradingAgents,
  onSelectTradingAgents,
  onSubmitTradingAgents,
  shortsAgent,
  shortsSeed,
  onClearShorts,
  onSelectShorts,
  onSubmitShorts,
  formsmithAgent,
  onClearFormsmith,
  onSelectFormsmith,
  onSubmitFormsmith,
  deepResearchAgent,
  onClearDeepResearch,
  onSelectDeepResearch,
  openPlanterAgent,
  onClearOpenPlanter,
  onSelectOpenPlanter,
  onSelectSocialsManager,
  onSelectHardwareBlueprint,
  onSelectParametricCad,
  onSelectHyperframes,
  onSelectResource2Skill,
  onSelectMatraix,
  onSelectBoltSlides,
  onSelectClassroom,
  onSelectGodsEye,
  onSelectOpenMontage,
  onSelectOpenwork,
  onSelectOpenscience,
  onSelectPraxist,
  onSelectMaxResearch,
  onSelectInboxZero,
  onSelectVimax,
  onSelectVoxDirector,
  onSelectMoneyPrinter,
  onSelectLegal,
  onSelectWardrobe,
  openCodeAgent,
  onClearOpenCode,
  onSelectOpenCode,
  codexAgent,
  onClearCodex,
  onSelectCodex,
  rufloAgent,
  onClearRuflo,
  onSelectRuflo,
  onExternalAgentTerminal,
  onExternalAgentSourceReady,
  composerTextareaRef: ownerComposerTextareaRef,
}: Props) {
  // Intermediate responses (Settings): progress notes also appear inline in
  // the transcript, Codex-style. The Thinking disclosure is unaffected.
  const intermediateResponses = useIntermediateResponses();
  const steerOnSend = useSteerOnSend();
  // The panel focuses the composer for its own reasons (asking about a
  // selection, opening an annotation). An owner that also puts text there —
  // picking an opener from the empty state — needs the same handle, so it may
  // lend one rather than the panel keeping its ref to itself.
  const fallbackComposerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerTextareaRef = ownerComposerTextareaRef ?? fallbackComposerTextareaRef;
  const handleGenerativeUiAction = useCallback(
    (action: GenerativeUiAction) => {
      const product = productForAction(action);
      if (!product) return;

      if (action.type === "product.find-similar") {
        onInputChange(
          `Find products similar to ${product.title} from ${product.merchant}.`,
        );
        window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
        return;
      }
      onGenerativeUiAction?.(action);
    },
    [composerTextareaRef, onGenerativeUiAction, onInputChange],
  );
  // A button inside an interactive answer drafts the follow-up; sending stays
  // the person's choice, so generated UI can never start a turn on its own.
  const handleGenerativeUiFollowUp = useCallback(
    (text: string) => {
      onInputChange(text);
      window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
    },
    [composerTextareaRef, onInputChange],
  );
  const copiedUserTimerRef = useRef<number | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [messageEditText, setMessageEditText] = useState("");
  // Attachments taken off the message being edited; they stay off the resend.
  const [detachedAttachmentNames, setDetachedAttachmentNames] = useState<string[]>([]);
  const [editingAssistantMessageId, setEditingAssistantMessageId] = useState<
    string | null
  >(null);
  const [assistantMessageEditText, setAssistantMessageEditText] = useState("");
  const [savingAssistantMessageId, setSavingAssistantMessageId] = useState<
    string | null
  >(null);
  const [regenerating, setRegenerating] = useState<{ index: number; error?: string } | null>(null);
  const [copiedUserId, setCopiedUserId] = useState<string | null>(null);
  const [promptToSave, setPromptToSave] = useState<string | null>(null);
  const {
    confirm: confirmMessageDeletion,
    confirmDialog: messageDeleteDialog,
  } = useConfirmDialog();
  const [stopRequestPending, setStopRequestPending] = useState(false);
  const stopRequestPendingRef = useRef(false);
  const stoppedTurnKeyRef = useRef<string | undefined>(undefined);
  const latestUserTurn = messages.findLast((message) => message.role === "user");
  const latestUserTurnKey = latestUserTurn?.clientMessageId ?? latestUserTurn?.id;
  const locallyStopped = stopRequestPending && stoppedTurnKeyRef.current === latestUserTurnKey;
  // Ask for this chat's artifacts as soon as it is selected, not after its
  // transcript has rendered, so the cards arrive with the messages.
  const artifactsReady = useInlineArtifactPrefetch({
    conversationId: surface !== "quartz_ai" ? sessionId : null,
  });
  const [branchGroups, setBranchGroups] = useState<
    Record<string, ConversationBranchGroup>
  >({});
  const [branchStorageSession, setBranchStorageSession] = useState<string | null>(null);
  const persistedBranchStructureRef = useRef<string | null>(null);
  const [selectionMenu, setSelectionMenu] =
    useState<ChatTextSelectionCandidate | null>(null);
  const [localComposerSelection, setLocalComposerSelection] =
    useState<ChatTextSelectionReference | null>(null);
  const composerSelection = selectionDraft ? selectionDraft.value : localComposerSelection;
  const setComposerSelection = selectionDraft?.onChange ?? setLocalComposerSelection;
  const [savedInlineSelections, setSavedInlineSelections, inlineHighlightSaveError] = useTextHighlights(
    sessionId ? `${INLINE_SELECTION_STORAGE_PREFIX}${sessionId}` : null, normalizeInlineSelections,
  );
  const [savedChatHighlights, setSavedChatHighlights, highlightSaveError] = useTextHighlights(
    sessionId ? `${CHAT_HIGHLIGHT_STORAGE_PREFIX}${sessionId}` : null, normalizeChatHighlights,
  );
  const [deletedInlineIds, setDeletedInlineIds, deletedHighlightSaveError] = useTextHighlights(
    sessionId ? `${DELETED_INLINE_SELECTION_STORAGE_PREFIX}${sessionId}` : null, normalizeDeletedInlineSelectionIds,
  );
  const deletedInlineSelectionIds = useMemo(() => new Set(deletedInlineIds), [deletedInlineIds]);
  const setDeletedInlineSelectionIds = useCallback((action: Set<string> | ((previous: Set<string>) => Set<string>)) => {
    setDeletedInlineIds(previous => [...(typeof action === "function" ? action(new Set(previous)) : action)]);
  }, [setDeletedInlineIds]);
  const [openInlineAnswers, setOpenInlineAnswers] = useState<Array<{
    id: string;
    anchor: FloatingAnchorRect;
    newQuestion?: number;
  }>>([]);
  // Which earlier question/answer pair a highlight shows; absent = the newest.
  const [inlineAttemptChoice, setInlineAttemptChoice] = useState<Record<string, number>>({});
  const [inlineSelectionRunId, setInlineSelectionRunId] = useState<
    string | null
  >(null);
  const [webHighlightDeleteFailure, setWebHighlightDeleteFailure] = useState<ChatTextSelectionReference | null>(null);
  const streaming =
    !locallyStopped && (
      persistedRunActive ||
      connection === "streaming" ||
      connection === "connecting" ||
      connection === "waiting"
    );
  const activeRun =
    !locallyStopped && (
      persistedRunActive ||
      runState === "submitting" ||
      runState === "connecting" ||
      runState === "running" ||
      runState === "waiting_for_permission" ||
      runState === "steering" ||
      runState === "stopping"
    );
  // External agents run outside `runState`, so without this the conversation
  // would look free while a blueprint, research or coding card is still
  // working, and the next message would overtake it instead of queueing.
  const externalRunActive =
    !locallyStopped && (
      externalRunLaunching ||
      delegationInFlight ||
      messages.some(externalAgentRunInFlight)
    );
  const runInFlight = activeRun || externalRunActive;
  // A transcript still being restored holds follow-ups too. Keeping this
  // separate from `runInFlight` avoids offering Stop for a history request,
  // while the queue remains visible and drains as soon as loading settles.
  const visibleConversationJustCreated =
    Boolean(sessionId) && sessionId === createdSessionId;
  // A saved-message jump needs its transcript immediately; artifact cards can
  // finish loading in their provider without holding the navigation hostage.
  const [selectionMessageTarget, setSelectionMessageTarget] = useState<StarredMessageTarget | null>(null);
  const openingStarredMessage = starredMessageTarget?.chatId === sessionId;
  const conversationLoading =
    loadingTranscript || (!visibleConversationJustCreated && !openingStarredMessage && !artifactsReady);
  const transcriptReveal = useLoadingTextReveal(conversationLoading);
  const queueHeld = conversationLoading || runInFlight;
  // Messages typed while the conversation is working queue here; each can be
  // applied to the active chat turn as a course correction, and whatever is
  // still queued when the run settles is sent as ordinary follow-ups.
  const { queueFollowUp, steerNext, headerContent: queuedFollowUpsHeader } =
    useQueuedFollowUps({
      conversationKey: sessionId ?? null,
      runInFlight: queueHeld,
      // The session takes a steer at any point of a working chat turn and
      // holds it until the runtime can apply it, so Steer never has to wait
      // for the run id here.
      steerableRunActive: activeRun,
      steerHolds: true,
      messages,
      stopping: runState === "stopping",
      externalRunActive,
      onSteer,
      onRestoreDraft: (text, queuedAttachments, selection) => {
        restoreQueuedFollowUpDraft(text, onInputChange, composerTextareaRef);
        onRestoreQueuedAttachments?.([...queuedAttachments]);
        setComposerSelection(selection ?? null);
      },
      onSendQueued,
    });
  // Until the transcript has landed there is no history to answer against, and
  // the arriving one would overwrite whatever a direct turn had already put on
  // screen. Destructive/direct actions stay locked; the composer instead adds
  // typed messages to the held queue above it.
  const conversationLocked = Boolean(disabled) || conversationLoading;
  const implementPlan = useCallback(() => queueFollowUp(IMPLEMENT_PLAN_COMMAND, []), [queueFollowUp]);
  // The composer's stop has to reach whatever is actually working. A Hermes
  // turn is stopped through the session; an external agent runs outside that
  // state machine and is stopped at its own endpoint. Both can be true when a
  // run was delegated mid-turn, so this stops everything in flight rather than
  // picking one — a stop button that stops only some of a busy conversation
  // reads as broken.
  const externalStops = useMemo(() => {
    const stops = new Map<
      string,
      { url: string; clientMessageId?: string }
    >();
    for (const message of messages) {
      if (!externalAgentRunInFlight(message)) continue;
      for (const url of externalAgentAbortUrls([message])) {
        stops.set(url, { url, clientMessageId: message.clientMessageId });
      }
    }
    return [...stops.values()];
  }, [messages]);
  /**
   * Fire the cancellations. Extracted because a stop can be asked for before
   * anything exists to cancel, and the deferred sweep below has to send exactly
   * the same requests the click would have sent.
   */
  const abortExternalRuns = useCallback(
    async (stops: ReadonlyArray<{ url: string; clientMessageId?: string }>) =>
      Promise.all(
        stops.map(async ({ url, clientMessageId }) => {
        try {
          const response = await fetch(url, { method: "POST" });
          const payload = await response.json().catch(() => null);
          if (
            !response.ok ||
            (payload &&
              typeof payload === "object" &&
              (payload as { ok?: unknown }).ok === false)
          ) {
            return false;
          }
          // Agents may return their authoritative terminal snapshot from
          // abort. Consume it here so a hidden delegated card is not the only
          // thing capable of releasing Stop and persisting an already-settled
          // run. The legacy Deep Research response is normalized by the same
          // helper below.
          if (clientMessageId) {
            const terminal = externalAgentAbortTerminalResult(payload);
            if (terminal) onExternalAgentTerminal?.(clientMessageId, terminal);
          }
          return true;
        } catch {
          return false;
        }
      }),
      ),
    [onExternalAgentTerminal],
  );

  /**
   * A stop asked for before the run exists.
   *
   * The composer used to keep its send button through the dispatch window, on
   * the reasoning that a square which cancels nothing is worse than no square.
   * In practice a long research launch takes seconds, and a person who has
   * decided to stop wants to say so once, not watch for the button to appear.
   * So the square is offered immediately and the request is held here until
   * there is a run to spend it on.
   */
  const awaitingStopRef = useRef<Set<string> | null>(null);

  const stopCompletionRef = useRef<Promise<void> | null>(null);
  const stopEverything = useCallback(() => {
    // State updates land on the next render; the ref makes the click lock
    // synchronous so a double-click cannot dispatch a second cancellation.
    if (stopRequestPendingRef.current && stoppedTurnKeyRef.current === latestUserTurnKey) return stopCompletionRef.current ?? undefined;
    stopRequestPendingRef.current = true;
    stoppedTurnKeyRef.current = latestUserTurnKey;
    setStopRequestPending(true);
    onStopRequested?.(
      externalStops.flatMap(({ clientMessageId }) =>
        clientMessageId ? [clientMessageId] : [],
      ),
    );
    const parentStopped = onAbort();
    composerTextareaRef?.current?.focus();
    if (!activeRun && externalStops.length === 0) {
      // Still dispatching. Keep the request standing rather than dropping it.
      awaitingStopRef.current = new Set(messages.flatMap((message) =>
        message.clientMessageId ? [message.clientMessageId] : [],
      ));
      return stopCompletionRef.current = Promise.resolve(parentStopped);
    }
    for (const { clientMessageId } of externalStops) {
      if (clientMessageId) onExternalAgentTerminal?.(clientMessageId, {
        outcome: "aborted", content: "Stopped by the user.",
      });
    }
    return stopCompletionRef.current = Promise.all([parentStopped, abortExternalRuns(externalStops)]).then(() => undefined);
  }, [
    activeRun,
    abortExternalRuns,
    externalStops,
    onAbort,
    onStopRequested,
    latestUserTurnKey,
    composerTextareaRef,
    onExternalAgentTerminal,
    messages,
  ]);
  useEffect(() => {
    if (stoppedTurnKeyRef.current === latestUserTurnKey) return;
    stopRequestPendingRef.current = false;
    setStopRequestPending(false);
  }, [latestUserTurnKey]);
  useEffect(() => {
    stopRequestPendingRef.current = false;
    setStopRequestPending(false);
    awaitingStopRef.current = null;
  }, [sessionId]);
  useEffect(() => {
    if (!stopControlRef) return;
    stopControlRef.current = stopEverything;
    return () => { if (stopControlRef.current === stopEverything) stopControlRef.current = null; };
  }, [stopControlRef, stopEverything]);
  // Connection startup is cancellable even before a run id reaches this view.
  const canStop = activeRun || streaming || externalStops.length > 0 || externalRunActive;

  // Spend a stop that was asked for while the launch was still in flight, as
  // soon as there is something to spend it on.
  useEffect(() => {
    if (!awaitingStopRef.current || externalStops.length === 0) return;
    const stoppedRuns = externalStops.filter(({ clientMessageId }) =>
      clientMessageId && awaitingStopRef.current?.has(clientMessageId),
    );
    if (stoppedRuns.length === 0) return;
    for (const { clientMessageId } of stoppedRuns) {
      awaitingStopRef.current.delete(clientMessageId!);
      onExternalAgentTerminal?.(clientMessageId!, { outcome: "aborted", content: "Stopped by the user." });
    }
    void abortExternalRuns(stoppedRuns);
  }, [abortExternalRuns, externalStops, onExternalAgentTerminal]);

  // A launch that failed before producing a run leaves the request stranded;
  // clear it so the composer is usable again rather than stuck on a dead square.
  useEffect(() => {
    if (!externalRunLaunching && !delegationInFlight && externalStops.length === 0) {
      awaitingStopRef.current = null;
    }
  }, [externalRunLaunching, delegationInFlight, externalStops.length]);
  const maxResearchProgress = useMaxResearchProgress(messages);
  const lastAssistantIndex = messages.reduce(
    (lastIndex, message, index) =>
      message.role === "assistant" &&
      !message.modelChange &&
      message.textSelection?.mode !== "inline"
        ? index
        : lastIndex,
    -1,
  );
  // A private worker card stays mounted to observe and settle its runtime, but
  // it draws nothing. It cannot own visible hand-off status or the row above it
  // freezes in past tense while the worker continues running.
  const lastVisibleAssistantIndex = messages.reduce(
    (lastIndex, message, index) =>
      message.role === "assistant" &&
      !(
        message.delegatedAgentRun === true &&
        !message.godsEyeRun
      ) &&
      !message.modelChange &&
      message.textSelection?.mode !== "inline"
        ? index
        : lastIndex,
    -1,
  );
  // The newest reply as it is drawn: a recovery that carries on a delivered
  // answer reveals the whole reply, not just its own new text.
  const newestAssistant = useMemo(() => {
    if (lastAssistantIndex < 0) return undefined;
    const parts = continuedReplyParts(messages).get(lastAssistantIndex);
    return parts ? mergeReplyParts(parts.map(part => messages[part]!)) : messages[lastAssistantIndex];
  }, [messages, lastAssistantIndex]);
  // The fallback model's companion for the newest turn (a gadget or an
  // interactive view). Followed from the moment the question is sent, so its
  // progress continues the thinking row instead of appearing afterwards.
  // Shared with the Garden chat (useTurnCompanion), so both surfaces finish a
  // turn the same way.
  const {
    snapshot: interactiveAnswer,
    onMounted: companionMounted,
    activity: interactiveActivity,
    answerDone: newestAnswerDone,
    building: companionBuilding,
  } = useTurnCompanion({
    conversationPublicId: surface !== "quartz_ai" ? sessionId : null,
    newestAssistant,
    turnRunning: runInFlight,
    turnHeld: externalRunActive,
    gardenSlug,
  });
  const newestAssistantVisibleContent = assistantVisibleContent(
    newestAssistant?.content ?? "",
    newestAssistant,
  );
  const transcriptRevealKey = sessionId ?? "new";
  // The newest answer's text is revealed at a readable pace rather than drawn
  // straight from the buffer, so a reply that arrives in bursts (or whole)
  // still reads as a stream. Older messages render their content directly.
  const revealedAssistantContent = useSmoothStreamText(
    newestAssistantVisibleContent,
    streaming,
    transcriptRevealKey,
  );
  // A turn failure reads as part of the answer it broke, so when the
  // transcript ends with a plain assistant message the error text renders
  // inside that message, under its thinking header. Run cards and inline
  // selection answers render elsewhere, so failures there keep the
  // standalone notice below the transcript.
  const failureText = error || steerError || null;
  const lastMessage = messages.findLast((message) => !message.modelChange);
  const failureInline = Boolean(
    failureText &&
      lastMessage &&
      lastMessage.role === "assistant" &&
      lastMessage.textSelection?.mode !== "inline" &&
      !isExternalAgentRunMessage(lastMessage),
  );
  const timeSeparators = useMemo(
    () => chatTimeSeparatorLabels(messages),
    [messages],
  );
  const spotifyPlayerOwner = useMemo(
    () =>
      spotifyPlayerAssistantIndex(
        messages,
        runInFlight ? messages.length - 1 : -1,
      ),
    [messages, runInFlight],
  );
  const inlinedCourseCorrections = useMemo(() => indexCourseCorrections(messages), [messages]);
  const supersededDelegationAssistants = useMemo(
    () => supersededDelegationAssistantIndices(messages),
    [messages],
  );
  // Answers a task-recovery turn carries on: one reply, one action row at its end.
  const continuedAssistants = useMemo(
    () => continuedAssistantIndices(messages),
    [messages],
  );
  // Every message that actually draws something, paired with its position in
  // the whole conversation. Rows that draw nothing — a continuation, an
  // inline selection, a folded course correction, or a delegated turn folded
  // into its continuation — are dropped rather than kept as
  // zero-height rows, which would still claim the spacing on both sides of
  // themselves. The original index travels with the message because editing,
  // retrying, branching and the newest-answer checks all speak in those terms.
  const transcriptRows = useMemo(() => {
    const rows: TranscriptRow[] = [];
    // A delivered answer and the recovery that carries it on are one reply:
    // the earlier parts draw no row, the last part's row draws all of them.
    const replies = continuedReplyParts(messages, supersededDelegationAssistants);
    const foldedParts = new Set([...replies.values()].flatMap(parts => parts.slice(0, -1)));
    messages.forEach((storedMessage, index) => {
      if (foldedParts.has(index)) return;
      const replyParts = replies.get(index);
      if (replyParts) {
        rows.push({ index, message: mergeReplyParts(replyParts.map(part => messages[part]!)), replyParts });
        return;
      }
      if (
        // Only the hand-back itself is internal. The turn is persisted with the
        // flag on *both* of its messages, so dropping every flagged row also
        // dropped the assistant's answer — the one the person actually reads
        // after a delegation. It survived while it streamed (the optimistic row
        // carries no flag) and vanished on the next reload, leaving a question
        // with nothing under it. The answer is a normal assistant message; the
        // "Research synthesized" label is read off the preceding row's flag,
        // not this one, so keeping it costs nothing.
        (storedMessage.role === "user" &&
          storedMessage.internalAgentContinuation === true) ||
        storedMessage.textSelection?.mode === "inline" ||
        inlinedCourseCorrections.hiddenMessageIndices.has(index) ||
        supersededDelegationAssistants.has(index) ||
        (storedMessage.delegatedAgentRun === true &&
          !storedMessage.godsEyeRun &&
          isDelegationPrompt(messages[index + 1]))
      ) {
        return;
      }
      rows.push({
        index,
        // Delegated worker output is persisted separately so the Super Agent's
        // own message remains intact. Resolved here so a row's measured height
        // and its drawn height come from the same text.
        message:
          storedMessage.delegatedAgentRun === true
            ? {
                ...storedMessage,
                content: externalAgentCardContent(storedMessage),
              }
            : storedMessage,
      });
      const modelChanges = storedMessage.modelChangesAfter?.length
        ? storedMessage.modelChangesAfter
        : storedMessage.modelChangeAfter
          ? [storedMessage.modelChangeAfter]
          : [];
      if (!(runInFlight && index === lastAssistantIndex)) {
        modelChanges.forEach((modelChange, modelChangeIndex) => {
          rows.push({
            index,
            message: {
              id: `${storedMessage.id ?? storedMessage.clientMessageId ?? index}:model-change:${modelChangeIndex}`,
              role: "assistant",
              content: "",
              modelChange,
            },
          });
        });
      }
    });
    return rows;
  }, [
    messages,
    inlinedCourseCorrections,
    supersededDelegationAssistants,
    lastAssistantIndex,
    runInFlight,
  ]);
  // One tick per question asked, for the rail down the right edge. Numbered off
  // the rows rather than off `messages`, because everything dropped above —
  // continuations, inline selections and folded corrections — is exactly what makes
  // the two differ, and the rail has to speak the virtualizer's indices.
  const railItems = useMemo<ChatMessageRailItem[]>(
    () =>
      transcriptRows.flatMap((row, rowIndex) =>
        row.message.role === "user"
          ? [{ rowIndex, label: row.message.content }]
          : [],
      ),
    [transcriptRows],
  );
  // What the arrow keys recall in the composer. Off the drawn rows for the same
  // reason as the rail: continuations and folded corrections are messages this
  // app wrote, and pressing Up should only ever return your own sentences.
  const sentMessages = useMemo(
    () =>
      transcriptRows.flatMap((row) =>
        row.message.role === "user" ? [row.message.content] : [],
      ),
    [transcriptRows],
  );
  const inlineSelectionThreads = useMemo(() => {
    const byId = new Map<string, InlineSelectionThread>();
    // A first web question can precede creation of its Terminal conversation.
    // Keep its draft available until the normal saved turn takes ownership.
    if (webSelection?.reference.mode === "inline" && !deletedInlineSelectionIds.has(webSelection.reference.id) &&
        (!webSelection.conversationId || webSelection.conversationId === sessionId)) {
      byId.set(webSelection.reference.id, { selection: webSelection.reference, pending: false });
    }
    for (const selection of savedInlineSelections) {
      if (deletedInlineSelectionIds.has(selection.id)) continue;
      byId.set(selection.id, { selection, pending: false });
    }
    messages.forEach((message, messageIndex) => {
      const selection = message.textSelection;
      if (
        !selection ||
        selection.mode !== "inline" ||
        deletedInlineSelectionIds.has(selection.id)
      ) {
        return;
      }
      let current = byId.get(selection.id) ?? {
        selection,
        pending: false,
      };
      if (message.role === "user") {
        // Asking again keeps the earlier pair as a branch, like chat edits.
        if (current.question !== undefined || current.answer !== undefined) {
          const { attempts = [], ...previous } = current;
          current = { selection: current.selection, pending: false, attempts: [...attempts, previous] };
        }
        current.question = message.content;
        current.attachments = reusableChatAttachments(message.attachments).filter(item => !item.context);
        // The turn is pending from the moment the question is sent, not from
        // the moment its answer row exists. Without this, a re-asked question
        // shows a retry — and its predecessor's answer — for the frames before
        // the assistant row arrives.
        if (activeRun && messageIndex === messages.length - 1) {
          current.pending = true;
          current.answer = undefined;
          current.verification = undefined;
          current.reasoning = undefined;
          current.progressNotes = undefined;
          current.usage = undefined;
          current.responseDurationMs = undefined;
          current.startedAt = message.createdAt;
        }
      } else {
        current.answer = message.content || undefined;
        current.reasoning = message.reasoning;
        current.progressNotes = delegatedThinkingUpdates(message);
        current.pending = onAbortInline ? message.pending === true : activeRun && messageIndex === messages.length - 1;
        current.usage = message.usage;
        current.responseDurationMs = message.responseDurationMs;
        current.startedAt = message.createdAt;
        current.responseCompletedAt = message.responseCompletedAt;
        current.verification = message.verification;
        current.artifactMessageId = message.artifactMessageId ?? message.id;
        current.starMessageId = message.clientMessageId ?? message.id;
        current.clientMessageId = message.clientMessageId;
        current.uiResources = message.uiResources;
        current.answerMessageId = messageSelectionSourceId(
          message,
          messageIndex,
        );
      }
      byId.set(selection.id, current);
    });
    for (const thread of byId.values()) {
      if (thread.attempts) thread.attempts = [...thread.attempts, thread];
    }
    return byId;
  }, [activeRun, onAbortInline, deletedInlineSelectionIds, messages, savedInlineSelections, webSelection, sessionId]);
  // Open cards form a tree: closing one closes the cards asked inside it.
  const inlineAnswerTree = useMemo<InlineAnswerTree>(() => ({
    sourceOf: (id) => inlineSelectionThreads.get(id)?.selection.sourceMessageId,
    answerOf: (id) => inlineSelectionThreads.get(id)?.answerMessageId,
  }), [inlineSelectionThreads]);
  const chatSelections = useMemo(() => chatQuestionSelections(messages, composerSelection), [messages, composerSelection]);
  const annotationsByMessage = useMemo(() => {
    const byMessage = new Map<string, ChatTextAnnotation[]>();
    for (const selection of chatSelections.values()) {
      const entries = byMessage.get(selection.sourceMessageId) ?? [];
      entries.push({ ...selection, kind: "chat" });
      byMessage.set(selection.sourceMessageId, entries);
    }
    for (const thread of inlineSelectionThreads.values()) {
      const entries = byMessage.get(thread.selection.sourceMessageId) ?? [];
      entries.push({ ...thread.selection, kind: "answer" });
      byMessage.set(thread.selection.sourceMessageId, entries);
    }
    for (const highlight of savedChatHighlights) {
      const entries = byMessage.get(highlight.sourceMessageId) ?? [];
      entries.push({ ...highlight, kind: "highlight", color: highlight.color });
      byMessage.set(highlight.sourceMessageId, entries);
    }
    return byMessage;
  }, [chatSelections, inlineSelectionThreads, savedChatHighlights]);
  const selectedChatHighlight = selectionMenu
    ? savedChatHighlights.find(
        (highlight) =>
          highlight.sourceMessageId === selectionMenu.sourceMessageId &&
          chatTextSelectionsOverlap(highlight, selectionMenu),
      )
    : undefined;
  const selectionIsHighlighted = Boolean(selectedChatHighlight?.color);
  const selectionHighlightColor = selectedChatHighlight?.color;
  const inlineRunActive = !onAbortInline && activeRun && messages.some(
    (message) =>
      message.role === "assistant" &&
      message.textSelection?.mode === "inline" &&
      !message.content,
  );
  const visibleScrollKey = useMemo(() => {
    const visible = messages.findLast(
      (message) =>
        message.textSelection?.mode !== "inline" &&
        !(message.modelChange && runInFlight),
    );
    return visible
      ? `${visible.clientMessageId ?? visible.id ?? visible.role}:${visible.content.length}:${visible.content.slice(-32)}:${runInFlight ? "" : (visible.modelChangesAfter ?? [visible.modelChangeAfter ?? ""]).join("|")}`
      : "empty";
  }, [messages, runInFlight]);
  const visibleResponseKey = useMemo(
    () =>
      chatAutoScrollResponseKey(
        messages.filter(
          (message) =>
            message.textSelection?.mode !== "inline" && !message.modelChange,
        ),
      ),
    [messages],
  );
  const respondingToInlineSelection =
    !onAbortInline && activeRun &&
    (inlineSelectionRunId !== null ||
      messages.findLast((message) => !message.modelChange)?.textSelection
        ?.mode === "inline");
  // An external agent's card is the only thing still working after a reload —
  // `runState` is idle and no stream is open — so without it the transcript
  // would look settled while a coding or research run is mid-flight, stop
  // following the output, and drop the busy affordances the composer keeps.
  const transcriptResponding =
    (activeRun || streaming || externalRunActive) &&
    !respondingToInlineSelection;
  useEffect(() => {
    if (!activeRun) setInlineSelectionRunId(null);
  }, [activeRun]);
  const transcriptVirtual = useChatVirtualBridge();
  const composerInset = useComposerInset();
  const {
    ref: transcriptScrollRef,
    awayFromBottom: transcriptAwayFromBottom,
    scrollToBottom: jumpToNewestMessage,
    scrollToMessage,
  } = useChatAutoScroll<HTMLDivElement>({
    isResponding: transcriptResponding,
    responseKey: visibleResponseKey,
    contentKey: visibleScrollKey,
    // A restored transcript can already be cached while the loading shell is
    // still mounted. Arm the landing only when the real rows can receive it.
    enabled: !conversationLoading,
    // An omitted session and an unsaved one are the same absence of a
    // conversation; the hook reads `undefined` as "this surface does not open
    // conversations at all", which this one very much does.
    conversationKey: sessionId ?? null,
    virtual: transcriptVirtual,
  });
  useStarredMessageJump({
    target: selectionMessageTarget && selectionMessageTarget.chatId === sessionId && selectionMessageTarget.requestId > (starredMessageTarget?.requestId ?? -1) ? selectionMessageTarget : starredMessageTarget, chatId: sessionId, loading: conversationLoading,
    rows: transcriptRows, bridge: transcriptVirtual, scrollRef: transcriptScrollRef, scrollToMessage,
  });

  // An external agent writes its artifacts from a background run, so no chat
  // stream announces them the way a Hermes turn does. Refreshing when the run
  // ends is what makes its file appear under the turn that produced it.
  const externalRunWasActive = useRef(externalRunActive);
  useEffect(() => {
    const finished = externalRunWasActive.current && !externalRunActive;
    externalRunWasActive.current = externalRunActive;
    if (!finished || !sessionId) return;
    window.dispatchEvent(
      new CustomEvent(ARTIFACT_BROWSER_EVENT, {
        detail: {
          type: "artifact.completed",
          conversationId: sessionId,
          gardenId: gardenSlug ?? null,
        },
      }),
    );
  }, [externalRunActive, gardenSlug, sessionId]);

  useEffect(
    () => () => {
      if (copiedUserTimerRef.current !== null) {
        window.clearTimeout(copiedUserTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    setBranchGroups({});
    setBranchStorageSession(null);
    if (!sessionId) return;
    let cancelled = false;
    void loadConversationBranches<AgentMessage>(sessionId).then(saved => {
      if (cancelled) return;
      // A retry made while the cache opens is newer than its saved variant.
      setBranchGroups(current => ({ ...saved, ...current }));
      setBranchStorageSession(sessionId);
    });
    return () => { cancelled = true; };
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || branchStorageSession !== sessionId) return;
    const structure = JSON.stringify([sessionId, Object.values(branchGroups).map(group =>
      [group.id, group.activeIndex, group.variants.length])]);
    if ((runInFlight || streaming) && persistedBranchStructureRef.current === structure) return;
    persistedBranchStructureRef.current = structure;
    // Preserve a newly created alternative even if the tab closes mid-response,
    // then save its final content when the run settles, rather than each token.
    // localStorage broadcasts old/new strings to every tab and used gigabytes
    // after a retry with attachments. IndexedDB keeps these snapshots local.
    void saveConversationBranches(sessionId, branchGroups).catch(() => {
      // Branch switching remains available in memory if browser storage fails.
    });
  }, [branchGroups, branchStorageSession, sessionId, runInFlight, streaming]);

  useEffect(() => {
    setSelectionMenu(null);
    setComposerSelection(null);
    setInlineSelectionRunId(null);
    setOpenInlineAnswers([]);
  }, [sessionId, setComposerSelection]);

  const receivedWebSelection = useRef<{ requestId: string; sessionId: string | null } | null>(null);
  useEffect(() => {
    if (!webSelection || conversationLoading || (webSelection.conversationId && webSelection.conversationId !== sessionId)) return;
    const previous = receivedWebSelection.current;
    const sameRequest = previous?.requestId === webSelection.requestId;
    const newlyCreated = sameRequest && previous.sessionId === null && sessionId === createdSessionId &&
      messages.some(message => message.textSelection?.id === webSelection.reference.id);
    if (sameRequest && !newlyCreated) return;
    receivedWebSelection.current = { requestId: webSelection.requestId, sessionId: sessionId ?? null };
    const selection = webSelection.reference;
    setSelectionMenu(null);
    if (selection.mode === "inline") {
      setSavedInlineSelections(current => current.some(item => item.id === selection.id) ? current : [...current, selection]);
      const drawer = document.querySelector(".browser-terminal-drawer")?.getBoundingClientRect();
      const left = (drawer?.left ?? 0) + 32;
      const top = (drawer?.top ?? 0) + 70;
      setOpenInlineAnswers([{ id: selection.id, anchor: { left, right: left, top, bottom: top, width: 0, height: 0 } }]);
    } else if (!newlyCreated) {
      setComposerSelection(selection);
      setOpenInlineAnswers([]);
      window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
    }
  }, [webSelection, sessionId, createdSessionId, messages, conversationLoading, setComposerSelection, setSavedInlineSelections, composerTextareaRef]);

  useEffect(() => {
    const restored = messages.flatMap((message) => {
      const selection = normalizeChatTextSelectionReference(
        message.textSelection,
      );
      return selection?.mode === "inline" &&
        !deletedInlineSelectionIds.has(selection.id)
        ? [selection]
        : [];
    });
    if (restored.length === 0) return;
    setSavedInlineSelections((current) => {
      const next = new Map(current.map((selection) => [selection.id, selection]));
      let changed = false;
      for (const selection of restored) {
        if (next.has(selection.id)) continue;
        next.set(selection.id, selection);
        changed = true;
      }
      return changed ? [...next.values()] : current;
    });
  }, [deletedInlineSelectionIds, messages, setSavedInlineSelections]);

  useEffect(() => {
    if (messages.length === 0) return;
    setBranchGroups((current) => {
      let changed = false;
      const next = { ...current };
      for (const [groupId, group] of Object.entries(current)) {
        const isVisible = messages.some(
          (message, index) =>
            message.role === "user" && messageBranchId(message, index) === groupId,
        );
        if (!isVisible || group.variants[group.activeIndex] === messages) continue;
        const variants = [...group.variants];
        variants[group.activeIndex] = messages;
        next[groupId] = { ...group, variants };
        changed = true;
      }
      return changed ? next : current;
    });
  }, [messages]);

  async function copyUserMessage(message: AgentMessage, messageId: string) {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(message.content);
    } catch {
      return;
    }
    setCopiedUserId(messageId);
    if (copiedUserTimerRef.current !== null) {
      window.clearTimeout(copiedUserTimerRef.current);
    }
    copiedUserTimerRef.current = window.setTimeout(
      () => setCopiedUserId(null),
      1_600,
    );
  }

  function beginMessageEdit(message: AgentMessage, messageId: string) {
    setEditingMessageId(messageId);
    setMessageEditText(message.content);
    setDetachedAttachmentNames([]);
  }

  function saveMessageEdit(message: AgentMessage, messageIndex: number) {
    const text = messageEditText.trim();
    if (!text || !onEditMessage) {
      setEditingMessageId(null);
      return;
    }
    const branch = createConversationBranch({
      messages,
      branchGroups,
      userMessageIndex: messageIndex,
      content: text,
      createId: () => crypto.randomUUID(),
    });
    setBranchGroups((current) => ({
      ...current,
      [branch.groupId]: branch.group,
    }));
    setEditingMessageId(null);
    setMessageEditText("");
    onEditMessage(messageIndex, text, branch.groupId, detachedAttachmentNames);
  }

  // A reply drawn from a delivered answer and the recovery that carried it on
  // is edited on its own stored turn (the last one): saving the drawn text
  // there would repeat the earlier answer inside it.
  function storedAssistantMessage(message: AgentMessage): AgentMessage {
    if (!message.clientMessageId?.startsWith("recovery:")) return message;
    const index = messages.findIndex((candidate) => candidate.role === "assistant" &&
      candidate.clientMessageId === message.clientMessageId);
    return index >= 0 && continuedReplyParts(messages).has(index) ? messages[index]! : message;
  }

  function beginAssistantMessageEdit(message: AgentMessage, messageId: string, content = message.content) {
    const stored = storedAssistantMessage(message);
    setEditingAssistantMessageId(messageId);
    setAssistantMessageEditText(stored !== message ? stored.content : content);
  }

  async function saveAssistantMessageEdit(
    drawnMessage: AgentMessage,
    messageId: string,
  ) {
    const message = storedAssistantMessage(drawnMessage);
    const content = assistantMessageEditText.trim();
    if (!content || !onEditAssistantMessage) return;
    if (content === message.content.trim()) {
      setEditingAssistantMessageId(null);
      setAssistantMessageEditText("");
      return;
    }
    setSavingAssistantMessageId(messageId);
    const saved = await onEditAssistantMessage(message, content);
    setSavingAssistantMessageId(null);
    if (!saved) return;
    setEditingAssistantMessageId(null);
    setAssistantMessageEditText("");
  }

  /**
   * Delete one exchange: the message and the answer it produced.
   *
   * The branch group goes with it. Its variants are snapshots of a transcript
   * that no longer exists, so leaving the group behind would keep offering a
   * "1/2" switcher that restores the deleted turn.
   */
  async function deleteMessageTurn(
    message: AgentMessage,
    messageIndex: number,
  ) {
    if (!onDeleteMessage || activeRun || conversationLocked) return;
    const confirmed = await confirmMessageDeletion({
      title: "Delete this message?",
      body: "The message and the answer it produced will be removed from this chat.",
      detail:
        "Any files that answer created will be deleted too. This cannot be undone.",
      confirmLabel: "Delete message",
    });
    if (!confirmed) return;
    const groupId = messageBranchId(message, messageIndex);
    setBranchGroups((current) => {
      if (!(groupId in current)) return current;
      const next = { ...current };
      delete next[groupId];
      return next;
    });
    // The turn's artifacts are deleted server-side. Re-read once the request
    // settles, so a card the delete removed cannot linger in the cached list
    // and reappear at the end of the chat as an unassigned file.
    void Promise.resolve(onDeleteMessage(message, messageIndex)).then(() => {
      if (!sessionId) return;
      window.dispatchEvent(
        new CustomEvent(ARTIFACT_BROWSER_EVENT, {
          detail: {
            type: "artifact.deleted",
            conversationId: sessionId,
            gardenId: gardenSlug ?? null,
          },
        }),
      );
    });
  }

  /**
   * Regenerate an answer that is not the newest one without touching anything
   * after it: the fresh text becomes a new version of that one message (the
   * version arrows switch back), so later turns stay on screen and in context.
   */
  async function regenerateInPlace(assistantMessageIndex: number) {
    const message = messages[assistantMessageIndex];
    if (!onEditAssistantMessage || !message || (regenerating && !regenerating.error)) return;
    const userMessageIndex = retryTargetUserMessageIndex(messages, assistantMessageIndex);
    if (messages[userMessageIndex]?.role !== "user") return;
    setRegenerating({ index: assistantMessageIndex });
    try {
      const { content, verification } = await regenerateResponseText(messages.slice(0, userMessageIndex + 1), model);
      const saved = await onEditAssistantMessage(message, content, verification, { regenerate: true });
      setRegenerating(saved ? null : { index: assistantMessageIndex, error: "The regenerated response could not be saved." });
    } catch (error) {
      setRegenerating({
        index: assistantMessageIndex,
        error: error instanceof Error ? error.message : "The response could not be regenerated.",
      });
    }
  }

  function retryAssistantAsBranch(assistantMessageIndex: number) {
    if (!onRetryMessage || activeRun || conversationLocked) return;
    const userMessageIndex = retryTargetUserMessageIndex(
      messages,
      assistantMessageIndex,
    );
    const userMessage = messages[userMessageIndex];
    if (!userMessage || userMessage.role !== "user") return;
    const failedAttempt = messages[assistantMessageIndex];
    if (
      failedAttempt?.role === "assistant" &&
      !failedAttempt.content?.trim() &&
      assistantMessageIndex === messages.length - 1
    ) {
      // An attempt that died without producing any words is not worth
      // keeping: re-run the turn in place instead of parking the dead
      // attempt in a branch the switcher would keep offering. Only safe for
      // the transcript's last message — retrying an earlier one relies on
      // the branch snapshot to preserve everything after it.
      onRetryMessage(
        userMessageIndex,
        failedAttempt.branchGroupId ??
          messageBranchId(userMessage, userMessageIndex),
      );
      return;
    }
    const branch = createConversationBranch({
      messages,
      branchGroups,
      userMessageIndex,
      content: userMessage.content,
      createId: () => crypto.randomUUID(),
    });
    setBranchGroups((current) => ({
      ...current,
      [branch.groupId]: branch.group,
    }));
    onRetryMessage(userMessageIndex, branch.groupId);
  }

  function branchForAssistant(
    message: AgentMessage,
    messageIndex: number,
  ): ConversationBranchGroup | null {
    if (message.role !== "assistant") return null;
    const userIndex = previousUserMessageIndex(messages, messageIndex);
    if (userIndex < 0) return null;
    const groupId =
      message.branchGroupId ?? messageBranchId(messages[userIndex], userIndex);
    const group = branchGroups[groupId];
    return group && group.variants.length > 1 ? group : null;
  }

  function branchNavigationForAssistant(
    message: AgentMessage,
    messageIndex: number,
  ): AssistantResponseBranch | undefined {
    const branch = branchForAssistant(message, messageIndex);
    if (branch) {
      return {
        current: branch.activeIndex + 1,
        total: branch.variants.length,
        onPrevious: () => switchBranch(branch, -1),
        onNext: () => switchBranch(branch, 1),
      };
    }
    // A rewritten answer is versioned rather than branched: same question, same
    // turn, different wording. The arrows are the same arrows, but they move
    // between stored versions of this one message and the original is always
    // version 1.
    const versions = message.contentVersions;
    if (!versions || versions.total <= 1) return undefined;
    return {
      current: versions.activeIndex + 1,
      total: versions.total,
      onPrevious: () => void selectContentVersion(messageIndex, versions.activeIndex - 1),
      onNext: () => void selectContentVersion(messageIndex, versions.activeIndex + 1),
    };
  }

  /**
   * Replace one message in place, without disturbing the rest of the
   * transcript.
   *
   * `onSelectBranch` is the surface's existing "here is the transcript now"
   * seam, and reusing it keeps this component free of any opinion about how
   * the transcript is stored.
   */
  const replaceMessage = useCallback(
    (messageIndex: number, patch: Partial<AgentMessage>): void => {
      if (!onSelectBranch) return;
      const next = cloneMessages(messages);
      const current = next[messageIndex];
      if (!current) return;
      next[messageIndex] = { ...current, ...patch };
      onSelectBranch(next);
    },
    [messages, onSelectBranch],
  );

  /** Move between stored versions of one answer. The server owns which is active. */
  async function selectContentVersion(messageIndex: number, index: number): Promise<void> {
    const message = messages[messageIndex];
    const versions = message?.contentVersions;
    if (!sessionId || !message?.id || !versions) return;
    if (index < 0 || index >= versions.total || index === versions.activeIndex) return;
    try {
      const response = await fetch("/api/humanizer/versions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: sessionId,
          messageId: message.id,
          index,
        }),
      });
      if (!response.ok) return;
      const body = (await response.json()) as {
        content?: string;
        versions?: AgentMessage["contentVersions"];
        verification?: AgentMessage["verification"];
      };
      if (typeof body.content !== "string" || !body.versions) return;
      replaceMessage(messageIndex, {
        content: body.content,
        contentVersions: body.versions,
        humanizerReview: body.versions.review
          ? {
              ...body.versions.review,
              adopted: true,
              disposition: "adopted",
            }
          : undefined,
        // Evidence describes the original wording. Selecting a derived version
        // takes it off the row; selecting the original is the only thing that
        // could put it back, and a reload does exactly that.
        verification: body.versions.derived
          ? modelVerification(body.versions.answerModel, body.versions.usedFallback)
          : body.verification,
      });
    } catch {
      // A failed switch leaves the version that is already on screen in place.
    }
  }

  const naturalRewriteFor = useAutoHumanize({
    conversationId: sessionId,
    messages,
    active: runInFlight,
    blocked: conversationLocked || !onSelectBranch,
    isEligible: (message) => !isExternalAgentRunMessage(message),
    onComplete: (message, outcome) => {
      onSelectBranch?.(applyAutoHumanizeOutcome(messages, message, outcome));
    },
  });

  function switchBranch(
    group: ConversationBranchGroup,
    direction: -1 | 1,
  ) {
    if (activeRun || !onSelectBranch) return;
    const targetIndex = Math.min(
      group.variants.length - 1,
      Math.max(0, group.activeIndex + direction),
    );
    if (targetIndex === group.activeIndex) return;

    const variants = group.variants.map((variant) => cloneMessages(variant));
    variants[group.activeIndex] = cloneMessages(messages);
    const nextGroup = { ...group, activeIndex: targetIndex, variants };
    setBranchGroups((current) => ({
      ...current,
      [group.id]: nextGroup,
    }));
    onSelectBranch(
      applyBranchVariant({
        messages,
        variant: variants[targetIndex],
        groupId: group.id,
      }),
    );
  }

  // Stable identities: these two are props of every memoized assistant
  // markdown row, and a fresh function on each panel render would re-render —
  // and re-parse — every mounted message on every streaming tick.
  const receiveTextSelection = useCallback(
    (selection: ChatTextSelectionCandidate) => {
      if (conversationLocked) return;
      const overlapping = (
        annotationsByMessage.get(selection.sourceMessageId) ?? []
      ).find((annotation) => chatTextSelectionsOverlap(annotation, selection));
      if (overlapping?.kind === "answer") {
        setSelectionMenu(null);
        // Opening a card leaves the others open, so two questions on one
        // answer can be read side by side.
        setOpenInlineAnswers((current) =>
          openInlineAnswer(current, { id: overlapping.id, anchor: selection.anchor }),
        );
        window.getSelection()?.removeAllRanges();
        return;
      }
      // A selection made inside an open "Ask here" answer leaves every card
      // on screen: the menu floats above the very answer it is about, which
      // is what lets a follow-up be asked from an answer, recursively.
      setSelectionMenu(selection);
    },
    [
      annotationsByMessage,
      conversationLocked,
    ],
  );

  function applySelectionHighlight(color: ChatHighlightColor) {
    if (!selectionMenu) return;
    setSavedChatHighlights((current) => {
      const existing = current.find(
        (highlight) =>
          highlight.sourceMessageId === selectionMenu.sourceMessageId &&
          chatTextSelectionsOverlap(highlight, selectionMenu),
      );
      const withoutOverlap = current.filter(
        (highlight) =>
          highlight.sourceMessageId !== selectionMenu.sourceMessageId ||
          !chatTextSelectionsOverlap(highlight, selectionMenu),
      );
      return [
        ...withoutOverlap,
        {
          id: existing?.id ?? crypto.randomUUID(),
          sourceMessageId: selectionMenu.sourceMessageId,
          start: selectionMenu.start,
          end: selectionMenu.end,
          quote: selectionMenu.quote,
          prefix: selectionMenu.prefix,
          suffix: selectionMenu.suffix,
          color,
          ...(existing?.note ? { note: existing.note } : {}),
        },
      ];
    });
    setSelectionMenu(null);
    window.getSelection()?.removeAllRanges();
  }

  function saveSelectionNote(value: string | null) {
    if (!selectionMenu) return;
    const note = normalizeChatHighlightNote(value);
    setSavedChatHighlights((current) => {
      const existing = current.find(
        (highlight) =>
          highlight.sourceMessageId === selectionMenu.sourceMessageId &&
          chatTextSelectionsOverlap(highlight, selectionMenu),
      );
      if (!note && !existing) return current;
      const withoutOverlap = current.filter(
        (highlight) =>
          highlight.sourceMessageId !== selectionMenu.sourceMessageId ||
          !chatTextSelectionsOverlap(highlight, selectionMenu),
      );
      if (!note && existing) {
        if (!existing.color) return withoutOverlap;
        const withoutNote = { ...existing };
        delete withoutNote.note;
        return [...withoutOverlap, withoutNote];
      }
      return [
        ...withoutOverlap,
        {
          id: existing?.id ?? crypto.randomUUID(),
          sourceMessageId: selectionMenu.sourceMessageId,
          start: selectionMenu.start,
          end: selectionMenu.end,
          quote: selectionMenu.quote,
          prefix: selectionMenu.prefix,
          suffix: selectionMenu.suffix,
          ...(existing?.color ? { color: existing.color } : {}),
          note,
        },
      ];
    });
    setSelectionMenu(null);
    window.getSelection()?.removeAllRanges();
  }

  function removeSelectionHighlight() {
    if (!selectionMenu) return;
    setSavedChatHighlights((current) =>
      current.filter(
        (highlight) =>
          highlight.sourceMessageId !== selectionMenu.sourceMessageId ||
          !chatTextSelectionsOverlap(highlight, selectionMenu),
      ),
    );
    setSelectionMenu(null);
    window.getSelection()?.removeAllRanges();
  }

  function beginSelectionQuestion(mode: "chat" | "inline") {
    if (!selectionMenu) return;
    const selection: ChatTextSelectionReference = {
      id: crypto.randomUUID(),
      mode,
      sourceMessageId: selectionMenu.sourceMessageId,
      start: selectionMenu.start,
      end: selectionMenu.end,
      quote: selectionMenu.quote,
      prefix: selectionMenu.prefix,
      suffix: selectionMenu.suffix,
    };
    if (mode === "inline") {
      setSavedChatHighlights((current) =>
        current.filter(
          (highlight) =>
            highlight.sourceMessageId !== selection.sourceMessageId ||
            !chatTextSelectionsOverlap(highlight, selection),
        ),
      );
      setSavedInlineSelections((current) => [...current, selection]);
      setOpenInlineAnswers((current) =>
        openInlineAnswer(current, { id: selection.id, anchor: selectionMenu.anchor }),
      );
    } else {
      setComposerSelection(selection);
      setOpenInlineAnswers([]);
      window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
    }
    setSelectionMenu(null);
    window.getSelection()?.removeAllRanges();
  }

  function replyToMessage(message: AgentMessage, index: number, content: string) {
    const selection = wholeMessageReply(messageSelectionSourceId(message, index), content);
    if (!selection) return;
    setComposerSelection(current => appendMessageReply(current, selection));
    setSelectionMenu(null);
    setOpenInlineAnswers([]);
    window.getSelection()?.removeAllRanges();
    window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
  }

  // An answer keeps one reply card. Its questions switch like chat branches.
  function replyThreadFor(answerMessageId: string | undefined) {
    if (!answerMessageId) return undefined;
    return [...inlineSelectionThreads.values()].find(thread =>
      thread.selection.wholeMessage && thread.selection.sourceMessageId === answerMessageId);
  }

  function replyCountFor(answerMessageId: string | undefined) {
    const thread = replyThreadFor(answerMessageId);
    return thread ? thread.attempts?.length ?? (thread.question === undefined ? 0 : 1) : 0;
  }

  function replyToInlineAnswer(reply: ChatTextSelectionReference, anchor: FloatingAnchorRect, again = false) {
    // Reply opens the answer's reply card, or closes it when it is already
    // open. "Reply again" asks another question on that same card.
    const existing = replyThreadFor(reply.sourceMessageId);
    const selection = existing?.selection ?? reply;
    if (!existing) setSavedInlineSelections((current) => [...current, selection]);
    setSelectionMenu(null);
    setOpenInlineAnswers((current) => {
      if (!again && current.some((open) => open.id === selection.id)) {
        return closeInlineAnswer(current, selection.id, inlineAnswerTree);
      }
      return openInlineAnswer(current, { id: selection.id, anchor,
        newQuestion: again && existing?.question !== undefined ? Date.now() : undefined });
    });
    window.getSelection()?.removeAllRanges();
  }

  function cancelSelectionQuestion(replyId?: string) {
    if (replyId) {
      setComposerSelection(current => removeMessageReply(current, replyId));
      return;
    }
    const selection = composerSelection;
    setComposerSelection(null);
    if (selection) selectionDraft?.onCancel?.(selection);
    if (
      selection?.mode === "inline" &&
      !messages.some((message) => message.textSelection?.id === selection.id)
    ) {
      setSavedInlineSelections((current) =>
        current.filter((candidate) => candidate.id !== selection.id),
      );
    }
  }

  function submitComposer(voice?: import('@/lib/speech/voice-request').VoiceRequestOptions) {
    // Voice mode submits through here without going near the send button, so
    // the lock is re-checked rather than left to the disabled control.
    if (conversationLoading) return;
    if (attachmentPreparation?.busy) return;
    if (!composerSelection || !onAskSelection) {
      onSubmit(voice);
      return;
    }
    const question = input.trim();
    if (!question || conversationLocked) return;
    const selection = composerSelection;
    setComposerSelection(null);
    setSelectionMenu(null);
    if (selection.mode === "chat") setOpenInlineAnswers([]);
    if (selection.mode === "inline") setInlineSelectionRunId(selection.id);
    onInputChange("");
    void onAskSelection(question, selection, undefined, voice).catch(() => {
      if (selection.mode !== "inline") return;
      setInlineSelectionRunId((current) =>
        current === selection.id ? null : current,
      );
    });
  }

  const openAnnotation = useCallback(
    (annotationId: string, anchor: FloatingAnchorRect) => {
      if (chatSelections.has(annotationId)) {
        setSelectionMenu(null);
        setOpenInlineAnswers([]);
        window.getSelection()?.removeAllRanges();
        if (messages.some(message => message.role === "user" && message.textSelection?.id === annotationId)) {
          setSelectionMessageTarget({ chatId: String(sessionId), messageId: "", selectionId: annotationId, requestId: Date.now() });
        } else {
          window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
        }
        return;
      }
      const highlight = savedChatHighlights.find(
        (candidate) => candidate.id === annotationId,
      );
      if (highlight) {
        setSelectionMenu({ ...highlight, anchor });
        window.getSelection()?.removeAllRanges();
        return;
      }
      const thread = inlineSelectionThreads.get(annotationId);
      if (!thread) return;
      // Inspecting a saved mark must not turn the main composer's draft into
      // a new inline question, even when the mark has no submitted turn yet.
      setSelectionMenu(null);
      window.getSelection()?.removeAllRanges();
      setOpenInlineAnswers((current) =>
        current.some((openAnswer) => openAnswer.id === annotationId)
          ? closeInlineAnswer(current, annotationId, inlineAnswerTree)
          : openInlineAnswer(current, { id: annotationId, anchor }),
      );
    },
    [chatSelections, messages, sessionId, inlineSelectionThreads, inlineAnswerTree, savedChatHighlights, composerTextareaRef],
  );

  async function deleteInlineSelection(selection: ChatTextSelectionReference) {
    const annotationId = selection.id;
    if (selection.sourceUrl && webSelection?.reference.id === annotationId) {
      setWebHighlightDeleteFailure(null);
      const deleted = await sendDesktopTabsCommand({ type: "browser-selection-delete", id: annotationId, url: selection.sourceUrl });
      if (!deleted) { setWebHighlightDeleteFailure(selection); return; }
    }
    setOpenInlineAnswers((current) => closeInlineAnswer(current, annotationId, inlineAnswerTree));
    setSelectionMenu(null);
    setComposerSelection((current) =>
      current?.id === annotationId ? null : current,
    );
    setSavedInlineSelections((current) =>
      current.filter((selection) => selection.id !== annotationId),
    );
    setDeletedInlineSelectionIds((current) => {
      const next = new Set(current);
      next.add(annotationId);
      return next;
    });
  }

  // The inline popover's own Stop. An "Ask here" question runs as an
  // ordinary Hermes turn, so cancelling it is the same abort the composer would
  // have sent — only reachable from the highlight it belongs to.
  const stopInlineAnswer = useCallback(() => {
    if (activeRun) onAbort();
  }, [activeRun, onAbort]);

  // Retry and edit are one path: both send the question again against the same
  // highlight, and the thread map keeps the newest question/answer pair for the
  // selection id, so the popover redraws around the new turn.
  function askInlineSelectionAgain(
    selection: ChatTextSelectionReference,
    question: string,
    attachments: readonly ComposerAttachment[],
  ) {
    const trimmed = question.trim();
    if (!trimmed || !onAskSelection || inlineSelectionThreads.get(selection.id)?.pending || conversationLocked) return;
    // A question the composer is still holding for some other highlight is
    // left alone: it belongs to that highlight, not to this turn.
    setComposerSelection((current) => current?.id === selection.id ? null : current);
    setInlineAttemptChoice((current) => {
      if (!(selection.id in current)) return current;
      const next = { ...current };
      delete next[selection.id];
      return next;
    });
    setInlineSelectionRunId(selection.id);
    void onAskSelection(trimmed, selection, attachments).catch(() => {
      setInlineSelectionRunId((current) =>
        current === selection.id ? null : current,
      );
    });
  }

  // The transcript and composer are one visual column. Full chat keeps both at
  // five-xl; compact embeds intentionally keep their existing three-xl width.
  const chatColumnWidthClass = compact ? "max-w-3xl" : "max-w-5xl";
  // The transcript owns 1rem of padding on each side. Add that padding outside
  // the content cap so its inner edges equal the composer's outer edges.
  const transcriptColumnWidthClass = compact ? "max-w-[50rem]" : "max-w-[66rem]";
  const webThread = webSelection?.reference.mode === "inline" ? inlineSelectionThreads.get(webSelection.reference.id) : undefined;
  const webAnswerContent = useMemo(() => {
    if (!webThread) return null;
    // Follow-ups asked inside the web answer, at any depth. The native card is
    // a separate renderer, so it receives them as data and drills into them.
    const answerIds = new Set(webThread.answerMessageId ? [webThread.answerMessageId] : []);
    const nested: BrowserInlineNestedThread[] = [];
    for (let grew = true; grew;) {
      grew = false;
      for (const thread of inlineSelectionThreads.values()) {
        if (!answerIds.has(thread.selection.sourceMessageId) || nested.some(item => item.selection.id === thread.selection.id)) continue;
        nested.push({ selection: thread.selection, question: thread.question, questionAttachments: thread.attachments,
          answer: thread.answer, reasoning: thread.reasoning, progressNotes: thread.progressNotes, pending: thread.pending,
          usage: thread.usage, responseDurationMs: thread.responseDurationMs, responseCompletedAt: thread.responseCompletedAt,
          verification: thread.verification, startedAt: thread.startedAt, answerMessageId: thread.answerMessageId,
          starMessageId: thread.starMessageId, artifactMessageId: thread.artifactMessageId });
        if (thread.answerMessageId) answerIds.add(thread.answerMessageId);
        grew = true;
      }
    }
    const annotations = Object.fromEntries([...answerIds].flatMap(id => {
      const entries = annotationsByMessage.get(id);
      return entries ? [[id, entries]] : [];
    }));
    return {
    nested, annotations,
    suggestionModel: model,
    question: webThread.question, questionAttachments: webThread.attachments,
    answer: conversationLoading ? "Loading saved answer." : webThread.answer,
    reasoning: webThread.reasoning, progressNotes: webThread.progressNotes, pending: webThread.pending,
    usage: webThread.usage, responseDurationMs: webThread.responseDurationMs, responseCompletedAt: webThread.responseCompletedAt,
    verification: webThread.verification, startedAt: webThread.startedAt, answerMessageId: webThread.answerMessageId,
    starMessageId: webThread.starMessageId, artifactMessageId: webThread.artifactMessageId,
    conversationId: sessionId, canStar: (!temporaryChat || sideChat) && surface !== "quartz_ai",
    persistDraft: !temporaryChat || sideChat,
    canAsk: Boolean(onAskSelection && !webThread.pending && !conversationLocked),
    ...(webHighlightDeleteFailure?.id === webThread.selection.id ? { error: "The highlight could not be deleted. Try deleting it again." } : {}),
    };
  }, [webThread, inlineSelectionThreads, annotationsByMessage, conversationLoading, sessionId, temporaryChat, sideChat, surface, onAskSelection, conversationLocked, webHighlightDeleteFailure, model]);
  const nativeWebAnswer = useBrowserInlineAnswer({ selection: webSelection, content: webAnswerContent,
    onAsk: (question, attachments, nested) => {
      if (!webThread) return;
      if (nested && !savedInlineSelections.some(item => item.id === nested.id)) setSavedInlineSelections(current => [...current, nested]);
      askInlineSelectionAgain(nested ?? webThread.selection, question, attachments);
    },
    onStop: (nested) => {
      const target = nested ?? webThread?.selection;
      if (target && onAbortInline) onAbortInline(target.id); else stopInlineAnswer();
    },
    onDelete: (nested) => { const target = nested ?? webThread?.selection; if (target) void deleteInlineSelection(target); },
    // Passages inside the web card use the same saved highlights as transcript text.
    onHighlight: (passage, change) => setSavedChatHighlights((current) => {
      const overlaps = (item: { sourceMessageId: string; start: number; end: number }) =>
        item.sourceMessageId === passage.sourceMessageId && chatTextSelectionsOverlap(item, passage);
      const existing = current.find(overlaps);
      const rest = current.filter((item) => !overlaps(item));
      if (change.color === null) return rest;
      const color = change.color && isChatHighlightColor(change.color) ? change.color : existing?.color;
      const note = change.note === undefined ? existing?.note : normalizeChatHighlightNote(change.note);
      if (!color && !note) return rest;
      return [...rest, { id: existing?.id ?? crypto.randomUUID(), sourceMessageId: passage.sourceMessageId,
        start: passage.start, end: passage.end, quote: passage.quote, prefix: passage.prefix, suffix: passage.suffix,
        ...(color ? { color } : {}), ...(note ? { note } : {}) }];
    }),
    onAskInChat: (passage) => {
      setComposerSelection({ ...passage, mode: "chat" });
      setOpenInlineAnswers([]);
      // The browser owns its drawer; ask it to show the Terminal composer.
      window.dispatchEvent(new Event(BROWSER_REVEAL_TERMINAL_EVENT));
      window.setTimeout(() => composerTextareaRef.current?.focus(), 0);
    },
    onClose: () => setOpenInlineAnswers(current => current.filter(answer => answer.id !== webSelection?.reference.id)),
  });
  const visibleInlineAnswers = (sourceAnswer
    ? [{ id: sourceAnswer.selection.id, anchor: sourceAnswer.anchor },
        ...openInlineAnswers.filter(answer => answer.id !== sourceAnswer.selection.id)]
    : openInlineAnswers).filter(answer => !nativeWebAnswer || answer.id !== webSelection?.reference.id);

  return (
    // One attribute rather than a prop on every bubble: user messages are drawn
    // in three places (a turn, an edit form, a steered segment) and some of them
    // are nested components, so the mode is announced once here and the styling
    // is a descendant rule in globals.css.
    <BotConversationProvider conversationId={sessionId}>
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      style={composerInset.style}
      data-temporary-chat={temporaryChat ? "true" : undefined}
      data-notification-chat={sessionId ? `dashboard_terminal:${sessionId}` : undefined}
    >
      <BotConversationIdentity />
      <TextHighlightSaveStatus error={highlightSaveError || inlineHighlightSaveError || deletedHighlightSaveError} />
      {webHighlightDeleteFailure && <p role="alert" className="px-4 py-2 text-xs text-gray-400">
        The webpage highlight could not be deleted.{" "}
        <button type="button" className="cursor-pointer underline" onClick={() => void deleteInlineSelection(webHighlightDeleteFailure)}>Retry deleting</button>
      </p>}
      {/* Positioning context for the jump control, so it floats at the foot of
          the transcript rather than below the composer. The transcript keeps
          its own indentation; only this wrapper is new. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      <SideChatSurface>
      <div
        ref={transcriptScrollRef}
        className="bb-chat-scroller min-h-0 flex-1 overflow-y-auto"
      >
        <div className={`bb-chat-scroll-tail relative mx-auto flex min-h-full w-full ${transcriptColumnWidthClass} flex-col px-4 py-5`}>
          {conversationLoading ? (
            <div className="flex items-center justify-center py-12">
              <BreadboardLoader
                label="Loading this chat"
                className="h-5 w-5 text-gray-400"
              />
            </div>
          ) : null}
          <SuggestionEmptyStatePresence visible={!conversationLoading && !attachmentPreparation?.turn && messages.length === 0 && !failureText} className="flex flex-1 flex-col">
            {emptyState ?? (
              <p className="py-8 text-center text-sm text-gray-500">
                Ask the agent anything. It can use tools, and will ask before doing anything sensitive.
              </p>
            )}
          </SuggestionEmptyStatePresence>
          {!conversationLoading && messages.length > 0 && (
            <TurnEditReviewsProvider conversationId={surface !== "quartz_ai" ? sessionId : null}
              refreshKey={`${runInFlight || streaming}:${lastAssistantIndex}:${messages[lastAssistantIndex]?.responseCompletedAt ?? ""}:${messages[lastAssistantIndex]?.clientMessageId ?? ""}`}>
            <InlineArtifactCardsProvider
              conversationId={surface !== "quartz_ai" ? sessionId : null}
            >
            <InlineProposalCardsProvider
              key={sessionId}
              conversationId={surface !== "quartz_ai" ? sessionId : null}
              gardenSlug={surface !== "quartz_ai" && sessionId ? gardenSlug : null}
              refreshKey={activeRun}
              onRequestRevision={conversationLocked ? undefined : prompt => queueFollowUp(prompt, [])}
            >
            <div ref={transcriptReveal} className="space-y-5">
              <VirtualizedMessageList
                surface={surface === "quartz_ai" ? "quartz-ai" : "hermes-chat"}
                className="w-full"
                items={transcriptRows}
                scrollRef={transcriptScrollRef}
                bridge={transcriptVirtual}
                // What `space-y-5` drew between rows.
                gap={20}
                flowRows={botChat}
                resetKey={sessionId}
                getItemKey={transcriptRowKey}
                readingId={(row: TranscriptRow) => chatAnswerReadingId(row.message)}
                estimateSize={transcriptRowHeight}
                renderItem={({ message: originalMessage, index, replyParts }) => {
                const delegatedWorkers = delegatedWorkersForMessage(messages, index);
                const message = interruptedDelegationMessage(originalMessage, delegatedWorkers);
                const delegationInterrupted = message !== originalMessage;
                // Standalone updates belong in their own bot bubbles. They have
                // no generation to replay or regenerate, even between two turns.
                const acknowledgment = message.clientMessageId?.startsWith("primary-ack:");
                if (message.role === "assistant" && (acknowledgment || isExternalMessagingRow(message))) {
                  const sourceId = messageSelectionSourceId(message, index);
                  return (
                    <div className={timeSeparators[index] ? "space-y-3" : undefined}>
                      {timeSeparators[index] ? <ChatTimeSeparator label={timeSeparators[index]} dateTime={message.createdAt} /> : null}
                      <div dir="auto" data-notification-message={!acknowledgment && !message.pending && message.content.trim()
                        ? JSON.stringify(notificationMessageKeys(message)) : undefined}>
                        <ReplyText className={botChat ? "bb-bot-reply" : "text-sm leading-relaxed text-muted-foreground"}>
                          <SelectableAssistantMarkdown
                            content={message.content}
                            sourceMessageId={sourceId}
                            annotations={annotationsByMessage.get(sourceId) ?? []}
                            onSelection={receiveTextSelection}
                            onOpenAnnotation={openAnnotation}
                          />
                        </ReplyText>
                      </div>
                    </div>
                  );
                }
                if (message.modelChange) {
                  return (
                    <ChatModelChangeSeparator modelName={message.modelChange} />
                  );
                }
                const responseInterrupted = Boolean(
                  message.role === "assistant" &&
                    !isExternalAgentRunMessage(message) &&
                    (message.interrupted ||
                      (failureInline && index === lastAssistantIndex)),
                );
                const isAgentContinuationResponse = Boolean(
                  message.role === "assistant" &&
                    isDelegationPrompt(messages[index - 1]),
                );
                const continuationPreamble =
                  delegatedContinuationPreamble(messages, index);
                const researchProgress = delegatedResearchProgressForMessage(messages, index, maxResearchProgress);
                const thinkingUpdates = delegatedThinkingUpdates(
                  message,
                  continuationPreamble,
                  researchProgress,
                );
                // Every earlier phase is hidden behind this row, so their time
                // belongs to this clock. Counting only the adjacent worker
                // still loses the Super Agent's orchestration phase.
                const carriedDurationMs =
                  delegatedTurnCarriedDurationMs(messages, index);
                // The hidden phases' tokens are part of what this answer cost.
                const totalUsage = delegatedTurnTotalUsage(
                  messages,
                  index,
                  message.usage,
                );
                const storedAssistantContent = assistantVisibleContent(
                  message.content,
                  message,
                );
                const continuation = delegatedResponsePresentation(messages, index, {
                  streaming: index === lastAssistantIndex && streaming,
                  failed: Boolean(failureInline && index === lastAssistantIndex),
                  interrupted: responseInterrupted,
                });
                // Keep one visible assistant row during the hand-back. Interim
                // hand-off prose lives in `thinkingUpdates`; only synthesized
                // answer text belongs in the response body below it.
                // Once rewriting starts, show the whole original and swap the
                // saved result in without pacing either version's remaining text.
                const visibleAssistantContent =
                  !storedAssistantContent ? "" : naturalRewriteFor(message) || messageRewriteReview(message)
                    ? storedAssistantContent
                    : index === lastAssistantIndex
                    ? revealedAssistantContent ||
                      // A restored or finished reply must show its stored text
                      // even when the paced reveal has nothing queued.
                      (!streaming ? storedAssistantContent : "")
                    : storedAssistantContent;
                const assistantMessageEditId =
                  message.role === "assistant"
                    ? message.id ??
                      `${message.clientMessageId ?? `row-${index}`}:assistant`
                    : "";
                const inlineMapKind =
                  message.role === "assistant" &&
                  index === lastAssistantIndex &&
                  !runInFlight &&
                  !isExternalAgentRunMessage(message)
                    ? inlineMapKindForAssistant(messages, index)
                    : null;
                const inlineMapRequestStartedAt = inlineMapKind
                  ? messages[retryTargetUserMessageIndex(messages, index)]
                      ?.createdAt
                  : undefined;
                const inlineSpotify =
                  message.role === "assistant" &&
                  index === spotifyPlayerOwner &&
                  !isExternalAgentRunMessage(message)
                    ? {
                        requestedAt:
                          messages[previousUserMessageIndex(messages, index)]
                            ?.createdAt,
                      }
                    : null;
                // The hidden workers this row delegated to. They are the only
                // record of how the hand-off ended: stopped or failed with no
                // hand-back used to read exactly like a finished answer.
                const delegatedWorkerOutcome =
                  delegatedWorkersOutcome(delegatedWorkers);
                const delegatedAgentCompleted =
                  delegatedAgentOutcomeLabelForMessage(
                    message,
                    delegatedWorkerOutcome,
                  ) ?? delegatedAgentCompletedLabelForMessage(message);
                const delegatedAgentStartedAt =
                  delegatedAgentStartedAtForMessage(message);
                // A delegated worker owns no visible card, so this row is the
                // only sign the turn is still going — and it has to hold that
                // sign across the whole hand-off, not just the part with a run
                // row behind it. `delegationInFlight` covers the launch that
                // has not produced a run yet and the result not yet handed
                // back; both used to settle this row into its past tense and
                // stop its timer while the work carried on.
                const delegatedAgentActive = !delegationInterrupted && (
                  externalAgentRunInFlight(message) ||
                  (index === lastVisibleAssistantIndex && delegationInFlight) ||
                  delegatedWorkerOutcome === "running");
                // The worker's own progress, so a run that takes an hour does
                // not spend it behind a label that never changes.
                const delegatedWorkerStage = researchProgress.stage;
                // Past tense while it runs read as an answer that had stopped
                // mid-thought.
                const delegatedAgentActivity =
                  delegatedAgentActivityLabelForMessage(message);
                const delegatedAgentLabel = delegatedAgentActive
                  ? delegatedAgentActivity
                    ? delegatedWorkerStage
                      ? `${delegatedAgentActivity} · ${delegatedWorkerStage}`
                      : delegatedAgentActivity
                    : delegatedAgentCompleted
                  : delegatedAgentCompleted;
                const delegatedOutcomeNote =
                  !delegationInterrupted &&
                  !delegatedAgentActive &&
                  !supersededDelegationAssistants.has(index)
                    ? delegatedWorkersOutcomeNote(delegatedWorkers)
                    : undefined;
                const retryDelegation =
                  delegatedOutcomeNote &&
                  onRetryMessage &&
                  !activeRun &&
                  !conversationLocked
                    ? () => retryAssistantAsBranch(index)
                    : undefined;
                const responseFailure = (failureInline && index === lastAssistantIndex ? failureText : null)
                  || (message.failed ? message.runtimeError : null);
                // Failures use the same answer body and controls as every other
                // response. Preserve partial output and show the error once.
                const responseContent = continuation.fallbackContent || (delegationInterrupted ? "Interrupted" : [
                  visibleAssistantContent,
                  responseFailure?.trim() && responseFailure.trim() !== visibleAssistantContent.trim()
                    ? responseFailure
                    : !visibleAssistantContent.trim()
                      ? message.failed ? "Response failed." : responseInterrupted ? "Response stopped." : ""
                      : "",
                ].filter(Boolean).join("\n\n"));
                // Steers sit back to back under the message they followed,
                // above the whole response, thinking header included. The
                // runtime answers again from each steer, so the answer below
                // is the reply to the latest one and is never split by them.
                const rowCorrections =
                  inlinedCourseCorrections.byAssistantIndex.get(index) ?? [];
                // With intermediate responses on, progress notes are drawn
                // inline and steers sent between them sit in that timeline.
                // Like Codex: while the turn runs its notes are drawn inline
                // and the Thinking row (seconds, tokens) has no arrow; once the
                // answer is in, the notes live only inside that disclosure.
                const liveIntermediateTurn =
                  intermediateResponses &&
                  message.role === "assistant" &&
                  index === lastAssistantIndex &&
                  !inlineRunActive &&
                  !delegatedAgentActive &&
                  // A saved answer ends the live turn even while the run
                  // state that reported it catches up.
                  !answerSaved(message) &&
                  (streaming || activeRun);
                const progressLayout =
                  liveIntermediateTurn
                    ? interleaveProgressNotes(
                        message.progressNotes ?? [],
                        rowCorrections,
                        visibleAssistantContent,
                      )
                    : null;
                // While the turn runs, the text being streamed is not known to
                // be the answer: a tool call may still seal it into a note. Hold
                // it back until that is decided. Sealed, it types in as the next
                // dot; if the turn ends instead, it types in as the answer.
                const liveDraft =
                  liveIntermediateTurn && !responseFailure ? visibleAssistantContent : "";
                // Keyed on the client id: the server id arrives with the finished answer.
                const heldAnswerKey = message.clientMessageId ?? `row-${index}`;
                if (liveDraft.trim()) holdAnswer(heldAnswerKey);
                const liveTimeline = progressLayout
                  ? [
                      // A steer before the first note still belongs between the
                      // live activity header and its waiting dot, just like Garden.
                      ...progressLayout.leading.map((correction) => ({ kind: "correction" as const, correction })),
                      ...progressLayout.timeline,
                      // Steers sent while the held draft streamed follow the notes.
                      ...progressLayout.inline.map((correction) => ({ kind: "correction" as const, correction })),
                    ]
                  : [];
                // A steer Bread has not answered yet gets a pulsing dot at once.
                // So does one the runtime has not taken yet, whatever the
                // Intermediate responses setting: it is being held for the
                // turn's next opening and must not look ignored.
                const awaitingSteerReply = Boolean(
                  liveTimeline.at(-1)?.kind === "correction" ||
                  (message.role === "assistant" &&
                    index === lastAssistantIndex &&
                    (streaming || activeRun) &&
                    rowCorrections.some((correction) => correction.pending)),
                );
                const leadingCorrections = progressLayout ? [] : rowCorrections;
                // One task keeps one thinking header and set of controls.
                // A bot's separately delivered updates keep their own bubbles
                // and receipts. Never split paragraphs or expose filtered text.
                const tail = messages[index]!;
                const earlierReplies = botChat && replyParts && !liveDraft && !tail.failed && !tail.interrupted &&
                  tail.content.trim() && responseContent.trim() === message.content.trim()
                  ? replyParts.slice(0,-1).filter(part => {
                    const earlier = messages[part]!;
                    return !earlier.failed && !earlier.interrupted && earlier.content.trim();
                  }) : [];
                const answerBody = liveDraft ? "" : earlierReplies.length ? tail.content.trim() : responseContent;
                const retryResponse = !activeRun && !conversationLocked && !disabled
                  ? onRetryMessage && (message.interrupted || message.failed || index === lastAssistantIndex)
                    ? () => retryAssistantAsBranch(index)
                    // Earlier answers regenerate in place so later messages are untouched.
                    : onEditAssistantMessage && message.clientMessageId?.trim() && !message.pending
                      ? () => void regenerateInPlace(index)
                      : undefined
                  : undefined;
                return (
                <MentionedBot text={message.role === "assistant" ? messages[previousUserMessageIndex(messages, index)]?.content : undefined}>
                <div
                  className={timeSeparators[index] ? "space-y-3" : undefined}
                >
                  {timeSeparators[index] ? (
                    <ChatTimeSeparator
                      label={timeSeparators[index]}
                      dateTime={message.createdAt}
                    />
                  ) : null}
                  <div
                    className={message.role === "user" ? "group flex justify-end" : ""}
                    data-notification-message={message.role === "assistant" && !earlierReplies.length && !message.pending && responseContent.trim()
                      ? JSON.stringify(notificationMessageKeys(message)) : undefined}
                  >
                    <div ref={message.role === "user" ? sentBubbleRef(message) : undefined} className={message.role === "user"
                      ? `flex min-w-0 flex-col items-end gap-1 ${editingMessageId === messageBranchId(message, index) ? "w-full" : "w-fit max-w-[75%]"}`
                      : "w-full"}>
                    {leadingCorrections.length > 0 ? (
                      // Spaced like a user row of its own (hover actions plus
                      // the row gap), so the steer follows the question rather
                      // than reading as the start of the answer.
                      <div data-turn-corrections className="mb-14">
                        {leadingCorrections.map((correction) => (
                          <CourseCorrectionBubble
                            key={correction.id}
                            {...correction}
                          />
                        ))}
                      </div>
                    ) : null}
                    <MessageActionsSlot
                      verification={message.verification}
                      branch={message.role === "assistant" && !(runInFlight && index === lastAssistantIndex)
                        ? branchNavigationForAssistant(message, index) : undefined}
                      conversationId={surface !== "quartz_ai" ? sessionId : null}
                      messageId={message.clientMessageId ?? message.id ?? null}
                      canStar={(!temporaryChat || sideChat) && surface !== "quartz_ai"}
                      onReply={onAskSelection && !conversationLocked
                        ? (content) => replyToMessage(message, index, content) : undefined}
                      responseStartedAt={
                        message.responseStartedAt ?? message.createdAt
                      }
                      responseDurationMs={message.responseDurationMs}
                      responseCompletedAt={message.responseCompletedAt}
                      suppressActions={
                        message.delegatedAgentRun === true ||
                        (!delegationInterrupted && index === lastVisibleAssistantIndex && delegationInFlight) ||
                        (message.role === "assistant" &&
                          editingAssistantMessageId === assistantMessageEditId)
                      }
                    >
                    {message.role === "user" ? (
                      editingMessageId === messageBranchId(message, index) ? (
                        <ChatMessageAttachments
                          attachments={message.attachments?.filter(
                            (attachment) => !detachedAttachmentNames.includes(attachment.name),
                          )}
                          attachmentNames={message.attachmentNames?.filter(
                            (name) => !detachedAttachmentNames.includes(name),
                          )}
                          onRemove={(name) =>
                            setDetachedAttachmentNames((current) => [...current, name])
                          }
                        />
                      ) : (
                        <ChatMessageAttachments
                          attachments={message.attachments}
                          attachmentNames={message.attachmentNames}
                        />
                      )
                    ) : null}
                    {message.role === "user" ? (
                      <ChatVideoLinkEmbeds
                        text={message.content}
                        attachments={message.attachments}
                      />
                    ) : null}
                    {message.role === "assistant" &&
                    message.delegatedAgentPreamble &&
                    !message.godsEyeRun ? (
                      <div className="mb-3 text-sm leading-7 text-gray-200">
                        <ActivityPanel
                          activities={[]}
                          progressNotes={thinkingUpdates}
                          reasoning={message.reasoning}
                          answerContent={storedAssistantContent}
                          connection={delegatedAgentActive ? "streaming" : "idle"}
                          pendingPermission={null}
                          usage={message.usage}
                          responseDurationMs={message.responseDurationMs}
                          responseCompletedAt={delegatedAgentActive ? undefined : message.responseCompletedAt}
                          activePhaseStartedAt={delegatedAgentStartedAt}
                          onPermissionDecision={onPermissionDecision}
                          stateLabel={delegatedAgentLabel}
                          completedLabel={delegatedAgentCompleted}
                        />
                        {delegatedOutcomeNote ? (
                          <div
                            className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]"
                            role="status"
                            data-testid="delegated-worker-outcome"
                          >
                            <span>{delegatedOutcomeNote}</span>
                            {retryDelegation ? (
                              <button
                                type="button"
                                onClick={retryDelegation}
                                className="rounded-full border border-[var(--line)] px-2.5 py-0.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--paper-strong)]"
                              >
                                Retry
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                    {message.role === "user" ? (
                      editingMessageId === messageBranchId(message, index) ? (
                        <form
                          className="neu-chat-message neu-chat-message-user w-full min-w-0 rounded-[22px] p-3"
                          onSubmit={(event) => {
                            event.preventDefault();
                            saveMessageEdit(message, index);
                          }}
                        >
                          <textarea
                            value={messageEditText}
                            onChange={(event) => setMessageEditText(event.target.value)}
                            onKeyDown={(event) => {
                              if (
                                event.key === "Enter" &&
                                (event.ctrlKey || event.metaKey)
                              ) {
                                event.preventDefault();
                                event.currentTarget.form?.requestSubmit();
                              }
                            }}
                            rows={3}
                            className="block max-h-[60vh] min-h-24 w-full resize-none overflow-y-auto bg-transparent px-1 py-1 text-sm leading-6 text-[var(--ink)] outline-none [field-sizing:content]"
                            aria-label="Edit message"
                            autoFocus
                          />
                          <div className="mt-2 flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => setEditingMessageId(null)}
                              className="rounded-full px-3 py-1 text-xs text-[var(--ink-muted)] hover:bg-[var(--paper-strong)]"
                            >
                              Cancel
                            </button>
                            <button
                              type="submit"
                              disabled={activeRun || !messageEditText.trim()}
                              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--botanical-hover)] bg-[var(--botanical)] px-3 text-xs font-medium text-[var(--paper-raised)] shadow-sm transition-colors hover:bg-[var(--botanical-hover)] disabled:cursor-not-allowed disabled:border-[var(--line)] disabled:bg-[var(--line)] disabled:text-[var(--ink-muted)] disabled:shadow-none"
                            >
                              <span>Save &amp; send</span>
                              <svg
                                className="h-3.5 w-3.5"
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                                strokeWidth={2.2}
                                aria-hidden
                              >
                                <path strokeLinecap="round" strokeLinejoin="round" d="M12 19.5v-15m0 0-6 6m6-6 6 6" />
                              </svg>
                            </button>
                          </div>
                        </form>
                      ) : (
                        <>
                          {message.textSelection?.mode === "chat" ? (
                            <QuotedChatSelection selection={message.textSelection} />
                          ) : null}
                          {/* An image sent on its own is shown by its preview alone. */}
                          {visibleChatMessageText(message.content, message.attachments, message.attachmentNames) ? (
                          <div className="neu-chat-message neu-chat-message-user w-fit max-w-full rounded-[22px] px-4 py-2.5 text-sm leading-6">
                            <CollapsibleUserMessage
                              messageKey={messageBranchId(message, index)}
                            >
                              <UserMessageText content={message.content} />
                            </CollapsibleUserMessage>
                          </div>
                          ) : null}
                          <div className="mt-1 flex justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                            <button
                              type="button"
                              onClick={() =>
                                void copyUserMessage(
                                  message,
                                  messageBranchId(message, index),
                                )
                              }
                              className="rounded-md p-1.5 text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink-heading)]"
                              title={copiedUserId === messageBranchId(message, index) ? "Copied" : "Copy message"}
                              aria-label={copiedUserId === messageBranchId(message, index) ? "Message copied" : "Copy message"}
                            >
                              {copiedUserId === messageBranchId(message, index) ? (
                                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8} aria-hidden>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="m5 12 4 4L19 6" />
                                </svg>
                              ) : (
                                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7} aria-hidden>
                                  <rect x="8" y="8" width="11" height="11" rx="2" />
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
                                </svg>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => setPromptToSave(message.content)}
                              className="rounded-md p-1.5 text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink-heading)]"
                              title="Save to Prompts"
                              aria-label="Save message to Prompts"
                            >
                              <svg
                                className="h-4 w-4"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth={1.7}
                                aria-hidden
                              >
                                <path
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                  d="M6 4.75A1.75 1.75 0 0 1 7.75 3h8.5A1.75 1.75 0 0 1 18 4.75V21l-6-3.75L6 21V4.75Z"
                                />
                                <path strokeLinecap="round" d="M9 7.5h6" />
                              </svg>
                            </button>
                            {onEditMessage ? (
                              <button
                                type="button"
                                onClick={() =>
                                  beginMessageEdit(
                                    message,
                                    messageBranchId(message, index),
                                  )
                                }
                                disabled={activeRun}
                                className="rounded-md p-1.5 text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--ink-heading)] disabled:cursor-not-allowed disabled:opacity-35"
                                title="Edit message"
                                aria-label="Edit message and create a branch"
                              >
                                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7} aria-hidden>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L6.832 19.82a4.5 4.5 0 0 1-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 0 1 1.13-1.897L16.862 4.487Z" />
                                </svg>
                              </button>
                            ) : null}
                            {onDeleteMessage ? (
                              <button
                                type="button"
                                onClick={() => deleteMessageTurn(message, index)}
                                disabled={activeRun || conversationLocked}
                                className="rounded-md p-1.5 text-[var(--ink-muted)] transition hover:bg-[var(--paper-strong)] hover:text-[var(--danger)] disabled:cursor-not-allowed disabled:opacity-35"
                                title="Delete message"
                                aria-label="Delete this message and its answer"
                              >
                                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7} aria-hidden>
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 7h16M10 7V5.5A1.5 1.5 0 0 1 11.5 4h1A1.5 1.5 0 0 1 14 5.5V7m-7 0 .8 11.2A2 2 0 0 0 9.8 20h4.4a2 2 0 0 0 2-1.8L17 7" />
                                </svg>
                              </button>
                            ) : null}
                          </div>
                        </>
                      )
                    ) : isExternalAgentRunMessage(message) ? (
                      <div
                        onPointerUp={(event) => readRegionSelection(event.currentTarget, messageSelectionSourceId(message, index), receiveTextSelection)}
                        className={
                          message.delegatedAgentRun &&
                          !message.godsEyeRun
                            ? "hidden"
                            : "contents"
                        }
                        aria-hidden={
                          (message.delegatedAgentRun &&
                            !message.godsEyeRun) ||
                          undefined
                        }
                      >
                      {message.browserRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineBrowserRun
                          agentId={message.browserRun.agentId}
                          runId={message.browserRun.runId}
                          task={message.browserRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.agentBrowserRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineAgentBrowserRun
                          agentId={message.agentBrowserRun.agentId}
                          runId={message.agentBrowserRun.runId}
                          task={message.agentBrowserRun.task}
                          signInSurface={surface}
                          signInSessionId={sessionId}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.maxResearchRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineMaxResearchRun
                          runId={message.maxResearchRun.runId}
                          query={message.maxResearchRun.query}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          persistedDurationMs={message.responseDurationMs}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.deepResearchRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineDeepResearchRun
                          runId={message.deepResearchRun.runId}
                          query={message.deepResearchRun.query}
                          output={message.deepResearchRun.output}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.getDocRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineGetDocRun
                          runId={message.getDocRun.runId}
                          query={message.getDocRun.query}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.meetingNotesRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineMeetingNotesRun
                          runId={message.meetingNotesRun.runId}
                          task={message.meetingNotesRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.deepTutorRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineDeepTutorRun
                          runId={message.deepTutorRun.runId}
                          task={message.deepTutorRun.task}
                          capability={message.deepTutorRun.capability}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.agentReachRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineAgentReachRun
                          runId={message.agentReachRun.runId}
                          task={message.agentReachRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.musicProducerRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineMusicProducerRun
                          key={message.musicProducerRun.runId}
                          runId={message.musicProducerRun.runId}
                          task={message.musicProducerRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.careerOpsRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineCareerOpsRun
                          runId={message.careerOpsRun.runId}
                          task={message.careerOpsRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.openExecutiveRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenExecutiveRun
                          runId={message.openExecutiveRun.runId}
                          task={message.openExecutiveRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.vibeTradingRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineVibeTradingRun
                          runId={message.vibeTradingRun.runId}
                          task={message.vibeTradingRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.stockAnalystRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineStockAnalystRun
                          runId={message.stockAnalystRun.runId}
                          task={message.stockAnalystRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.deerFlowRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineDeerFlowRun
                          runId={message.deerFlowRun.runId}
                          task={message.deerFlowRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.tradingAgentsRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineTradingAgentsRun
                          runId={message.tradingAgentsRun.runId}
                          task={message.tradingAgentsRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.openPlanterRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenPlanterRun
                          runId={message.openPlanterRun.runId}
                          task={message.openPlanterRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.socialsManagerRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineSocialsManagerRun
                          runId={message.socialsManagerRun.runId}
                          brief={message.socialsManagerRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.hardwareBlueprintRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineHardwareBlueprintRun
                          runId={message.hardwareBlueprintRun.runId}
                          brief={message.hardwareBlueprintRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          persistedState={message.externalAgentState}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.parametricCadRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineParametricCadRun
                          runId={message.parametricCadRun.runId}
                          brief={message.parametricCadRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.openMontageRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenMontageRun
                          runId={message.openMontageRun.runId}
                          brief={message.openMontageRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.hyperframesRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineHyperframesRun
                          runId={message.hyperframesRun.runId}
                          brief={message.hyperframesRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.resource2SkillRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineResource2SkillRun
                          runId={message.resource2SkillRun.runId}
                          brief={message.resource2SkillRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.matraixRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineMatraixRun
                          runId={message.matraixRun.runId}
                          brief={message.matraixRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.godsEyeRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineGodsEyeRun
                          runId={message.godsEyeRun.runId}
                          task={message.godsEyeRun.task}
                          quiet={
                            message.godsEyeRun.quiet === true ||
                            message.delegatedAgentRun === true
                          }
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.classroomRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineClassroomRun
                          runId={message.classroomRun.runId}
                          brief={message.classroomRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.boltSlidesRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineBoltSlidesRun
                          runId={message.boltSlidesRun.runId}
                          brief={message.boltSlidesRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.openworkRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenworkRun
                          runId={message.openworkRun.runId}
                          task={message.openworkRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.openscienceRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenscienceRun
                          runId={message.openscienceRun.runId}
                          task={message.openscienceRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.praxistRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlinePraxistRun
                          runId={message.praxistRun.runId}
                          task={message.praxistRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.inboxZeroRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineInboxZeroRun
                          runId={message.inboxZeroRun.runId}
                          task={message.inboxZeroRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.vimaxRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineVimaxRun
                          runId={message.vimaxRun.runId}
                          brief={message.vimaxRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.voxDirectorRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineVoxDirectorRun
                          runId={message.voxDirectorRun.runId}
                          brief={message.voxDirectorRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.shortsRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineShortsRun
                          runId={message.shortsRun.runId}
                          task={message.shortsRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.formsmithRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineFormsmithRun
                          runId={message.formsmithRun.runId}
                          task={message.formsmithRun.task}
                          persistedContent={externalAgentCardContent(message)}
                          persistedOutcome={message.externalAgentOutcome}
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.videoUseRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineVideoUseRun
                          runId={message.videoUseRun.runId}
                          task={message.videoUseRun.task}
                          quiet={message.videoUseRun.quiet === true}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onSourceReady={onExternalAgentSourceReady}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.moneyPrinterRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineMoneyPrinterRun
                          runId={message.moneyPrinterRun.runId}
                          brief={message.moneyPrinterRun.brief}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.legalRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineLegalRun
                          runId={message.legalRun.runId}
                          task={message.legalRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.wardrobeRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineWardrobeRun
                          runId={message.wardrobeRun.runId}
                          task={message.wardrobeRun.task}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.codexRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenCodeRun
                          runId={message.codexRun.runId}
                          task={message.codexRun.task}
                          gardenSlug={message.codexRun.gardenSlug}
                          showEdits={false}
                          agentName="Codex"
                          apiSlug="codex"
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedActivity={message.externalAgentActivity}
                          persistedEdits={message.externalAgentEdits}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.claudeCodeRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenCodeRun
                          runId={message.claudeCodeRun.runId}
                          task={message.claudeCodeRun.task}
                          agentName="Claude Code"
                          apiSlug="claude-code"
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedActivity={message.externalAgentActivity}
                          persistedEdits={message.externalAgentEdits}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.paperOrchestraRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenCodeRun
                          runId={message.paperOrchestraRun.runId}
                          task={message.paperOrchestraRun.task}
                          agentName="PaperOrchestra"
                          apiSlug="paper-orchestra"
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedActivity={message.externalAgentActivity}
                          persistedEdits={message.externalAgentEdits}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted || index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.openCodeRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineOpenCodeRun
                          runId={message.openCodeRun.runId}
                          task={message.openCodeRun.task}
                          gardenSlug={message.openCodeRun.gardenSlug}
                          showEdits={false}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedActivity={message.externalAgentActivity}
                          persistedEdits={message.externalAgentEdits}
                          persistedUsage={message.usage}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : message.rufloRun ? (
                      <div className="text-sm leading-7 text-gray-200">
                        <InlineRufloRun
                          runId={message.rufloRun.runId}
                          task={message.rufloRun.task}
                          gardenSlug={message.rufloRun.gardenSlug}
                          showEdits={false}
                          persistedContent={message.content}
                          persistedOutcome={message.externalAgentOutcome}
                          persistedEdits={message.externalAgentEdits}
                          onRetry={
                            onRetryMessage &&
                            !activeRun &&
                            (message.interrupted ||
                              index === lastAssistantIndex)
                              ? () => retryAssistantAsBranch(index)
                              : undefined
                          }
                          onTerminal={(result) => {
                            if (message.clientMessageId) {
                              onExternalAgentTerminal?.(message.clientMessageId, result);
                            }
                          }}
                        />
                      </div>
                    ) : null}
                      </div>
                    ) : (
                      <div className="text-sm leading-7 text-gray-200">
                        <ThinkingRow locked={liveIntermediateTurn}>
                        <ActivityPanel
                          activities={
                            index === lastAssistantIndex && !inlineRunActive
                              ? interactiveActivity ? [...activities, interactiveActivity] : activities
                              : []
                          }
                          progressNotes={liveIntermediateTurn ? [] : thinkingUpdates}
                          // With intermediate responses on, the disclosure lists
                          // the notes the user watched, not reasoning summaries.
                          reasoning={intermediateResponses && thinkingUpdates.length ? undefined : message.reasoning}
                          answerContent={storedAssistantContent}
                          connection={
                            // A worker running behind this row keeps it alive
                            // even though the chat connection itself is idle:
                            // the turn is not over until its delegation is.
                            delegationInterrupted ? "idle" : delegatedAgentActive
                              ? "streaming"
                              : index === lastAssistantIndex && !inlineRunActive
                                ? streaming
                                  ? "streaming"
                                  : connection
                                : "idle"
                          }
                          pendingPermission={
                            index === lastAssistantIndex && !inlineRunActive
                              ? pendingPermission
                              : null
                          }
                          pendingClarification={
                            index === lastAssistantIndex && !inlineRunActive
                              ? pendingClarification
                              : null
                          }
                          restoredActivityLabel={message.activityLabel}
                          preparationLabel={index === lastAssistantIndex ? preparationLabel : undefined}
                          usage={totalUsage}
                          responseDurationMs={message.responseDurationMs}
                          responseCompletedAt={delegatedAgentActive ? undefined : message.responseCompletedAt}
                          // The row survives navigation even though this
                          // component's activity state does not. Its timestamp
                          // keeps a restored live timer on the original turn.
                          responseStartedAt={
                            delegatedAgentActive || isAgentContinuationResponse
                              ? undefined
                              : message.responseStartedAt ?? message.createdAt
                          }
                          // The delegation's own clock. Without it the timer
                          // restarts from zero when the worker phase begins,
                          // losing the time the turn had already spent.
                          activePhaseStartedAt={delegatedAgentStartedAt}
                          carriedDurationMs={carriedDurationMs}
                          onPermissionDecision={onPermissionDecision}
                          completedLabel={delegatedAgentLabel}
                          stateLabel={
                            responseInterrupted
                              ? "Interrupted"
                              : message.failed || continuation.failed
                                ? "Response interrupted"
                              : delegatedAgentActive && delegatedAgentLabel
                                ? delegatedAgentLabel
                                : isAgentContinuationResponse
                                  ? continuation.stateLabel
                                  : undefined
                          }
                          stateFailed={responseInterrupted || Boolean(message.failed) || continuation.failed}
                        />
                        </ThinkingRow>
                        {message.memoryUpdated ? (
                          <div className="mb-1.5 flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
                            <span aria-hidden>📖</span>
                            <span>Memory updated</span>
                          </div>
                        ) : null}
                        {inlineMapKind && sessionId && surface !== "quartz_ai" ? (
                          <InlineConversationMap
                            conversationPublicId={sessionId}
                            kind={inlineMapKind}
                            requestedAt={inlineMapRequestStartedAt}
                          />
                        ) : null}
                        {inlineSpotify && sessionId && surface !== "quartz_ai" ? (
                          <InlineSpotifyPlayer
                            key={`${sessionId}:${inlineSpotify.requestedAt ?? ""}`}
                            conversationPublicId={sessionId}
                            requestedAt={inlineSpotify.requestedAt}
                            turnPending={
                              index === lastAssistantIndex && runInFlight
                            }
                          />
                        ) : null}
                        {message.uiResources?.length ? (
                          <GenerativeUiRenderer
                            resources={message.uiResources}
                            conversationPublicId={sessionId}
                            onAction={handleGenerativeUiAction}
                            onFollowUp={handleGenerativeUiFollowUp}
                            activeProductComparison={activeProductComparison}
                          />
                        ) : null}
                        {index === lastAssistantIndex && message.clientMessageId ? (
                          <InteractiveAnswerContent
                            snapshot={interactiveAnswer}
                            clientMessageId={message.clientMessageId}
                            existingResourceIds={message.uiResources?.map((resource) => resource.id) ?? []}
                            onFollowUp={handleGenerativeUiFollowUp}
                            answerDone={newestAnswerDone}
                            onMounted={companionMounted}
                          />
                        ) : null}
                        {liveTimeline.length || awaitingSteerReply ? (
                          <InlineProgressNotes timeline={liveTimeline} live waiting={awaitingSteerReply} />
                        ) : null}
                        {earlierReplies.map(part => {
                          const earlier = messages[part]!;
                          const sourceId = messageSelectionSourceId(earlier,part);
                          return (
                            <div key={sourceId} className="mb-3" dir="auto"
                              data-notification-message={!earlier.pending ? JSON.stringify(notificationMessageKeys(earlier)) : undefined}>
                              <ReplyText className="bb-bot-reply">
                                <SelectableAssistantMarkdown content={earlier.content.trim()} sourceMessageId={sourceId}
                                  annotations={annotationsByMessage.get(sourceId) ?? []}
                                  onSelection={receiveTextSelection} onOpenAnnotation={openAnnotation} />
                              </ReplyText>
                            </div>
                          );
                        })}
                        {editingAssistantMessageId === assistantMessageEditId ? (
                          <form
                            className="w-full border-b border-transparent pb-1 focus-within:border-[var(--line-strong)]"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void saveAssistantMessageEdit(
                                message,
                                assistantMessageEditId,
                              );
                            }}
                          >
                            <textarea
                              value={assistantMessageEditText}
                              onChange={(event) =>
                                setAssistantMessageEditText(event.target.value)
                              }
                              onKeyDown={(event) => {
                                if (event.key === "Escape") {
                                  event.preventDefault();
                                  setEditingAssistantMessageId(null);
                                  setAssistantMessageEditText("");
                                } else if (
                                  event.key === "Enter" &&
                                  (event.ctrlKey || event.metaKey)
                                ) {
                                  event.preventDefault();
                                  event.currentTarget.form?.requestSubmit();
                                }
                              }}
                              className="max-h-[60vh] min-h-24 w-full resize-none overflow-y-auto bg-transparent p-0 text-sm leading-7 text-[var(--ink)] outline-none [field-sizing:content]"
                              aria-label="Edit assistant response"
                              autoFocus
                            />
                            <div className="mt-2 flex justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingAssistantMessageId(null);
                                  setAssistantMessageEditText("");
                                }}
                                disabled={savingAssistantMessageId === assistantMessageEditId}
                                className="rounded-full px-3 py-1 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-strong)] disabled:opacity-40"
                              >
                                Cancel
                              </button>
                              <button
                                type="submit"
                                disabled={
                                  savingAssistantMessageId === assistantMessageEditId ||
                                  !assistantMessageEditText.trim()
                                }
                                className="rounded-full bg-[var(--botanical)] px-3 py-1 text-xs font-medium text-[var(--paper-raised)] transition-[background-color,transform] duration-150 hover:bg-[var(--botanical-hover)] active:scale-[0.97] disabled:cursor-not-allowed disabled:bg-[var(--line)] disabled:text-[var(--ink-muted)]"
                              >
                                {savingAssistantMessageId === assistantMessageEditId
                                  ? "Saving."
                                  : "Save"}
                              </button>
                            </div>
                          </form>
                        ) : (
                          // An answer a recovery turn carries on is progress inside the
                          // same reply, drawn like the inline progress notes.
                          <ReplyText
                            className={botChat ? "bb-bot-reply" : continuedAssistants.has(index) ? "bb-continued-answer" : undefined}
                            notificationMessage={earlierReplies.length && !message.pending && answerBody.trim()
                              ? JSON.stringify(notificationMessageKeys(message)) : undefined}
                          >
                            {answerBody ? (
                              <TypeInAnswer id={heldAnswerKey} content={answerBody}>{(typedAnswer) => (
                                <SelectableAssistantMarkdown
                                  content={typedAnswer}
                                  onImplementPlan={!conversationLocked && !runInFlight && !streaming && surface !== "quartz_ai" && index === lastAssistantIndex ? implementPlan : undefined}
                                  sourceMessageId={messageSelectionSourceId(message, index)}
                                  annotations={annotationsByMessage.get(messageSelectionSourceId(message, index)) ?? []}
                                  onSelection={receiveTextSelection}
                                  onOpenAnnotation={openAnnotation}
                                />
                              )}
                              </TypeInAnswer>
                            ) : null}
                          </ReplyText>
                        )}
                      </div>
                    )}
                    {message.role === "assistant" &&
                    message.scheduledChatReceipt &&
                    !(runInFlight && index === lastAssistantIndex) ? (
                      <ScheduledChatReceiptCard
                        receipt={message.scheduledChatReceipt}
                      />
                    ) : null}
                    {message.role === "assistant" &&
                    sessionId &&
                    surface !== "quartz_ai" ? (
                      <InlineArtifactCards
                        ownerMessageId={
                          message.artifactMessageId ?? message.id ?? message.clientMessageId ?? ""
                        }
                        includeUnassigned={index === lastVisibleAssistantIndex}
                        thinking={
                          delegatedAgentActive ||
                          ((runInFlight || streaming) && index === lastAssistantIndex)
                        }
                       />
                     ) : null}
                    {message.role === "assistant" && sessionId && surface !== "quartz_ai" ? (
                      <InlineProposalCards ownerMessageId={message.artifactMessageId ?? message.id ?? null} />
                    ) : null}
                    {message.role === "assistant" && index === lastAssistantIndex && !inlineRunActive &&
                    !isExternalAgentRunMessage(message) && pendingClarification && onClarificationAnswer ? (
                      <ClarificationCard key={pendingClarification.requestId} prompt={pendingClarification} onAnswer={onClarificationAnswer} />
                    ) : null}
                    {message.role === "assistant" && editingAssistantMessageId !== assistantMessageEditId ? (
                      <TurnEditReview messages={messages} index={index} busy={delegatedAgentActive || inlineRunActive ||
                        ((runInFlight || streaming) && index === lastAssistantIndex && !answerSaved(message))} />
                    ) : null}
                    {message.role === "assistant" &&
                    !isExternalAgentRunMessage(message) &&
                    !continuedAssistants.has(index) &&
                    Boolean(responseContent.trim() || branchNavigationForAssistant(message, index)) &&
                    !((runInFlight || companionBuilding) && index === lastAssistantIndex) ? (
                      <AssistantMessageActions
                        humanizerReview={messageRewriteReview(message)}
                        naturalRewrite={naturalRewriteFor(message)}
                        content={responseContent}
                        // What happens to this answer is recorded against the
                        // turn that produced it. Quartz has no conversation of
                        // the reader's own, so it keeps the browser-local thumb.
                        conversationId={surface !== "quartz_ai" ? sessionId : null}
                        messageId={message.id ?? message.clientMessageId ?? null}
                        onEdit={
                          onEditAssistantMessage &&
                          Boolean(message.clientMessageId?.trim()) &&
                          Boolean(responseContent.trim()) &&
                          !message.pending &&
                          !activeRun &&
                          !conversationLocked &&
                          !disabled
                            ? () =>
                                beginAssistantMessageEdit(
                                  message,
                                  assistantMessageEditId,
                                  earlierReplies.length ? tail.content : responseContent,
                                )
                            : undefined
                        }
                        verification={message.verification}
                        branch={branchNavigationForAssistant(message, index)}
                        onRewrite={
                          onRetryMessage &&
                          message.content?.trim() &&
                          !activeRun &&
                          !conversationLocked &&
                          (message.failed || message.interrupted || index === lastAssistantIndex)
                            ? () => retryAssistantAsBranch(index)
                            : undefined
                        }
                        onRetry={retryResponse}
                        retrying={regenerating?.index === index && !regenerating.error}
                      />
                    ) : null}
                    {regenerating?.index === index && regenerating.error ? (
                      <p role="alert" className="mt-1 text-xs text-[var(--danger)]">{regenerating.error}</p>
                    ) : null}
                    </MessageActionsSlot>
                    </div>
                  </div>
                  {message.role === "user" && message.primaryAcknowledgment && !messages[index + 1]?.clientMessageId?.startsWith("primary-ack:") ? (
                    <p className={botChat ? "bb-bot-reply mt-5" : "mt-5 text-sm leading-relaxed text-foreground"} dir="auto">{message.primaryAcknowledgment}</p>
                  ) : null}
                </div>
                </MentionedBot>
              );
              }}
              />
              {sessionId && surface !== "quartz_ai" && lastVisibleAssistantIndex < 0 ? (
                <InlineArtifactCards ownerMessageId={null} thinking={runInFlight || streaming} />
              ) : null}
            </div>
            </InlineProposalCardsProvider>
            </InlineArtifactCardsProvider>
            </TurnEditReviewsProvider>
          )}

          {failureText && !failureInline ? (
            <div className="text-sm leading-relaxed">
              <ActivityPanel activities={[]} connection="error" pendingPermission={null} onPermissionDecision={onPermissionDecision} stateFailed stateLabel="Interrupted" />
              <div className={botChat ? "bb-bot-reply" : undefined}><ChatMarkdown content={failureText} /></div>
              <AssistantMessageActions
                content={failureText}
                onRetry={onRetryMessage && lastAssistantIndex >= 0 && !activeRun && !conversationLocked && !disabled
                  ? () => retryAssistantAsBranch(lastAssistantIndex) : undefined}
              />
            </div>
          ) : null}
          {attachmentPreparation?.turn ? <UploadTurnPreview turn={attachmentPreparation.turn} /> : null}
          {messages.some((message) => !message.modelChange) ? (
            <ChatDisclaimer />
          ) : null}
        </div>
      </div>
      </SideChatSurface>
        <ChatMessageRail
          surface={surface === "quartz_ai" ? "quartz-ai" : "hermes-chat"}
          items={railItems}
          scrollRef={transcriptScrollRef}
          bridge={transcriptVirtual}
        />
        <ChatJumpToBottom
          visible={transcriptAwayFromBottom}
          busy={Boolean(transcriptResponding)}
          onJump={jumpToNewestMessage}
        />
      </div>

      {selectionMenu ? (
        <ChatSelectionMenu
          selection={selectionMenu}
          highlighted={selectionIsHighlighted}
          highlightColor={selectionHighlightColor}
          note={selectedChatHighlight?.note}
          onHighlightColor={applySelectionHighlight}
          onRemoveHighlight={removeSelectionHighlight}
          onSaveNote={saveSelectionNote}
          onAskInChat={
            onAskSelection ? () => beginSelectionQuestion("chat") : undefined
          }
          onAskHere={
            onAskSelection ? () => beginSelectionQuestion("inline") : undefined
          }
          onClose={() => setSelectionMenu(null)}
        />
      ) : null}
      {visibleInlineAnswers.map((openAnswer) => {
        const source = sourceAnswer?.selection.id === openAnswer.id ? sourceAnswer : undefined;
        const latest: InlineSelectionThread | undefined = source?.loading || source?.error
          ? { selection: source.selection, pending: false, answer: source.error || "Loading saved answer." }
          : inlineSelectionThreads.get(openAnswer.id) ?? (source ? { selection: source.selection, pending: false } : undefined);
        if (!latest) return null;
        const attempts = latest.pending ? undefined : latest.attempts;
        const attemptIndex = attempts ? Math.min(inlineAttemptChoice[openAnswer.id] ?? attempts.length - 1, attempts.length - 1) : 0;
        const thread = attempts?.[attemptIndex] ?? latest;
        const showAttempt = (index: number) => setInlineAttemptChoice(current => ({ ...current, [openAnswer.id]: index }));
        return (
          <InlineSelectionAnswerPopover
            key={openAnswer.id}
            anchor={openAnswer.anchor}
            branch={attempts && attempts.length > 1 ? {
              current: attemptIndex + 1, total: attempts.length,
              onPrevious: () => showAttempt(Math.max(0, attemptIndex - 1)),
              onNext: () => showAttempt(Math.min(attempts.length - 1, attemptIndex + 1)),
            } : undefined}
            newQuestionRequest={openAnswer.newQuestion}
            // The transcript hides cards while an Ask here run is active; the
            // run's own box is where its approval or question must appear.
            pendingPermission={thread.pending && inlineRunActive ? pendingPermission : null}
            onPermissionDecision={onPermissionDecision}
            pendingClarification={thread.pending && inlineRunActive ? pendingClarification : null}
            onClarificationAnswer={onClarificationAnswer}
            selection={thread.selection}
            suggestionSelection={thread.selection}
            suggestionModel={model}
            question={thread.question}
            questionAttachments={thread.attachments}
            answer={thread.answer}
            reasoning={thread.reasoning}
            progressNotes={thread.progressNotes}
            pending={thread.pending}
            usage={thread.usage}
            responseDurationMs={thread.responseDurationMs}
            responseCompletedAt={thread.responseCompletedAt}
            verification={thread.verification}
            startedAt={thread.startedAt}
            answerMessageId={thread.answerMessageId}
            starMessageId={thread.starMessageId}
            artifacts={thread.artifactMessageId && surface !== "quartz_ai" ? <>
              {thread.uiResources?.length ? (
                <GenerativeUiRenderer
                  resources={thread.uiResources}
                  conversationPublicId={sessionId}
                  onAction={handleGenerativeUiAction}
                  onFollowUp={handleGenerativeUiFollowUp}
                  activeProductComparison={activeProductComparison}
                />
              ) : null}
              {!thread.pending && thread.clientMessageId && sessionId ? (
                <InteractiveAnswerWatcher
                  conversationPublicId={sessionId}
                  clientMessageId={thread.clientMessageId}
                  existingResourceIds={thread.uiResources?.map((resource) => resource.id) ?? []}
                  completedAt={thread.responseCompletedAt}
                  gardenSlug={gardenSlug}
                  onFollowUp={handleGenerativeUiFollowUp}
                />
              ) : null}
              <InlineArtifactCards conversationId={sessionId} ownerMessageId={thread.artifactMessageId} />
            </> : undefined}
            conversationId={surface !== "quartz_ai" ? sessionId : null}
            canStar={(!temporaryChat || sideChat) && surface !== "quartz_ai"}
            persistDraft={!temporaryChat || sideChat}
            onReply={onAskSelection && !thread.pending && !conversationLocked && !source?.loading && !source?.error ? replyToInlineAnswer : undefined}
            replyCount={replyCountFor(thread.answerMessageId)}
            annotations={
              thread.answerMessageId
                ? annotationsByMessage.get(thread.answerMessageId)
                : undefined
            }
            onSelection={receiveTextSelection}
            onOpenAnnotation={openAnnotation}
            onClose={() => {
              if (source) {
                source.onClose();
                setOpenInlineAnswers([]);
                return;
              }
              setOpenInlineAnswers((current) => closeInlineAnswer(current, openAnswer.id, inlineAnswerTree));
            }}
            onDelete={() => {
              if (source) { source.onDelete(); setOpenInlineAnswers([]); }
              void deleteInlineSelection(thread.selection);
            }}
            onStop={thread.pending ? (onAbortInline ? () => onAbortInline(thread.selection.id) : stopInlineAnswer) : undefined}
            onAskAgain={
              onAskSelection && !thread.pending && !conversationLocked && !source?.loading && !source?.error
                ? (question, attachments) =>
                    askInlineSelectionAgain(thread.selection, question, attachments)
                : undefined
            }
          />
        );
      })}

      <div ref={composerInset.ref} className="bb-composer-overlay px-4 pb-3">
        {beforeComposer ? (
          <div
            className={`mx-auto w-full ${chatColumnWidthClass}`}
          >
            {beforeComposer}
          </div>
        ) : null}
        <LiveCodeChanges
          active={runInFlight || streaming}
          conversationId={surface !== "quartz_ai" ? sessionId : null}
          clientMessageId={newestAssistant?.clientMessageId}
        />
        <AssistantComposer
          personalizedSuggestions={personalizedSuggestions && !temporaryChat}
          suggestionPageTitle={suggestionPageTitle}
          suggestionPage={suggestionPage}
          className={`mx-auto w-full ${chatColumnWidthClass}`}
          compact={compact}
          value={input}
          onChange={onInputChange}
          onSubmit={submitComposer}
          onSubmitDuringRun={
            composerSelection?.mode === "inline" &&
            activeRun &&
            !externalRunActive
              ? submitComposer
              : undefined
          }
          onRunWorkflow={onRunWorkflow}
          history={sentMessages}
          textareaRef={composerTextareaRef}
          // While an answer is in flight, the composer is for a follow-up that
          // joins the visible queue. Transcript-history loading still keeps the
          // surface's ordinary invitation because no answer is being written.
          placeholder={
            runInFlight && !respondingToInlineSelection
              ? "Follow up."
              : (placeholder ?? "Ask the agent.")
          }
          viewportBoundedIntelligence={viewportBoundedIntelligence}
          disabled={conversationLocked}
          loading={conversationLoading}
          queueDisabled={Boolean(disabled)}
          isSending={streaming && !respondingToInlineSelection}
          canSubmit={Boolean(input.trim() || (!streaming && attachments?.length))}
          model={model ?? ""}
          models={models ?? []}
          onModelChange={onModelChange ?? (() => undefined)}
          reasoningEffort={reasoningEffort ?? DEFAULT_ASSISTANT_REASONING_EFFORT}
          onReasoningEffortChange={onReasoningEffortChange ?? (() => undefined)}
          intelligenceModes={intelligenceModes}
          onAddDocuments={onAddDocuments}
          onOpenGardenChat={onOpenGardenChat}
          onPasteFiles={onPasteFiles}
          attachmentPreparation={attachmentPreparation}
          attachments={attachments}
          onRemoveAttachment={onRemoveAttachment}
          onReplaceAttachment={onReplaceAttachment}
          statusMessage={statusMessage}
          browserAgent={browserAgent}
          onClearBrowserAgent={onClearBrowserAgent}
          onSelectBrowserAgent={onSelectBrowserAgent}
          agentBrowserAgent={agentBrowserAgent}
          onClearAgentBrowser={onClearAgentBrowser}
          onSelectAgentBrowser={onSelectAgentBrowser}
          agentReachAgent={agentReachAgent}
          onClearAgentReach={onClearAgentReach}
          onSelectAgentReach={onSelectAgentReach}
          getDocAgent={getDocAgent}
          onClearGetDoc={onClearGetDoc}
          onSelectGetDoc={onSelectGetDoc}
          meetingNotesAgent={meetingNotesAgent}
          onClearMeetingNotes={onClearMeetingNotes}
          onSelectMeetingNotes={onSelectMeetingNotes}
          onMeetingRecorded={onMeetingRecorded}
          deepTutorAgent={deepTutorAgent}
          onClearDeepTutor={onClearDeepTutor}
          onSelectDeepTutor={onSelectDeepTutor}
          musicProducerAgent={musicProducerAgent}
careerOpsAgent={careerOpsAgent}
          onClearMusicProducer={onClearMusicProducer}
onClearCareerOps={onClearCareerOps}
          onSelectMusicProducer={onSelectMusicProducer}
onSelectCareerOps={onSelectCareerOps}
          openExecutiveAgent={openExecutiveAgent}
          onClearOpenExecutive={onClearOpenExecutive}
          onSelectOpenExecutive={onSelectOpenExecutive}
          vibeTradingAgent={vibeTradingAgent}
          onClearVibeTrading={onClearVibeTrading}
          onSelectVibeTrading={onSelectVibeTrading}
          stockAnalystAgent={stockAnalystAgent}
          onClearStockAnalyst={onClearStockAnalyst}
          onSelectStockAnalyst={onSelectStockAnalyst}
          deerFlowAgent={deerFlowAgent}
          onClearDeerFlow={onClearDeerFlow}
          onSelectDeerFlow={onSelectDeerFlow}
          tradingAgentsAgent={tradingAgentsAgent}
          tradingAgentsSeed={tradingAgentsSeed}
          onClearTradingAgents={onClearTradingAgents}
          onSelectTradingAgents={onSelectTradingAgents}
          onSubmitTradingAgents={onSubmitTradingAgents}
          shortsAgent={shortsAgent}
          shortsSeed={shortsSeed}
          onClearShorts={onClearShorts}
          onSelectShorts={onSelectShorts}
          onSubmitShorts={onSubmitShorts}
          formsmithAgent={formsmithAgent}
          onClearFormsmith={onClearFormsmith}
          onSelectFormsmith={onSelectFormsmith}
          onSubmitFormsmith={onSubmitFormsmith}
          deepResearchAgent={deepResearchAgent}
          onClearDeepResearch={onClearDeepResearch}
          onSelectDeepResearch={onSelectDeepResearch}
          openPlanterAgent={openPlanterAgent}
          onClearOpenPlanter={onClearOpenPlanter}
          onSelectOpenPlanter={onSelectOpenPlanter}
          onSelectSocialsManager={onSelectSocialsManager}
          onSelectHardwareBlueprint={onSelectHardwareBlueprint}
          onSelectParametricCad={onSelectParametricCad}
          onSelectHyperframes={onSelectHyperframes}
          onSelectResource2Skill={onSelectResource2Skill}
          onSelectMatraix={onSelectMatraix}
          onSelectBoltSlides={onSelectBoltSlides}
          onSelectClassroom={onSelectClassroom}
          onSelectGodsEye={onSelectGodsEye}
          onSelectOpenMontage={onSelectOpenMontage}
          onSelectOpenwork={onSelectOpenwork}
          onSelectOpenscience={onSelectOpenscience}
          onSelectPraxist={onSelectPraxist}
          onSelectMaxResearch={onSelectMaxResearch}
          onSelectInboxZero={onSelectInboxZero}
          onSelectVimax={onSelectVimax}
          onSelectVoxDirector={onSelectVoxDirector}
          onSelectMoneyPrinter={onSelectMoneyPrinter}
          onSelectLegal={onSelectLegal}
          onSelectWardrobe={onSelectWardrobe}
          openCodeAgent={openCodeAgent}
          onClearOpenCode={onClearOpenCode}
          onSelectOpenCode={onSelectOpenCode}
          codexAgent={codexAgent}
          onClearCodex={onClearCodex}
          onSelectCodex={onSelectCodex}
          rufloAgent={rufloAgent}
          onClearRuflo={onClearRuflo}
          onSelectRuflo={onSelectRuflo}
          voiceMessages={voiceHostMessages(messages, activities, runInFlight)}
          onVoiceRecord={appendExternalAgentTurn ? (exchange) => appendExternalAgentTurn({
            clientMessageId: exchange.clientMessageId,
            userContent: exchange.user,
            assistantContent: exchange.assistant,
            outcome: "completed",
          }) : undefined}
          voiceCreatedConversationId={createdSessionId}
          voiceClarification={pendingClarification}
          voicePermission={pendingPermission ? { requestId: pendingPermission.requestId, description: pendingPermission.description, allowSession: pendingPermission.allowSession } : null}
          onVoicePermission={onPermissionDecision}
          headerContent={queuedFollowUpsHeader || composerSelection ? (
            <>
              {queuedFollowUpsHeader}
              {composerSelection ? (
                <SelectionComposerContext
                  selection={composerSelection}
                  onCancel={cancelSelectionQuestion}
                  widthClassName={chatColumnWidthClass}
                  attached
                />
              ) : null}
            </>
          ) : undefined}
          capabilitySessionId={sessionId}
          capabilitySurface={surface}
          capabilityGardenSlug={gardenSlug}
          runState={respondingToInlineSelection || locallyStopped ? "idle" : runState}
          externalRunActive={externalRunActive || respondingToInlineSelection}
          onSteerNext={steerNext}
          onQueueSteer={(text, queuedAttachments) => {
            queueFollowUp(text, [...(captureQueuedAttachments?.() ?? []), ...queuedAttachments], composerSelection ?? undefined, { steer: steerOnSend });
            setComposerSelection(null);
          }}
          // An "Ask here" turn is the popover's run, not the chat's: its
          // question and answer never enter the transcript, so a square where
          // the send button lives would be stopping something the composer is
          // not showing. The popover carries that turn's own Stop instead.
          onStop={canStop && !respondingToInlineSelection ? stopEverything : undefined}
          permissionPending={Boolean(pendingPermission)}
          clarificationPending={Boolean(pendingClarification) && !composerSelection}
        />
      </div>
      {promptToSave !== null ? (
        <SavePromptDialog
          content={promptToSave}
          onClose={() => setPromptToSave(null)}
        />
      ) : null}
      {messageDeleteDialog}
    </div>
    </BotConversationProvider>
  );
}
