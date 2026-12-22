import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";
import ts from "typescript";

// Exercise the workspace's actual refresh callback, merge, derived rows and
// active-chat scan, without loading the editor or issuing any network requests.
test("unchanged Garden polls keep loaded chats, the draft and linked launches stable", async t => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const source = readFileSync(new URL("../src/app/gardens/[clusterSlug]/workspace-client.tsx", import.meta.url), "utf8");
  const tree = ts.createSourceFile("workspace.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const declarations = new Map();
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      declarations.set(node.name.text, node.parent.parent.getText(tree));
    }
    if (ts.isFunctionDeclaration(node) && node.name) declarations.set(node.name.text, node.getText(tree));
    ts.forEachChild(node, visit);
  }
  visit(tree);
  const collect = (...names) => names.map(name => {
    assert.ok(declarations.has(name), name);
    return declarations.get(name);
  }).join("\n");
  const contents = `
    import React, { useMemo, useRef, useCallback, useState, useLayoutEffect } from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { sameJsonValue } from "./src/lib/same-json-value";
    ${collect("useEvent", "NO_MESSAGES", "parseLinkedGardenChats", "mergeChatSummaries")}
    const clusterSlug = "my course", WORKSPACE_ORIGIN_LABEL = "Workspace", PENDING_CHAT_ROW_ID = "pending";
    const viewPublicChats = false, canViewPublicChats = false, temporaryChat = false, draftMessages = null;
    const chatHistoryEpoch = { current: 0 }, archivingChatIds = { current: new Set() };
    const loadedTranscriptsRef = { current: new Map([[2, "cached"], [5, "old"]]) };
    const activeChatId = -1, activeChatIdRef = { current: -1 };
    const draft = { id: -1, temporary: true, messages: [{ content: "draft" }] };
    const transcript = [{ content: "loaded" }];
    const data = {
      sessions: Array.from({length: 100}, (_, i) => ({
        id: i + 1, title: "Chat " + (i + 1), updated_at: "2026-03-01", created_at: "2026-01-01",
        active: false, pinned: false, latestAssistantVersion: null, highlight: null,
      })),
      linkedChats: [{ id: "conv_a", title: "Read", updated_at: "2026-02-01", originLabel: "PDF",
        pinned: false, active: false, highlight: null, launch: { page: 5 } }],
    };
    const readSummary = async () => structuredClone(data);
    let commits = 0, checks = 0;
    const hasRunningExternalAgent = () => { checks++; return false; };
    const poll = () => React.act(async () => { await window.current.refreshRail(); });
    let sourceDocsExpanded = false, ticks = 0;
    const setSourceClock = () => { ticks++; };
    function App() {
      const [chatSessions, setChatSessions] = useState([draft, { id: 2, messages: transcript }]);
      const [linkedChats, setLinkedChats] = useState([]);
      const [railError, setRailError] = useState(null);
      const [input, setInput] = useState("");
      const [streamingChatIds, setStreaming] = useState(new Set());
      const [unreadChats, setUnread] = useState(new Set());
      ${collect("refreshSourceClock", "refreshRail", "sidebarChats", "gardenRailChats", "pendingChatVisible", "railChats",
        "latestAssistantVersionByChat", "railActivityKey", "activeServerChatIds")}
      useLayoutEffect(() => {
        commits++;
        window.current = { refreshRail, chatSessions, linkedChats, railChats, railError, railActivityKey,
          activeServerChatIds, setInput, setStreaming, setUnread };
      });
      return null;
    }
    flushSync(() => createRoot(document.getElementById("root")).render(<App/>));
    window.exercise = async () => {
      await poll();
      const before = window.current;
      const initialCommits = commits;
      for (let i = 0; i < 10; i++) await poll();
      const pollCommits = commits - initialCommits;
      checks = 0;
      const start = performance.now();
      for (let i = 0; i < 100; i++) flushSync(() => before.setInput("x" + i));
      const inputMs = performance.now() - start;
      const scansOnInput = checks;
      const stable = before.chatSessions === window.current.chatSessions && before.railChats === window.current.railChats;
      data.sessions[0].title = "Renamed";
      data.sessions[0].latestAssistantVersion = "updated";
      data.sessions[2].pinned = true;
      data.sessions[3].active = true;
      data.sessions[4].archived = true;
      data.linkedChats[0].launch.page = 8;
      await poll();
      const changed = window.current;
      flushSync(() => {
        changed.setUnread(new Set(["1"]));
        changed.setStreaming(new Set([2]));
      });
      const now = window.current;
      const row = id => now.railChats.find(chat => chat.id === id);
      sourceDocsExpanded = true;
      data.sessions.reverse();
      data.linkedChats = [];
      await poll();
      return {
        ticks, pollCommits, inputMs, scansOnInput, stable,
        error: now.railError,
        retained: now.chatSessions[0] === draft && now.chatSessions[2].messages === transcript &&
          now.chatSessions[2] === before.chatSessions[2],
        loaded: Array.from(loadedTranscriptsRef.current.keys()),
        activity: now.railActivityKey.includes("1:0:updated"),
        pinned: now.railChats[0].id, archived: !!row("5"), active: now.activeServerChatIds,
        title: row("1").title, unread: row("1").unread, href: row("2").href,
        page: now.linkedChats[0].launch.page,
        reordered: window.current.chatSessions[1].id, linked: window.current.linkedChats.length,
      };
    };
  `;
  const bundle = await build({ stdin: { contents, resolveDir: root, loader: "tsx" }, bundle: true,
    write: false, format: "iife", platform: "browser", jsx: "automatic", logLevel: "silent" });
  const edge = "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
  const browser = await chromium.launch({ headless: true, ...(existsSync(edge) ? { executablePath: edge } : {}) });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const { inputMs, ...result } = await page.evaluate(() => window.exercise());
    t.diagnostic(JSON.stringify({ inputMs, ...result }));
    assert.deepEqual(result, {
      ticks: 1, pollCommits: 0, scansOnInput: 0, stable: true, error: null, retained: true,
      loaded: [2], activity: true, pinned: "3", archived: false, active: [2, 4], title: "Renamed",
      unread: true, href: "/gardens/my%20course?chat=2", page: 8, reordered: 100, linked: 0,
    });
  } finally {
    await browser.close();
  }
});
