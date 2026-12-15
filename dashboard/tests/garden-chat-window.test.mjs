import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import Database from "better-sqlite3";
import { transformSync } from "esbuild";
import { createElement, useLayoutEffect, useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { windowAnchor } from "../src/lib/conversations/garden-chat-window.ts";
import { indexedAssistantVersions } from "../src/lib/conversations/garden-chat-window-store.ts";

function fixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE chat_messages (
      id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL, order_index INTEGER NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, tool_calls TEXT, created_at TEXT NOT NULL,
      runtime_status TEXT, runtime_error TEXT
    );
    CREATE INDEX idx_chat_messages_session_order ON chat_messages(session_id, order_index);
  `);
  const source = fs.readFileSync(new URL("../src/app/api/chat-sessions/route.ts", import.meta.url), "utf8");
  const lookup = source.slice(source.indexOf("function readLatestAssistantVersions("),
    source.indexOf("function reconcilePreDispatchTurns("));
  const { code } = transformSync(lookup, { loader: "ts" });
  const reader = new Function("db", "indexedAssistantVersions", "process", code + "\nreturn readLatestAssistantVersions;");
  const control = reader(db, () => assert.fail("rollback must skip the index"), { env: { BREADBOARD_GARDEN_INDEXED_REVISIONS: "0" } });
  const defaults = reader(db, indexedAssistantVersions, { env: {} });
  const indexed = reader(db, indexedAssistantVersions, { env: { BREADBOARD_GARDEN_INDEXED_REVISIONS: "1" } });
  const insert = db.prepare(`INSERT INTO chat_messages (session_id, order_index, role, content,
    tool_calls, created_at, runtime_status, runtime_error) VALUES (?,?,?,?,?,'2026-07-14 08:42:22',?,?)`);
  return { db, control, indexed, defaults, insert };
}

test("indexed Garden rail revisions match the full ranking including blank tails, status and legacy ties", t => {
  const { db, control, indexed, defaults, insert } = fixture();
  t.after(() => db.close());
  const ids = [8, 2, 15, 3, 5];
  insert.run(2, 1, "assistant", "a🌿é", null, "complete", null);
  insert.run(2, 2, "assistant", "   ", "{}", "pending", null);
  insert.run(2, 3, "user", "question", "{}", null, null);
  insert.run(3, 8, "assistant", "failure", "{}", "failed", "error");
  insert.run(3, 2, "assistant", "older", "{}", "aborted", null);
  insert.run(5, 0, "user", "no answer", null, null, null);
  insert.run(8, 1, "assistant", "text", null, null, null);
  for (const batch of [[], ids, ...ids.map(id => [id])]) {
    assert.deepEqual(indexedAssistantVersions(db, batch), control(batch));
    assert.deepEqual(indexed(batch), control(batch));
    assert.deepEqual(defaults(batch), control(batch));
  }
  assert.equal(indexed(ids).size, 3);
  assert.match(indexed(ids).get(2), /:1:3:0:complete:0$/);
  insert.run(3, 8, "assistant", "tied", "abcdef", "aborted", null);
  assert.equal(indexedAssistantVersions(db, ids), null);
  assert.deepEqual(indexed(ids), control(ids));
  assert.deepEqual(defaults(ids), control(ids));
});

test("the loading state displays bounded text inertly and marks the durable anchor", () => {
  const source = fs.readFileSync(new URL("../src/app/gardens/[clusterSlug]/workspace-client.tsx", import.meta.url), "utf8");
  const component = source.slice(source.indexOf("function GardenReadingWindow("), source.indexOf("interface ChatTranscriptProps"));
  const { code } = transformSync(component, { loader: "tsx", jsxFactory: "createElement" });
  const render = new Function("createElement", "useLayoutEffect", "useRef", "windowAnchor",
    code + "\nreturn GardenReadingWindow;")(createElement, useLayoutEffect, useRef, windowAnchor);
  const markup = renderToStaticMarkup(createElement(render, {
    record: { anchor: "110.msg_111", offset: -30 },
    value: { first: 109, rows: [
      { role: "user", id: "msg_110", content: "Visible prompt" },
      { role: "assistant", id: "msg_111", content: "Visible answer <img src='/foo'> ~~~image-results" },
    ] },
  }));
  assert.match(markup, /inert/);
  assert.match(markup, /Visible prompt.*data-reading-anchor.*Visible answer/);
  assert.doesNotMatch(markup, /<(textarea|form|input|button|img|a\b|iframe)/);
  assert.match(markup, /&lt;img/);
});

test("compare the two actual Garden rail queries with fixed transcripts", {
  skip: process.env.BREADBOARD_QA_GARDEN_WINDOW !== "1" && "explicit timing run only",
}, t => {
  const { db, control, indexed, insert } = fixture();
  t.after(() => db.close());
  const ids = Array.from({ length: 32 }, (_, i) => i + 1);
  db.transaction(() => {
    for (const id of ids) for (let i = 0; i < 256; i++) {
      insert.run(id, i, i % 2 ? "assistant" : "user", "x".repeat(i % 2 ? 2048 : 64),
        i % 2 ? "y".repeat(1024) : null, "complete", null);
    }
  })();
  function time(fn) {
    const start = performance.now();
    const result = fn(ids);
    return { result, ms: performance.now() - start };
  }
  const expected = control(ids);
  assert.deepEqual(indexed(ids), expected);
  const pairs = [];
  for (let i = 0; i < 16; i++) {
    const row = {};
    for (const fn of i % 2 ? [control, indexed] : [indexed, control]) {
      const { result, ms } = time(fn);
      assert.deepEqual(result, expected);
      row[fn === control ? "control" : "indexed"] = Number(ms.toFixed(3));
    }
    pairs.push(row);
  }
  const stats = field => {
    const values = pairs.map(pair => pair[field]).sort((a,b) => a - b);
    return { median: Number(((values[7] + values[8]) / 2).toFixed(3)), max: values.at(-1) };
  };
  t.diagnostic(JSON.stringify({ units: "ms", pairs, control: stats("control"), indexed: stats("indexed") }));
});
