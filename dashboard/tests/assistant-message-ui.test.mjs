import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const source = (relativePath) =>
  fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");

const actions = source("../src/app/components/assistant-message-actions.tsx");
const responseMeta = source(
  "../src/app/components/assistant-response-meta.tsx",
);
const activity = source("../src/app/components/hermes/activity-panel.tsx");
const timing = source("../src/lib/assistant-activity-timing.ts");
const evidence = source("../src/app/components/hermes/evidence-panel.tsx");
const runtime = source(
  "../src/app/components/hermes/agent-runtime-panel.tsx",
);
const agentSession = source(
  "../src/app/components/hermes/use-agent-session.ts",
);
const messageRoute = source(
  "../src/app/api/hermes/sessions/[sessionId]/messages/[clientMessageId]/route.ts",
);
const sessionPresentation = source("../src/lib/hermes/session-presentation.ts");
const eventStream = source("../src/lib/hermes/event-stream.ts");
const conversationStore = source("../src/lib/conversations/store.ts");
const chatSessionsRoute = source("../src/app/api/chat-sessions/route.ts");
const chatSessionRoute = source(
  "../src/app/api/chat-sessions/[sessionId]/route.ts",
);
const workspace = source(
  "../src/app/gardens/[clusterSlug]/workspace-client.tsx",
);
const gardenAssistant = source("../src/app/garden/garden-assistant.tsx");
const terminal = source(
  "../src/app/components/hermes/dashboard-agent-terminal.tsx",
);
const gardenAgentChat = source(
  "../src/app/components/hermes/garden-agent-chat.tsx",
);
const knowledgeTerminal = source(
  "../src/app/components/knowledge-terminal.tsx",
);
const composer = source("../src/app/components/assistant-composer.tsx");
const chatMarkdown = source("../src/app/components/chat-markdown.tsx");
const commandText = source(
  "../src/app/components/hermes/command-text.tsx",
);
const globalStyles = source("../src/app/globals.css");
const quartzActivity = source(
  "../../quartz/quartz/components/scripts/breadboardAI.inline.ts",
);

// Render the production rows so copy and fallback changes are checked through
// the states users see, rather than through the spelling of a ternary.
const dashboardRoot = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
  absWorkingDir: dashboardRoot,
  stdin: { resolveDir: dashboardRoot, loader: "tsx", contents: `
    export { default as AssistantResponseMeta } from './src/app/components/assistant-response-meta';
    export { default as ActivityPanel } from './src/app/components/hermes/activity-panel';
  ` },
  bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
  external: ["react", "react-dom", "react/jsx-runtime"], logLevel: "silent",
});
const renderedModule = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url), renderedModule, renderedModule.exports,
);
const { AssistantResponseMeta, ActivityPanel } = renderedModule.exports;
const renderMeta = props => renderToStaticMarkup(createElement(AssistantResponseMeta, props));
const renderActivity = props => renderToStaticMarkup(createElement(ActivityPanel, {
  activities: [], connection: "idle", pendingPermission: null,
  onPermissionDecision() {}, ...props,
}));

test("thinking remains visible with response metadata and shimmers while active", () => {
  assert.match(activity, /<AssistantResponseMeta/);
  assert.match(responseMeta, /thinking-shimmer/);
  assert.match(responseMeta, /text-sm leading-6/);
  assert.match(responseMeta, /formatResponseDuration/);
  assert.match(activity, /assistantResponseElapsedMs/);
  assert.match(
    activity,
    /reportedDurationMs: responseDurationMs \?\? usage\?\.responseDurationMs/,
  );
  assert.match(timing, /Math\.min\(\.\.\.starts\)/);
  assert.match(timing, /Math\.max\(\.\.\.completions\)/);
  assert.match(
    timing,
    /!input\.active[\s\S]*?input\.reportedDurationMs[\s\S]*?if \(startedAt !== null\)[\s\S]*?end - startedAt/,
    "persisted duration owns completed rows while live rows use wall-clock timestamps",
  );
  assert.match(responseMeta, /formatTokenCount/);
  const pending = renderMeta({ active: true, responseDurationMs: 2_000 });
  assert.match(pending, /usage pending/);
  assert.match(pending, /aria-label="Assistant thinking and token usage"/);
  assert.match(pending, /thinking-shimmer/);
  assert.doesNotMatch(responseMeta, /tokens unavailable/);
  // The row states one answer's cost. A cumulative session snapshot belongs to
  // the whole conversation, so it must never be printed as this message's count.
  assert.match(responseMeta, /usage\?\.scope === "session"/);
  assert.match(responseMeta, /const responseTokens =\s*sessionSnapshot \|\| noTokenReport \? undefined/);
  assert.doesNotMatch(responseMeta, /session total/);
  assert.doesNotMatch(responseMeta, /apiCalls/);
  // The panel itself; its clarification countdown may render nothing until it has ticked.
  const activityPanelBody = activity.slice(activity.indexOf("export default function ActivityPanel("),
    activity.indexOf("\nfunction ", activity.indexOf("export default function ActivityPanel(")));
  assert.ok(activityPanelBody.length > 200);
  assert.doesNotMatch(
    activityPanelBody,
    /return null/,
    "every assistant response must retain its thinking and token metadata row",
  );
  assert.doesNotMatch(activity, /\{reasoning\}/);
  assert.doesNotMatch(activity, /hasReasoningSummary/);
  assert.doesNotMatch(
    activity,
    />\s*Stop\s*</,
    "the response metadata row must not render a second Stop control",
  );
  assert.match(globalStyles, /@keyframes thinking-shimmer/);
  assert.match(
    globalStyles,
    /@keyframes thinking-shimmer[\s\S]*?from \{\s*background-position: 180% 0;[\s\S]*?to \{\s*background-position: -180% 0;/,
  );
  assert.match(
    globalStyles,
    /prefers-reduced-motion:[\s\S]*?\.thinking-shimmer/,
  );
});

test("thinking metadata never renders a second status-description line", () => {
  assert.doesNotMatch(responseMeta, /\{summary \? \(/);
  assert.doesNotMatch(responseMeta, /title=\{summary\}/);
});

test("live turns hold Thinking for five seconds, restore activity, then settle on Thought", t => {
  // The row stays on the message for good, so once the turn is over it should
  // say what the assistant did rather than what it is doing.
  assert.match(
    responseMeta,
    /const displayLabel = label === "Thinking" && !active\s*\? failed \? "Response interrupted" : "Thought"/,
  );
  assert.match(responseMeta, /\{displayLabel\}<\/span>/);
  // A caller's own label already describes a state ("Interrupted", an
  // artifact's) and must be shown exactly as given.
  assert.match(activity, /const liveActivity = activities\.findLast/);
  assert.match(activity, /assistantLiveActivityReady\(elapsedMs\)/);
  const now = Date.parse("2026-11-06T10:00:10Z");
  t.mock.method(Date, "now", () => now);
  const live = { connection: "streaming", restoredActivityLabel: "Reading sources" };
  assert.match(renderActivity({ ...live, responseStartedAt: new Date(now - 4_999).toISOString() }), />Thinking<\/span>/);
  assert.match(renderActivity({ ...live, responseStartedAt: new Date(now - 5_000).toISOString() }), />Reading sources<\/span>/);
  assert.match(renderActivity({ ...live, responseStartedAt: new Date(now - 5_000).toISOString(), activities: [
    { id: "tool", kind: "tool", status: "running", label: "Checking the result", startedAt: new Date(now - 5_000).toISOString() },
  ] }), />Checking the result<\/span>/, "current activity outranks the restored fallback");
  const completed = renderActivity({ ...live, responseStartedAt: new Date(now - 5_000).toISOString(), responseCompletedAt: new Date(now).toISOString(), answerContent: "The result." });
  assert.match(completed, />Thought<\/span>/);
  assert.match(completed, /data-response-state="complete"/);
  assert.doesNotMatch(completed, /thinking-shimmer|usage pending|Reading sources/);
  assert.match(activity, /pendingPermission[\s\S]*?"Waiting for permission"/);
  assert.match(
    activity,
    /const effectiveLabel = responseActive[\s\S]*?showLiveActivity[\s\S]*?liveLabel[\s\S]*?: "Thinking"/,
  );
  assert.match(timing, /ASSISTANT_LIVE_ACTIVITY_DELAY_MS = 5_000/);
  assert.match(runtime, /stateLabel=\{\s*responseInterrupted\s*\?\s*"Interrupted"/);
  // The accessible name follows the visible one instead of saying "thinking"
  // under a row that reads Thought.
  assert.match(responseMeta, /\$\{displayLabel\.toLowerCase\(\)\}/);
});

test("completed response duration remains attached to restored assistant messages", () => {
  assert.match(agentSession, /responseDurationMs\?: number/);
  assert.match(agentSession, /commitResponseDuration/);
  assert.match(
    agentSession,
    /responseDurationMs: Math\.max\(0, completedAtMs - responseStartedAtMs\)/,
  );
  assert.doesNotMatch(runtime, /message\.responseDurationMs !== undefined/);
  assert.match(
    runtime,
    /responseDurationMs=\{message\.responseDurationMs\}/,
  );
  assert.match(eventStream, /\.\.\.\(responseDurationMs !== undefined/);
  assert.match(sessionPresentation, /metadata\.responseDurationMs/);
  assert.match(sessionPresentation, /presented\.updatedAt/);
  assert.match(conversationStore, /updatedAt: row\.updated_at/);
  for (const transcript of [workspace, gardenAssistant]) {
    assert.match(transcript, /responseDurationMs\?: number/);
    assert.match(transcript, /responseDurationMs=\{/);
  }
  assert.match(chatSessionRoute, /mergeRuntimeMetadata/);
  assert.match(chatSessionRoute, /metadata\.responseDurationMs/);
  assert.match(chatSessionsRoute, /parseResponseDuration/);
});

test("completed thinking disclosures show the original progress timeline", () => {
  assert.match(activity, /reasoning\?: string/);
  assert.doesNotMatch(activity, /data-response-reasoning|ThinkingActivity|ChatMarkdown/);
  assert.match(activity, /disclosureExpanded=\{canDisclose \? progressOpen : undefined\}/);
  assert.match(activity, /canDisclose && progressOpen/);
  assert.doesNotMatch(activity, /No thinking details were recorded/);
  assert.match(sessionPresentation, /reasoning: metadata\.reasoning/);
});

test("tool-boundary prose stays behind the thinking disclosure", () => {
  const serverDelta = eventStream.slice(
    eventStream.indexOf('if (event.type === "assistant.delta")'),
    eventStream.indexOf('} else if (event.type === "assistant.segment")'),
  );
  assert.match(serverDelta, /if \(streamIntermediateResponses\) \{[\s\S]*?\.seq = \+\+deltaSequence;[\s\S]*?\} else \{\s*forwardEvent = false;/,
    "deltas stream as a live draft unless intermediate responses are off");

  const serverCompletion = eventStream.slice(
    eventStream.indexOf('} else if (event.type === "assistant.completed")'),
    eventStream.indexOf('} else if (event.type === "tool.started")'),
  );
  assert.match(serverCompletion, /forwardEvent = false/);
  assert.match(eventStream, /const emitStableAnswer = \(\) =>/);
  assert.match(eventStream, /replacementText: assistantText/);
  const idleStart = eventStream.lastIndexOf('if (event.payload.status === "idle") {');
  const idleCompletion = eventStream.slice(idleStart, eventStream.indexOf('finalize("idle");', idleStart));
  const outputGuard = idleCompletion.indexOf("if (!sawTurnOutput) continue;");
  const answerEmission = idleCompletion.indexOf("emitStableAnswer();");
  assert.ok(idleStart >= 0 && outputGuard >= 0 && answerEmission > outputGuard,
    "a replayed idle frame must not consume the stable answer emission");
  assert.match(idleCompletion, /getRuntimeRun\(streamRun\.id\)\?\.status !== "active"[\s\S]*?return;/,
    "a cancelled turn cannot publish a late answer");
  assert.match(idleCompletion, /emitStableAnswer\(\);\s*emit\(event\);/,
    "the owned answer must precede its terminal idle status");
  assert.ok(
    eventStream.indexOf("emitStableAnswer();", eventStream.indexOf("for await")) <
      eventStream.indexOf("if (forwardEvent) emit(event);"),
    "the stable answer must be emitted before the terminal status",
  );

  const clientSegment = agentSession.slice(
    agentSession.indexOf('case "assistant.segment":'),
    agentSession.indexOf('case "reasoning.status":'),
  );
  assert.match(clientSegment, /progressNotes/);
  assert.match(clientSegment, /payload\.streamed === true\)[\s\S]*?content: ""/,
    "a classified streamed draft moves out of the answer bubble into the progress notes");
  assert.match(activity, /progressNotes\?: string\[\]/);
  assert.match(activity, /data-response-progress/);
  assert.match(activity, /aria-label="Thinking updates"/);
  assert.match(activity, /grid-cols-\[8px_minmax\(0,1fr\)\]/);
  assert.match(activity, /bg-\[var\(--botanical\)\]/);
  assert.match(activity, /setProgressOpen\(\(open\) => !open\)/);
  assert.match(responseMeta, /aria-expanded=\{disclosureExpanded\}/);
  assert.match(responseMeta, /aria-controls=\{disclosureControls\}/);
  assert.match(runtime, /assistantVisibleContent/);
  assert.match(workspace, /assistantVisibleContent/);
  assert.match(gardenAssistant, /assistantVisibleContent/);
  assert.match(runtime, /progressNotes=\{thinkingUpdates\}/);
  assert.match(workspace, /progressNotes=\{thinkingUpdates\}/);
  assert.match(gardenAssistant, /progressNotes=\{hideNotes \? \[\] : delegatedThinkingUpdates\(message\)\}/);
  assert.match(eventStream, /progressNotes\.length \? \{ progressNotes \} : \{\}/);
  assert.match(sessionPresentation, /metadata\.progressNotes/);
});

test("clarification replies remain runtime input instead of transcript messages", () => {
  assert.match(agentSession, /clarificationAnswer: true/);
  assert.match(conversationStore, /clarificationAnswer\?: boolean/);
  assert.match(conversationStore, /\{ clarificationAnswer: true \}/);
  assert.match(sessionPresentation, /metadata\.clarificationAnswer === true/);
  assert.match(chatSessionsRoute, /parseClarificationAnswer\(/);
  assert.match(chatSessionRoute, /record\.clarificationAnswer === true/);
  // The Terminal hides them through the shared correction index (run for real
  // in clarification-transcript.test.mjs).
  assert.match(runtime, /indexCourseCorrections\(messages\)/);
  assert.match(
    source("../src/lib/steered-response.ts"),
    /if \(isClarificationAnswerMessage\(message\)\) \{\s*hiddenMessageIndices\.add\(index\);/,
  );
  assert.match(workspace, /corrections\.hiddenMessageIndices\.has\(index\)/);
  assert.match(workspace, /indexCourseCorrections\(messages, pendingSteers\)/);
});

test("Quartz activity states use full sentences without status glyphs", () => {
  assert.match(quartzActivity, /function activityStatusSentence/);
  assert.match(quartzActivity, /Done thinking\./);
  assert.match(quartzActivity, /Finished writing the answer\./);
  assert.match(quartzActivity, /Permission is required\./);
  assert.match(quartzActivity, /Permission was denied\./);
  assert.match(quartzActivity, /\$\{phrase\} failed\./);
  assert.match(quartzActivity, /\$\{phrase\} was cancelled\./);
  assert.doesNotMatch(quartzActivity, /function statusGlyph/);
  assert.doesNotMatch(quartzActivity, /const glyph\s*=/);
  assert.match(quartzActivity, /activityStatusSentence\(entry\)/);
});

test("evidence opens from the overflow menu without a standalone disclosure", () => {
  assert.match(evidence, /role="dialog"/);
  assert.match(evidence, /aria-label="Response evidence"/);
  assert.doesNotMatch(evidence, /<details/);
  assert.doesNotMatch(evidence, /<summary/);
  assert.doesNotMatch(evidence, /View evidence/);
  assert.match(evidence, /neu-popover/);
  assert.match(evidence, /border border-\[var\(--line\)\]/);
  assert.doesNotMatch(evidence, /Garden grounding/);
  assert.doesNotMatch(evidence, /Garden not consulted for this answer\./);
  assert.match(evidence, /Open source page/);

  const menuStart = actions.indexOf('aria-label="More response actions menu"');
  const menuEnd = actions.indexOf("{evidenceOpen", menuStart);
  const overflowMenu = actions.slice(menuStart, menuEnd);
  assert.match(overflowMenu, /View evidence/);
  assert.doesNotMatch(
    overflowMenu,
    /\{verification\s*\?\s*\(/,
    "View evidence must be present even when no verification ledger was recorded",
  );
  assert.match(overflowMenu, /Download Markdown/);
  assert.doesNotMatch(overflowMenu, /Copy response/);
  assert.doesNotMatch(overflowMenu, /Regenerate response/);
});

test("assistant action buttons expose inline editing while keeping downloads in the menu", () => {
  assert.match(actions, /navigator\.clipboard\.writeText/);
  assert.match(actions, /<AnswerFeedbackMenu/);
  assert.match(actions, /aria-pressed=/);
  assert.match(actions, /new Blob/);
  assert.match(actions, /anchor\.download/);
  assert.match(actions, /title="Edit response"/);
  assert.match(actions, /aria-label="Edit assistant response"/);
  assert.doesNotMatch(actions, /title="Download response"/);
  assert.match(actions, /onRetry\?\.\(\)/);
  assert.match(actions, /More response actions/);
});

test("assistant actions reveal the response time when its message is hovered", () => {
  assert.match(actions, /responseStartedAt\?: string/);
  assert.match(actions, /responseDurationMs\?: number/);
  assert.match(actions, /responseCompletedAt\?: string/);
  assert.match(actions, /chatResponseCompletedAt/);
  assert.match(actions, /formatChatClockTime/);
  assert.match(actions, /<time/);
  assert.match(actions, /aria-label=\{`Response completed at \$\{responseTime\}`\}/);
  assert.match(actions, /opacity-0/);
  assert.match(actions, /group-hover\/assistant-message:opacity-100/);
  assert.match(actions, /group-focus-within\/assistant-message:opacity-100/);
  assert.match(actions, /group\/assistant-message contents/);

  assert.match(workspace, /responseStartedAt=\{msg\.createdAt\}/);
  assert.match(workspace, /responseDurationMs=\{msg\.responseDurationMs\}/);
  assert.match(workspace, /responseCompletedAt=\{msg\.responseCompletedAt\}/);
  assert.match(runtime, /message\.responseStartedAt \?\? message\.createdAt/);
  assert.match(runtime, /responseDurationMs=\{message\.responseDurationMs\}/);
  assert.match(runtime, /responseCompletedAt=\{message\.responseCompletedAt\}/);
  assert.match(gardenAssistant, /responseStartedAt=\{message\.createdAt\}/);
  assert.match(knowledgeTerminal, /responseStartedAt=\{message\.createdAt\}/);
});

test("assistant response editing is inline, durable, and visually part of the response", () => {
  assert.match(runtime, /editingAssistantMessageId === assistantMessageEditId/);
  assert.match(runtime, /aria-label="Edit assistant response"/);
  assert.match(runtime, /bg-transparent p-0 text-sm leading-7/);
  assert.match(runtime, /\[field-sizing:content\]/);
  assert.match(runtime, /event\.currentTarget\.form\?\.requestSubmit\(\)/);
  assert.match(runtime, /onEditAssistantMessage\(message, content\)/);
  assert.match(agentSession, /method: "PATCH"/);
  assert.match(agentSession, /expectedContent: message\.content/);
  assert.match(messageRoute, /origin: "manual"/);
  assert.match(messageRoute, /forceRecreate: true/);
});

test("quoted prompt fields can be copied independently without blocking text selection", () => {
  assert.match(chatMarkdown, /blockquote: CopyableBlockquote/);
  assert.match(chatMarkdown, /contentRef\.current\?\.innerText\.trim\(\)/);
  assert.match(chatMarkdown, /await writeToClipboard\(value\)/);
  assert.match(chatMarkdown, /aria-label=\{copied \? 'Text copied' : 'Copy this text'\}/);
  assert.match(chatMarkdown, /data-selection-exclude/);
  assert.match(globalStyles, /\.chat-markdown \.chat-field-copy/);
  assert.match(globalStyles, /user-select: none/);
});

test("activity and actions render with assistant messages, not above composers", () => {
  for (const transcript of [
    workspace,
    gardenAssistant,
    runtime,
    knowledgeTerminal,
  ]) {
    assert.match(transcript, /<AssistantMessageActions/);
    assert.match(transcript, /<(?:ActivityPanel|AssistantResponseMeta)/);
    assert.doesNotMatch(transcript, /<EvidencePanel/);
  }

  const workspaceInput = workspace.slice(
    workspace.indexOf("{/* Input area */}"),
  );
  const workspaceComposer = workspaceInput.slice(
    0,
    workspaceInput.indexOf("<AssistantComposer"),
  );
  assert.doesNotMatch(workspaceComposer, /<ActivityPanel/);

  const runtimeComposerArea = runtime.slice(
    runtime.indexOf('className="shrink-0 px-4 pb-3"'),
  );
  assert.doesNotMatch(
    runtimeComposerArea.slice(
      0,
      runtimeComposerArea.indexOf("<AssistantComposer"),
    ),
    /<ActivityPanel/,
  );
  assert.doesNotMatch(workspace, /bg-gray-400 ml-0\.5 animate-pulse/);
  assert.doesNotMatch(activity, /reasoningDisclosure/);
  assert.doesNotMatch(activity, /\{reasoning\}/);
  assert.doesNotMatch(activity, /View activity/);
  assert.doesNotMatch(activity, /Hide activity/);
  assert.doesNotMatch(composer, /LiveTokenUsageStatus/);
  assert.doesNotMatch(composer, /tokenUsagePending/);
  assert.match(workspace, /usage=\{msg\.usage\}/);
  assert.match(workspace, /reasoning=\{notesOnly \? undefined : msg\.thinking\}/);
  assert.match(gardenAssistant, /usage=\{message\.usage\}/);
  assert.match(gardenAssistant, /reasoning=\{notesOnly \? undefined : message\.thinking\}/);
  assert.match(runtime, /usage=\{message\.usage\}/);
  assert.match(runtime, /reasoning=\{message\.reasoning\}/);
  assert.match(knowledgeTerminal, /usage=\{message\.usage\}/);
  assert.doesNotMatch(knowledgeTerminal, /Thinking \(\{formatResponseDuration/);
  assert.ok((workspace.match(/<ActivityPanel/g)?.length ?? 0) >= 1);
  assert.ok((runtime.match(/<ActivityPanel/g)?.length ?? 0) >= 1);
  assert.ok((gardenAssistant.match(/<ActivityPanel/g)?.length ?? 0) >= 1);
  assert.equal(knowledgeTerminal.match(/<AssistantResponseMeta/g)?.length, 1);
});

test("full chat transcript uses the same wide column as its composer", () => {
  assert.match(
    runtime,
    /const chatColumnWidthClass = compact \? "max-w-3xl" : "max-w-5xl"/,
  );
  assert.match(
    runtime,
    /const transcriptColumnWidthClass = compact \? "max-w-\[50rem\]" : "max-w-\[66rem\]"/,
  );
  assert.match(
    runtime,
    /bb-chat-scroll-tail[^`]+\$\{transcriptColumnWidthClass\}[^`]+px-4 py-5/,
  );
  assert.ok(
    (runtime.match(/\$\{chatColumnWidthClass\}/g) ?? []).length >= 2,
    "pre-composer content and the composer must share one width",
  );
});

test("ordinary assistant rows omit missing provider metrics", () => {
  for (const transcript of [workspace, gardenAssistant, runtime]) {
    assert.doesNotMatch(
      transcript,
      /responseDurationMs !== undefined \|\|[\s\S]{0,160}usage[\s\S]{0,240}<ActivityPanel/,
    );
  }
  assert.doesNotMatch(
    knowledgeTerminal,
    /responseDurationMs !== undefined \? \([\s\S]{0,180}Thinking/,
  );
  const emptyUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 };
  for (const usage of [undefined, { ...emptyUsage, responseDurationMs: 1_000 }, { ...emptyUsage, scope: "session", inputTokens: 400, totalTokens: 400 }]) {
    const markup = renderMeta({ active: false, usage, responseDurationMs: 1_000 });
    assert.match(markup, /aria-label="Assistant thought"/);
    assert.doesNotMatch(markup, /usage pending|tokens|token usage/,
      "missing, duration-only and cumulative usage must not become a response token count");
  }
  const reported = renderMeta({ active: false, totalTokens: 42 });
  assert.match(reported, /42 tokens/);
  assert.match(reported, /aria-label="Assistant thought and token usage"/);
  assert.doesNotMatch(renderMeta({ active: true, showTokenUsage: false }), /usage pending|tokens|token usage/);
});

test("permission requests use a softly layered action card", () => {
  const start = activity.indexOf("Permission required");
  const block = activity.slice(Math.max(0, start - 2_000), start + 4_000);
  assert.ok(start >= 0);
  assert.match(block, /neu-surface-subtle/);
  assert.match(block, /bg-\[var\(--paper-strong\)\]/);
  assert.match(block, /Permission required/);
  assert.doesNotMatch(block, /pendingPermission\.risk/);
  assert.doesNotMatch(block, /M12 3\.75 5\.25 6\.5/);
  assert.match(block, /rounded-full bg-\[var\(--botanical\)\]/);
  assert.match(block, /Allow similar for session/);
  assert.match(block, /bg-red-500\/\[0\.07\]/);
  assert.match(block, /border border-\[var\(--line\)\]/);
});

test("Hermes tool names stay out of assistant responses", () => {
  assert.doesNotMatch(runtime, /function ToolChip/);
  assert.doesNotMatch(runtime, /message\.tools\??\.map/);
  assert.doesNotMatch(runtime, /tool\.toolName/);
  assert.match(runtime, /<ActivityPanel/);
});

test("restored Hermes usage is normalized before rendering", () => {
  assert.match(agentSession, /normalizeRestoredMessages/);
  assert.match(agentSession, /normalizeChatTokenUsage\(message\.usage\)/);
  assert.match(
    agentSession,
    /const nextMessages = normalizeRestoredMessages\(restored\.messages\);[\s\S]{0,200}setMessages\(nextMessages\)/,
  );
});

test("regeneration resubmits the preceding user turn", () => {
  assert.match(workspace, /handleRetryAssistant/);
  assert.match(
    workspace,
    /handleSubmit\([\s\S]*previousUser\.content,[\s\S]*messages\.slice\(0, userIndex\),[\s\S]*retryAttachments/,
  );
  assert.match(gardenAssistant, /retryAssistantMessage/);
  assert.match(
    gardenAssistant,
    // The PDF-aware form also carries the page the question was asked on.
    /sendMessage\([\s\S]*previousUser\.content,[\s\S]*messages\.slice\(0, userIndex\),[\s\S]*reusable(?:Chat|PdfTurn)Attachments\(previousUser\.attachments\)/,
  );
  assert.match(runtime, /onRetryMessage/);
});

test("regenerating or editing a runtime turn carries its attachments along", () => {
  // A retry that drops the image re-asks the question without the thing it was
  // about, and the model answers that nothing was attached.
  for (const surface of [terminal, gardenAgentChat]) {
    assert.match(
      surface,
      /session\.send\(\s*previousUser\.content,[\s\S]*?attachments: reusableChatAttachments\(previousUser\.attachments\)/,
    );
    assert.match(
      surface,
      // Attachments the person removed while editing stay out.
      /session\.send\(\s*text,[\s\S]*?attachments: reusableChatAttachments\(\s*session\.messages\[messageIndex\]\?\.attachments\?\.filter\(\s*\(attachment\) => !detachedAttachmentNames\.includes\(attachment\.name\),?\s*\),?\s*\)/,
    );
  }
});

test("user messages accent only the leading slash command", () => {
  assert.match(
    commandText,
    /<span className=\{COMMAND_TEXT_CLASS\}>\{split\.command\}<\/span>/,
  );
  // The rest of the message stays untinted (it only gains link rendering).
  assert.match(
    commandText,
    /<span>\s*<LinkifiedText content=\{split\.rest\}(?: mentions)? \/>\s*<\/span>/,
  );
  assert.doesNotMatch(
    commandText,
    /<p className=\{`whitespace-pre-wrap \$\{COMMAND_TEXT_CLASS\}`\}>/,
  );
});

test("stalled agent turns render a recoverable in-chat error", () => {
  assert.match(runtime, /stateLabel=\{\s*responseInterrupted\s*\?\s*"Interrupted"/);
  assert.doesNotMatch(runtime, /AssistantResponseNotice/);
  assert.match(runtime, /content=\{responseContent\}/);
  const stateRow = runtime.search(
    /stateLabel=\{\s*responseInterrupted\s*\?\s*"Interrupted"/,
  );
  const stateBlock = runtime.slice(stateRow, stateRow + 900);
  assert.doesNotMatch(stateBlock, /stateAction=/);
  assert.doesNotMatch(stateBlock, />\s*Try again\s*</);
  assert.doesNotMatch(runtime, />\s*Response interrupted\s*</);
  assert.doesNotMatch(activity, /Response stopped/);
  assert.match(agentSession, /agentStreamTimeout/);
  // A browser timeout reconnects; it never stops the server turn (an overnight
  // goal was cancelled that way after 4h 46m).
  assert.doesNotMatch(agentSession, /isAgentStreamTimeoutError\(streamError\)/);
  assert.match(agentSession, /\/abort/);
  assert.ok(
    agentSession.indexOf('name === "AbortError"') <
      agentSession.indexOf("commitResponseDuration();", agentSession.indexOf("catch (streamError)")),
    "intentional stream aborts must not overwrite completed or clarified responses",
  );
});

test("interrupted assistant turns retain their message actions and retry control", () => {
  assert.match(runtime, /<ActivityPanel/);
  assert.match(
    runtime,
    /message\.failed \? "Response failed\." : responseInterrupted \? "Response stopped\."/,
  );
  assert.match(runtime, /stateLabel=\{\s*responseInterrupted\s*\?\s*"Interrupted"/);
  assert.doesNotMatch(runtime, /canRetryResponseState/);
  assert.match(
    runtime,
    /const retryResponse = !activeRun && !conversationLocked && !disabled\s*\?\s*onRetryMessage && \(message\.interrupted \|\| message\.failed \|\| index === lastAssistantIndex\)/,
  );
  // Earlier answers regenerate in place so the messages after them stay.
  assert.match(
    runtime,
    /: onEditAssistantMessage && message\.clientMessageId\?\.trim\(\) && !message\.pending\s*\?\s*\(\) => void regenerateInPlace\(index\)/,
  );
  assert.match(runtime, /!activeRun/);
  assert.match(runtime, /\(\) => retryAssistantAsBranch\(index\)/);
  assert.match(actions, /aria-label="Regenerate response"/);
});

test("external-agent branch navigation is supplied through the shared action slot", () => {
  assert.match(actions, /export function AssistantResponseBranchNavigation/);
  assert.match(actions, /Previous response branch/);
  assert.match(actions, /Next response branch/);
  assert.match(
    runtime,
    /<MessageActionsSlot\s+(?:[\w]+=\{[^}]*\}\s+)?branch=\{[\s\S]*?branchNavigationForAssistant\(message, index\)/,
  );
  assert.doesNotMatch(runtime, /<AssistantResponseBranchNavigation/);
  assert.doesNotMatch(workspace, /<AssistantResponseBranchNavigation/);
  assert.match(actions, /const responseBranch = branch \?\? contextualBranch/);
  assert.match(
    runtime,
    /branch=\{branchNavigationForAssistant\(message, index\)\}/,
  );
});

test("every browser stream timeout reconnects instead of failing the turn", async () => {
  const w = await import("../src/app/components/hermes/agent-stream-watchdog.ts");
  for (const kind of ["connect_timeout", "first_activity_timeout", "inactivity_timeout"]) {
    assert.equal(w.isRecoverableAgentStreamDisconnect(new w.AgentStreamTimeoutError(kind)), true, kind);
  }
});
