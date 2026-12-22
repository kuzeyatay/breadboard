import { test } from "node:test";
import assert from "node:assert/strict";
import { screenPassage } from "../src/lib/recall/screen-passage.ts";

test("a long accessibility line keeps the hit, even across a Unicode boundary", () => {
  const row = "📎".repeat(900) + " Café receipt found. " + "📎".repeat(260);
  for (const limit of [59,60,61,62,600,1000]) {
    const shown = screenPassage(row,["cafe","receipt"],limit);
    assert.ok(shown.length <= limit);
    assert.equal(shown.isWellFormed(),true);
    assert.match(shown,/Café receipt found/);
    assert.ok(screenPassage(row,["unknown"],limit).isWellFormed());
  }
});

test("the strongest screen span has priority over earlier hits and a trailing unrelated panel", () => {
  const unrelated = "A wildlife photograph of another species. ".repeat(5);
  const old = "Wagon load changed. ".repeat(10);
  const text = [old, unrelated, old, unrelated, "The northbound wagon capacity is 16 seats.",
    "This applies only during school hours.", unrelated, "Weekly private budget figures."].join("\n");
  const shown = screenPassage(text, ["northbound", "wagon", "capacity"], 450);
  assert.match(shown, /capacity is 16 seats/);
  assert.match(shown, /only during school hours/);
  assert.doesNotMatch(shown, /budget/);
  assert.ok(shown.length <= 450);
});

test("separate fields need a reason to be included and status changes remain with the evidence", () => {
  const source = "Tunnel project — Quote review. Pending. Button: Accept quote. Side panel: Bank balance.";
  const wanted = ["accept","quote"];
  const shown = screenPassage(source,wanted,800);
  assert.match(shown, /Quote review\. Pending\.[\s\S]*Accept quote/);
  assert.doesNotMatch(shown, /Bank balance/);
  assert.match(screenPassage("Tunnel project — Quote review. Button: Accept quote. Status: Rejected.",wanted,800), /Status: Rejected/);
  assert.match(screenPassage(source,["balance"],800),/Bank balance/);
});

test("source order, whole words, accents, numbers and a title-only fallback",()=>{
  const text = ["A CAFÉ receipt 5067 was issued.", "Keep the receipt until June.",
    "One more line of irrelevant material.", "A completely unrelated field.",
    "The rate is now 4.7 percent.", "This supersedes the earlier figure."].join("\n");
  assert.match(screenPassage(text,["cafe","5067","rate"],600),/CAFÉ receipt 5067[\s\S]*…[\s\S]*rate is now[\s\S]*supersedes/);
  assert.equal(screenPassage("short description",["title"],100),"short description");
  assert.equal(screenPassage("short description",["title"],0),"");
  assert.equal(screenPassage("x".repeat(900),["header"],100).length,100);
  const gap = "\nSome additional text here.\n".repeat(10);
  assert.doesNotMatch(screenPassage("Separate sessions for clients."+gap+"Rate is fixed for now.",["rate"],180),/Separate/);
});

test("a later correction or receipt can qualify a match even without repeating the search words",()=>{
  const lines = [
    "Lantern order — ready to send",
    "Status: Checking address",
    "The courier is responding.",
    "Updated status: Address not found",
    "Calendar: Quarterly planning",
    "Confirmation: Meeting booked",
  ];
  const excerpt = screenPassage(lines.join("\n"),["lantern","order"],600);
  assert.match(excerpt,/Checking address[\s\S]*Address not found/);
  assert.doesNotMatch(excerpt,/Meeting booked|Quarterly planning/);
  const reply=screenPassage("Delivery area is 8 km\nCheck the published boundary.\nCorrection: 6 km on Sundays.",["delivery","area"],600);
  assert.match(reply,/Correction: 6 km on Sundays/);
});
