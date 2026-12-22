import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as attachments from "../src/lib/chat-attachments.ts";
import * as selection from "../src/lib/chat-text-selection.ts";

const fileName = "side-chat-panel.tsx";
const source = readFileSync(new URL("../src/app/components/hermes/" + fileName, import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  fileName,
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
});

// Render the actual side panel, intercepting its runtime at the component boundary.
function panel(session, captureWorkspaceView = async () => null) {
  let props;
  const modules = {
    react: React, "react/jsx-runtime": jsx, "lucide-react": { X: () => null },
    "./agent-runtime-panel": { default: value => { props = value; return null; } },
    "./use-agent-session": { useAgentSession: () => ({ messages: [], ensureConversation: async () => "one", ...session }) },
    "../use-attachment-preparation": { useAttachmentPreparation: () => ({ busy: false }) },
    "../use-assistant-intelligence": { useAssistantIntelligence: () => ({}) },
    "../use-assistant-models": { useAssistantModels: () => ({}) },
    "../use-starred-messages": { useStarredMessages: () => ({ messages: [] }) },
    "../confirm-dialog": { useConfirmDialog: () => ({}) },
    "@/lib/chat-attachments": attachments,
    "@/lib/chat-text-selection": selection,
    "@/lib/workspace-view": { captureWorkspaceView },
    "@/lib/use-chat-notification-view": { useChatNotificationView: () => {} },
  };
  const exports = {};
  new Function("exports", "require", outputText)(exports, name => modules[name]);
  renderToStaticMarkup(React.createElement(exports.default, { request: { quote: "newer quote", context: "newer context" } }));
  return props;
}

const pdf = { type: "file", name: "notes.pdf" };
const view = { type: "image", name: "Workspace screenshot", context: "workspace" };
const replies = selection.appendMessageReply(
  selection.wholeMessageReply("msg_1", "First answer"),
  selection.wholeMessageReply("msg_2", "Second answer"),
);

test("side-chat PDF steer reaches the active turn before its frozen screenshot resolves", async () => {
  const held = Promise.withResolvers();
  let captures = 0, steer;
  const props = panel({ steer: (...args) => { steer = args; return Promise.resolve(true); } },
    () => { captures++; return held.promise; });
  const files = [...props.captureQueuedAttachments(), pdf];
  const pending = props.onSteer("", files, replies, "steer-1");
  assert.deepEqual(steer.slice(0, 4), ["", [pdf], replies, "steer-1"]);
  const prepared = steer[4](new AbortController().signal);
  held.resolve(view);
  assert.deepEqual(await prepared, [pdf, view]);
  assert.equal(await pending, true);
  assert.equal(captures, 1);
});

test("queued side-chat files use their own selection and leave the new draft alone", async () => {
  const sent = [];
  const props = panel({ send: async (text, options) => sent.push({ text, options }) }, async () => view);
  const marker = props.captureQueuedAttachments()[0];
  await props.onSendQueued("", [marker, pdf]);
  const { text, options } = sent[0];
  assert.equal(text, "Attached: notes.pdf");
  assert.equal(options.queued, true);
  assert.equal(options.textSelection, undefined);
  assert.equal(options.onTurnStarted, undefined);
  assert.deepEqual(options.attachments, [pdf]);
  assert.deepEqual(await options.prepareAttachments(), [pdf, view]);
  await props.onSendQueued("follow up", [marker], replies);
  assert.deepEqual(sent[1].options.textSelection, replies);
  await assert.rejects(props.onSendQueued("", [{ ...marker }]));
  assert.equal(sent.length, 2);
});

test("a side-chat dispatch failure propagates to the queue for recovery", async () => {
  const props = panel({ send: async () => { throw new Error("busy"); } });
  await assert.rejects(props.onSendQueued("", [pdf]), /busy/);
});

