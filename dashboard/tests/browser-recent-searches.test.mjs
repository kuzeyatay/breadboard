import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeRecentSearches,
  recentSearchFromInput,
  searchSuggestions,
} from "../src/app/browser/browser-recent-searches.ts";

test("recents keep searches and reject visited page addresses", () => {
  assert.equal(recentSearchFromInput("best coffee nearby"), "best coffee nearby");
  assert.equal(recentSearchFromInput("https://mail.google.com/mail/u/0/"), null);
  assert.equal(recentSearchFromInput("example.com/docs"), null);
  assert.equal(
    recentSearchFromInput("https://www.google.com/search?q=white+flowers"),
    "white flowers",
  );
});

test("local path drafts stay out of predictions, suggestions and recent searches", () => {
  for (const value of [
    "C:\\Users\\Me\\Temp\\scratchpad\\brain-biology-fixed.md",
    '"D:\\My Notes\\Test Paper.pdf"',
    "C:/work in progress/",
    "file:///C:/Users/Me/notes.md",
    "\\\\server\\share\\notes.md",
  ]) {
    assert.deepEqual(searchSuggestions(value, [value], ["irrelevant"]), []);
    assert.deepEqual(searchSuggestions("", [value, "coffee"], []), [
      { value: "coffee", label: "coffee", source: "history" },
    ]);
    assert.equal(recentSearchFromInput(value), null);
    assert.equal(recentSearchFromInput("https://www.google.com/search?q=" + encodeURIComponent(value)), null);
  }
});

test("matching recents stay above a full set of Google suggestions", () => {
  const results = searchSuggestions(" fra ", ["Fragrant garden", "coffee", "France trip"], [
    "france", "frankrijk", "france football", "france national football team",
    "fragrantica", "france world cup", "france news", "france weather",
  ]);
  assert.equal(results.length, 8);
  assert.deepEqual(results.slice(0, 2), [
    { value: "Fragrant garden", label: "Fragrant garden", source: "history" },
    { value: "France trip", label: "France trip", source: "history" },
  ]);
  assert.ok(results.slice(2).every((entry) => entry.source === "google"));
  assert.equal(results[2].value, "fra");
});

test("duplicates keep the recent entry and its order regardless of casing", () => {
  const results = searchSuggestions("FRANCE", ["France football", "France", "france"], [
    "france", "france football", "France news", "france news",
  ]);
  assert.deepEqual(results, [
    { value: "France football", label: "France football", source: "history" },
    { value: "France", label: "France", source: "history" },
    { value: "France news", label: "France news", source: "google" },
  ]);
});

test("an empty query shows only recents and unmatched queries show only predictions", () => {
  assert.deepEqual(searchSuggestions(" ", ["coffee", "France"], ["unused prediction"]), [
    { value: "coffee", label: "coffee", source: "history" },
    { value: "France", label: "France", source: "history" },
  ]);
  assert.deepEqual(searchSuggestions("fra", ["coffee"], ["france"]).map((entry) => entry.value), ["fra", "france"]);
  assert.deepEqual(searchSuggestions("fra", ["coffee"], []).map((entry) => entry.value), ["fra"]);
  assert.deepEqual(searchSuggestions("example.com", ["coffee"], ["example domain"]), []);
});

test("legacy mixed history migrates to unique recent searches", () => {
  assert.deepEqual(
    normalizeRecentSearches([
      "https://contacts.google.com/widget/hovercard/",
      "white flowers",
      "https://www.google.com/search?q=garden+design",
      "white flowers",
      "https://mail.google.com/",
    ]),
    ["white flowers", "garden design"],
  );
});

test("only four unique matching previous searches appear without deleting saved history", () => {
  const history = ["Coffee 0", "coffee 0", ...Array.from({ length: 12 }, (_, i) => `coffee ${i + 1}`)];
  const original = [...history];
  const empty = searchSuggestions("", history, []);
  assert.deepEqual(empty.map(entry => entry.value), ["Coffee 0", "coffee 1", "coffee 2", "coffee 3"]);
  const typed = searchSuggestions("coffee", history, ["coffee beans", "coffee shop", "coffee near me"]);
  assert.deepEqual(typed.filter(entry => entry.source === "history"), empty);
  assert.equal(typed.length, 8);
  assert.equal(typed[4].value, "coffee");
  assert.deepEqual(history, original);
});
