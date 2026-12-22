import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { DECISIONS_MODEL } from '../src/lib/ai-models.ts';
import { normalizeUnifiedWorkflowDispatch, parseUnifiedWorkflowCommand } from '../src/lib/workflows/unified-command.ts';
import { videoCapabilityRoute } from '../src/lib/hermes/video-capability.ts';
import { markMessageSent } from '../src/lib/sent-message-entrance.ts';
import { appendMessageReply, normalizeChatTextSelectionReference, wholeMessageReply } from '../src/lib/chat-text-selection.ts';
import {
  attachmentOnlyMessageText,
  chatMessageAttachments,
  normalizeChatMessageAttachments,
  visibleChatMessageAttachments,
} from '../src/lib/chat-attachments.ts';

const source = fs.readFileSync(new URL('../src/app/gardens/[clusterSlug]/workspace-client.tsx', import.meta.url), 'utf8');
const tree = ts.createSourceFile('workspace.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const functions = new Map();
function visit(node) {
  if (ts.isFunctionDeclaration(node) && ['submitComposer', 'handleSubmit'].includes(node.name?.text)) {
    functions.set(node.name.text, node.getText(tree));
  }
  ts.forEachChild(node, visit);
}
visit(tree);
assert.equal(functions.size, 2);
const dispatchSource = ts.transpileModule([
  ...functions.values(),
  'const dispatch = handleSubmit; handleSubmit = (...args) => (globalThis.lastDispatch = dispatch(...args));',
].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const document = {
  type: 'document', name: 'results.pdf', format: 'pdf',
  blobId: `doc_${'a'.repeat(32)}`, sizeBytes: 1234, text: 'Extracted document evidence',
};
const question = 'Does this document explain the selected passage?';
const noop = () => {};
const ref = value => ({ current: value });

// Run the production submit handlers through their actual durable checkpoint.
// No model or user database is involved; storage can be paused or made to fail.
function harness({ mode = 'chat', active = false, failSave = false } = {}) {
  const context = vm.createContext({
    performance, crypto, chatMessageAttachments, attachmentOnlyMessageText, markMessageSent,
    normalizeUnifiedWorkflowDispatch, parseUnifiedWorkflowCommand, videoCapabilityRoute,
    setExternalAgentStatus: status => assert.fail(status),
    model: 'chat', DECISIONS_MODEL,
    input: question, chatAttachments: [{ ...document }],
    composerSelection: { id: 'selection:12345678', mode, sourceMessageId: 'msg_source', start: 0, end: 7, quote: 'passage' },
    canAskSelection: true, chatContentLoading: false,
    temporaryChat: false, loadedTranscriptsRef: ref(new Map([[42, 'loaded']])),
    isStreaming: active, steerableTurnActive: active, externalRunHoldsQueue: false,
    composerDraftRef: ref({ input: question, chatAttachments: [document], composerSelection: null }),
    activeChatId: 42, activeChatIdRef: ref(42), activeChat: { id: 42, conversationId: 'conversation:test', messages: [] },
    launchingExternalAgent: null, selectedDocumentSlugs: [], documents: [],
    stoppingGardenChat: false,
    retryBranchRef: ref(null), launchHopsRef: ref(0), launchRoundOriginsRef: ref(new Map()),
    awaitedLaunchesRef: ref(new Map()), steerContextsRef: ref(new Map()),
    streamingChatIdsRef: ref(new Set()), steerOnSend: true,
    queueFollowUp: (text, attachments, selection, options) => {
      context.queued = { text, attachments, selection, options };
    },
    retainFollowUp: (key, item) => { context.retained = { key, item }; },
    inFlightChatMessagesRef: ref(new Map()), chatHistoryEpoch: ref(0),
    agentLaunchQueue: { reset: noop }, agentActivity: { bindSession: noop, finish: noop, start: noop },
    isSuperAgentEnabled: () => false, isYoloModeEnabled: () => false,
    normalizeFocusedDocumentSlugs: value => value, normalizeFocusedDocumentNames: value => value,
    setPendingLaunchContinuations: noop, setSelectionMenu: noop, setOpenInlineAnswers: noop,
    setInlineSelectionRunId: noop, setChatStreaming: noop, addToast: noop,
    clusterName: 'Fixture', chatSaveFailureLabel: () => 'Save failed',
    stopActiveGardenTurn: () => { throw new Error('Ask here must not stop a running answer'); },
    sendInlineQuestion: (question, selection, attachments) => { context.inlineRequest = {question, selection, attachments}; },
    reserveGardenTurnCheckpoint: async (sessionId, clientMessageId, message) => {
      context.checkpoint = JSON.parse(JSON.stringify(message));
      if (failSave) throw new Error('Storage unavailable');
      await new Promise(() => {});
    },
  });
  for (const [setter, field] of Object.entries({
    setInput: 'input', setChatAttachments: 'chatAttachments', setComposerSelection: 'composerSelection',
  })) context[setter] = value => { context[field] = value; };
  context.updateChatMessages = (_sessionId, messages) => { context.transcript = messages; };
  vm.runInContext(dispatchSource, context);
  return context;
}

for (const mode of ['chat']) {
  test(`selected-text ${mode} sends retain the PDF after checkpoint serialization and reload`, async () => {
    const context = harness({ mode });
    vm.runInContext('submitComposer()', context);
    await Promise.resolve();
    const stored = context.checkpoint;
    assert.ok(stored, 'the selected-text composer reaches the checkpoint');
    assert.equal(stored.content, question);
    assert.equal(stored.textSelection.mode, mode);
    assert.equal(stored.selectedText, 'passage');
    const restored = normalizeChatMessageAttachments(stored.attachments);
    assert.deepEqual(restored, chatMessageAttachments([document]));
    assert.equal(visibleChatMessageAttachments(restored, stored.attachmentNames).attachments[0].blobId, document.blobId);
    assert.equal(context.input, '');
    assert.equal(context.chatAttachments.length, 0);
    assert.equal(context.transcript[0].attachments[0].blobId, document.blobId);
  });
}

test('a Garden reply stack survives both the turn checkpoint and a failed save with the PDF', async () => {
  const replies = appendMessageReply(wholeMessageReply('msg_2', 'First answer'), wholeMessageReply('msg_8', 'Second answer'));
  const context = harness({ failSave: true });
  context.composerSelection = replies;
  vm.runInContext('submitComposer()', context);
  await context.lastDispatch;
  assert.deepEqual(normalizeChatTextSelectionReference(context.checkpoint.textSelection), replies);
  assert.deepEqual(context.composerSelection, replies);
  assert.equal(context.input, question);
  assert.equal(context.chatAttachments[0].blobId, document.blobId);
});

test('a PDF-only reply to an active answer steers with both the file and quote', () => {
  const context = harness({ active: true });
  context.input = ' ';
  vm.runInContext('submitComposer()', context);
  assert.equal(context.queued.text, 'Attached: results.pdf');
  assert.equal(context.queued.options.steer, true);
  assert.equal(context.queued.selection.quote, 'passage');
  assert.equal(context.queued.attachments[0].blobId, document.blobId);
  assert.equal(context.chatAttachments.length, 0);
  assert.equal(context.checkpoint, undefined);
});

test('an inline question starts immediately with its PDF while another answer runs', () => {
  const context = harness({ mode: 'inline', active: true });
  vm.runInContext('submitComposer()', context);
  assert.equal(context.inlineRequest.question, question);
  assert.equal(context.inlineRequest.selection.mode, 'inline');
  assert.equal(context.inlineRequest.attachments[0].blobId, document.blobId);
  assert.equal(context.input, '');
  assert.equal(context.chatAttachments.length, 0);
  assert.equal(context.isStreaming, true);
});

test('a failed selected-text checkpoint restores the question and PDF', async () => {
  const context = harness({mode: 'chat', failSave: true});
  vm.runInContext('submitComposer()', context);
  await context.lastDispatch;
  assert.equal(context.input, question);
  assert.equal(context.chatAttachments[0].blobId, document.blobId);
  assert.equal(context.chatAttachments[0].text, document.text);
});

test('a failed checkpoint after switching chats keeps the PDF and quote with their source chat', async () => {
  const context = harness({ failSave: true });
  vm.runInContext('submitComposer()', context);
  context.activeChatIdRef.current = 77;
  context.input = 'New draft';
  await context.lastDispatch;
  assert.equal(context.input, 'New draft');
  assert.equal(context.chatAttachments.length, 0);
  assert.equal(context.retained.key, '42');
  assert.equal(context.retained.item.attachments[0].blobId, document.blobId);
  assert.equal(context.retained.item.textSelection.quote, 'passage');
});

test('a late failed checkpoint preserves a newer draft and its attachments in the same chat', async () => {
  const context = harness({ failSave: true });
  vm.runInContext('submitComposer()', context);
  context.input = 'New draft';
  context.chatAttachments = [{ ...document, name: 'newer.pdf' }];
  context.composerDraftRef.current = { input: context.input, chatAttachments: context.chatAttachments, composerSelection: null };
  await context.lastDispatch;
  assert.equal(context.input, 'New draft');
  assert.equal(context.chatAttachments[0].name, 'newer.pdf');
  assert.equal(context.retained.key, '42');
  assert.equal(context.retained.item.sendFailed, true);
  assert.equal(context.retained.item.attachments[0].name, 'results.pdf');
  assert.equal(context.retained.item.textSelection.quote, 'passage');
});

test('a queued upload that fails to save rejects without replacing a newer draft', async () => {
  const context = harness({ failSave: true });
  context.input = 'New draft';
  context.queuedFiles = [document];
  context.chatAttachments = [{ ...document, name: 'newer.pdf' }];
  const dispatch = vm.runInContext(
    "handleSubmit('older', undefined, queuedFiles, false, undefined, { textSelection: composerSelection, queued: true })",
    context,
  );
  await assert.rejects(dispatch, /could not be saved/i);
  assert.equal(context.checkpoint.content, 'older');
  assert.equal(context.checkpoint.attachments[0].name, 'results.pdf');
  assert.equal(context.input, 'New draft');
  assert.equal(context.chatAttachments[0].name, 'newer.pdf');
});
