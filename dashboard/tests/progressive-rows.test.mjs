import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  PROGRESSIVE_BATCH_ROWS,
  PROGRESSIVE_ESTIMATED_PITCH_PX,
  PROGRESSIVE_FIRST_ROWS,
  grownLimit,
  limitAfterResize,
  progressiveShown,
  reuseUnchangedRows,
} from "../src/app/components/hermes/progressive-rows.ts";

const sidebar = fs.readFileSync(
  new URL("../src/app/components/hermes/terminal-sidebar.tsx", import.meta.url),
  "utf8",
);

// A rail with a thousand chats used to draw all of them in every Terminal tab:
// ~15k elements and ~130k React fibers per tab, in a renderer heap that Memory
// Saver shares between several Breadboard pages. These tests hold the promise
// that replaced it: only rows near the visible part are drawn, and nothing the
// reader can see or reach changes.

test("a long Recents list starts with a bounded number of drawn rows", () => {
  assert.equal(progressiveShown(PROGRESSIVE_FIRST_ROWS, 1127, -1), PROGRESSIVE_FIRST_ROWS);
  // Short lists, like a garden's, are drawn whole.
  assert.equal(progressiveShown(PROGRESSIVE_FIRST_ROWS, 54, -1), 54);
  assert.equal(progressiveShown(PROGRESSIVE_FIRST_ROWS, 0, -1), 0);
});

test("the open chat, an open menu and a rename stay drawn wherever they sit", () => {
  assert.equal(progressiveShown(60, 1127, 700), 701);
  assert.equal(progressiveShown(60, 1127, 10), 60);
});

test("the spacer entering the draw-ahead zone draws enough rows to cover it in one step", () => {
  // A scrollbar dragged 3400px past the drawn rows covers 100 rows of 34px.
  assert.equal(grownLimit(60, 60, 1127, 3400, 34), 60 + 100 + PROGRESSIVE_BATCH_ROWS);
  // Never past the end of the list.
  assert.equal(grownLimit(60, 60, 100, 3400, 34), 100);
  // Still out of reach: nothing is added.
  assert.equal(grownLimit(60, 60, 1127, 0, 34), 60);
  assert.equal(grownLimit(60, 60, 1127, -50, 34), 60);
  // An unmeasured pitch falls back to the estimate instead of dividing by zero.
  assert.equal(grownLimit(60, 60, 1127, 34, 0), 60 + Math.ceil(34 / PROGRESSIVE_ESTIMATED_PITCH_PX) + PROGRESSIVE_BATCH_ROWS);
});

test("a chat added above the drawn rows does not push the last drawn row out", () => {
  assert.equal(limitAfterResize(60, 1127, 1128), 61);
  // Removing chats never shrinks what is drawn.
  assert.equal(limitAfterResize(60, 1127, 1100), 60);
});

test("rows that did not change keep their object, so memoized rows bail", () => {
  const a = { id: "a", title: "One", unread: false, highlight: null };
  const b = { id: "b", title: "Two", unread: false, highlight: null };
  const previous = new Map([[a.id, a], [b.id, b]]);
  const next = reuseUnchangedRows(previous, [
    { id: "a", title: "One", unread: false, highlight: null },
    { id: "b", title: "Two renamed", unread: false, highlight: null },
    { id: "c", title: "New", unread: true, highlight: null },
  ]);
  assert.equal(next[0], a);
  assert.notEqual(next[1], b);
  assert.equal(next[1].title, "Two renamed");
  assert.equal(next[2].id, "c");
  // A field that appears or disappears is a change.
  const [withField] = reuseUnchangedRows(previous, [{ ...a, pending: true }]);
  assert.notEqual(withField, a);
});

test("the rail draws Recents progressively and keeps the scrollbar honest", () => {
  assert.match(sidebar, /const chats = useStableRows\(listedChats\);/);
  assert.match(sidebar, /useProgressiveRows\(\{\s*total: recents\.length,\s*keepIndex: keepRecentIndex,/);
  assert.match(sidebar, /chat\.id === activeChatId \|\| chat\.id === menuChatId \|\| chat\.id === frozen\?\.chatId/);
  // The spacer stands in for every undrawn row, right after the list it measures.
  assert.match(sidebar, /<\/ul>\s*\{\/\*[^*]*\*\/\}\s*\{shownRecents\.length < recents\.length \? <div ref=\{recentsSpacer\} aria-hidden="true" \/> : null\}/);
  assert.match(sidebar, /ref=\{recentsScroller\}\s*className="min-h-0 flex-1 overflow-y-auto/);
  // Selection still acts on every chat, drawn or not.
  assert.match(sidebar, /setSelectedIds\(new Set\(workableRecents\.map\(\(chat\) => chat\.id\)\)\)/);
});
