// How Breadboard sounds on Telegram, and what it falls back to.
//
// Everything Breadboard sends on its own goes through one writer. These tests
// pin the two promises that matter: a message is never held up or lost because
// the model was slow or wrong, and what the model writes is checked for the
// things that made the old thread read like a notification feed.

import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  formatReminderMessage,
  formatReminderSentences,
  reminderFacts,
  runCalendarReminders,
} from "../src/lib/calendar/reminders.ts";
import { formatQuestion } from "../src/lib/review/delivery.ts";
import {
  scheduledReminderSentence,
  scheduledReminderText,
} from "../src/lib/schedules/types.ts";
import { gist, noticeNote } from "../src/lib/telegram/notices.ts";
import {
  PHONE_VOICE_LINES,
  renderPhoneTime,
  renderPhoneVoice,
  roughGap,
} from "../src/lib/telegram/voice.ts";
import { checkOwnerMessage, writeOwnerMessage } from "../src/lib/telegram/voice-writer.ts";

const source = (relativePath) =>
  fs.readFileSync(new URL(relativePath, import.meta.url), "utf8");

const EMOJI = /\p{Extended_Pictographic}/u;

function reply(content, { ok = true } = {}) {
  return async () => ({
    ok,
    json: async () => ({ choices: [{ message: { content } }] }),
  });
}

const base = {
  model: "gpt-5.6-sol",
  event: "A calendar reminder is due.",
  facts: { events: [{ title: "Dentist", moment: "starts in 20 minutes" }] },
  mustInclude: ["Dentist"],
  fallback: "Dentist starts in 20 minutes (09:00 – 09:30).",
};

test("the model's wording is used when it carries the facts", async () => {
  const result = await writeOwnerMessage({
    ...base,
    fetcher: reply("Heads up, Dentist is in 20 minutes, 9 to half past."),
  });
  assert.equal(result.written, true);
  assert.match(result.text, /Dentist/);
});

test("emoji the model chose are allowed; the owner only ruled out fixed labels", async () => {
  const result = await writeOwnerMessage({
    ...base,
    fetcher: reply("Dentist in 20 minutes 🦷 don't forget your card."),
  });
  assert.equal(result.written, true);
  assert.match(result.text, EMOJI);
  assert.equal(checkOwnerMessage("Dentist in 20 🦷", { mustInclude: ["Dentist"] }), null);
});

test("the plain fallback goes out whenever the model cannot be trusted or reached", async () => {
  const cases = [
    ["request_failed", reply("x", { ok: false })],
    ["request_failed", async () => { throw new Error("offline"); }],
    ["empty", reply("   ")],
    ["missing_fact", reply("Your appointment is in 20 minutes.")],
    ["label", reply("Reminder: Dentist in 20 minutes.")],
    ["label", reply("**Update:** Dentist in 20 minutes.")],
    ["label", reply("# Dentist\nIn 20 minutes.")],
    ["meta", reply("Here is the message: Dentist in 20 minutes.")],
    ["too_long", reply(`Dentist ${"very ".repeat(400)}soon.`)],
  ];
  for (const [reason, fetcher] of cases) {
    const result = await writeOwnerMessage({ ...base, fetcher });
    assert.equal(result.written, false, reason);
    assert.equal(result.reason, reason);
    assert.equal(result.text, base.fallback);
  }
  const noModel = await writeOwnerMessage({ ...base, model: "", fetcher: reply("Dentist soon.") });
  assert.equal(noModel.reason, "no_model");
  assert.equal(noModel.text, base.fallback);
});

test("a slow model never delays the message past its deadline", async () => {
  const started = Date.now();
  const result = await writeOwnerMessage({
    ...base,
    deadlineMs: 60,
    fetcher: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  });
  assert.equal(result.text, base.fallback);
  assert.ok(Date.now() - started < 2_000);
});

test("the writer runs on the model it is handed and asks for the message only", async () => {
  let body;
  await writeOwnerMessage({
    ...base,
    model: "cliproxy/gemini-3.1-flash-lite",
    recent: [{ role: "assistant", content: "Standup is in 20 minutes." }],
    fetcher: async (_url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ choices: [{ message: { content: "Dentist in 20." } }] }) };
    },
  });
  assert.equal(body.model, "cliproxy/gemini-3.1-flash-lite");
  assert.match(body.messages[0].content, /word for word: "Dentist"/);
  assert.match(body.messages[1].content, /Standup is in 20 minutes/);
  // The caller for every unprompted message resolves the owner's background
  // model from Settings; no model id is hardcoded on this path.
  const thread = source("../src/lib/telegram/owner-thread.ts");
  assert.match(thread, /model: selectedModelForUser\(userId\)/);
  assert.doesNotMatch(source("../src/lib/telegram/voice-writer.ts"), /gemini|gpt-|claude-/);
});

test("the voice is one text shared by turns and by unprompted messages", () => {
  const voice = renderPhoneVoice();
  for (const line of PHONE_VOICE_LINES) assert.ok(voice.includes(line));
  assert.match(voice, /never restarts/);
  assert.match(voice, /Never sound like a notification/);
  // Nothing in the voice forbids emoji.
  assert.doesNotMatch(voice, /emoji/i);
  const turns = source("../src/lib/conversations/turn-service.ts");
  assert.match(turns, /renderPhoneVoice\(phoneTimeContext\(earlierMessages, new Date\(\)\)\)/);
  assert.match(source("../src/lib/telegram/voice-writer.ts"), /\.\.\.PHONE_VOICE_LINES/);
});

test("the gap since each side last spoke is stated, since the chat never restarts", () => {
  const now = new Date(2026, 11, 4, 9, 30);
  assert.equal(roughGap(now.getTime() - 3 * 60_000, now.getTime()), "3 minutes");
  assert.equal(roughGap(now.getTime() - 5 * 3_600_000, now.getTime()), "5 hours");
  assert.equal(roughGap(now.getTime() - 3 * 86_400_000, now.getTime()), "3 days");
  const line = renderPhoneTime({
    now,
    lastOwnerMessageAt: new Date(now.getTime() - 3 * 86_400_000),
    lastOwnMessageAt: new Date(now.getTime() - 2 * 3_600_000),
    lastOwnMessageUnprompted: true,
  });
  assert.match(line, /They last wrote to you 3 days ago/);
  assert.match(line, /You last wrote to them 2 hours ago, on your own initiative/);
  assert.match(renderPhoneTime({ now }), /first thing they have written/);
});

const occurrence = (overrides = {}) => ({
  key: "event-1@2026-12-04T09:00",
  eventId: "event-1",
  title: "Dentist",
  start: "2026-12-04T09:00",
  end: "2026-12-04T09:30",
  allDay: false,
  location: "Main Street 4",
  description: "Bring the insurance card",
  ...overrides,
});

test("the reminder fallback is plain sentences with no labels or symbols", () => {
  const now = "2026-12-04T08:40";
  const lead = [{ kind: "lead", occurrence: occurrence(), dueAt: now }];
  const text = formatReminderSentences(lead, now);
  assert.equal(
    text,
    "Your dentist appointment at Main Street 4 starts in 20 minutes. Bring the insurance card.",
  );
  assert.doesNotMatch(text, EMOJI);
  assert.equal(
    formatReminderSentences([{ kind: "start", occurrence: occurrence(), dueAt: now }], "2026-12-04T09:00"),
    "Your dentist appointment starts now at Main Street 4.",
  );
  assert.equal(
    formatReminderSentences([{ kind: "start", occurrence: occurrence({ allDay: true, title: "Mum's birthday" }), dueAt: now }], now),
    "Mum's birthday is today.",
  );
  const facts = reminderFacts(lead, now);
  for (const [title, expected] of [
    ["Phone away and get into bed", "Time to put your phone away and get into bed."],
    ["Watch the saved Welch Labs video on Instagram", "Time to watch the saved Welch Labs video on Instagram."],
  ]) {
    const event = occurrence({ title, location: null });
    assert.equal(formatReminderSentences([{ kind: "start", occurrence: event, dueAt: event.start }], event.start), expected);
  }
  assert.deepEqual(facts.titles, ["Dentist"]);
  assert.equal(facts.events[0].location, "Main Street 4");
  // The legacy formatter is still available for consumers without a writer.
  assert.match(formatReminderMessage(lead, now), EMOJI);
});

test("calendar reminders distinguish an errand from an appointment and keep late reminders honest", () => {
  const describe = (title, now, location = null, kind = "start") =>
    formatReminderSentences([{kind, occurrence: occurrence({title, location, description: null}), dueAt: now}], now);
  assert.equal(describe("Call with Sam", "2026-12-04T09:00", "Zoom"), "Your call with Sam starts now on Zoom.");
  assert.equal(describe("Review session", "2026-12-04T09:00", "Room 8"), "Your review session starts now in Room 8.");
  assert.equal(describe("Book club", "2026-12-04T08:40", "Zoom", "lead"), "Your book club on Zoom starts in 20 minutes.");
  assert.equal(describe("Call Sam", "2026-12-04T08:44", null, "lead"), "In 16 minutes, call Sam.");
  assert.equal(describe("Call Sam", "2026-12-04T09:02"), "You planned to call Sam at 09:00.");
  assert.equal(describe("Physics lab", "2026-12-04T09:03", "Room 8"), "Physics lab in Room 8 was scheduled for 09:00.");
  assert.equal(describe("Bring my ID", "2026-12-04T09:00"), "Time to bring your ID.");
});

function reminderDeps(compose) {
  const sent = [];
  const marked = [];
  return {
    sent,
    marked,
    deps: {
      recipients: async () => [{ channel: "telegram", userId: 1 }],
      occurrences: () => [occurrence()],
      ledger: {
        claim: (_user, _channel, candidates) => [...candidates],
        release: () => undefined,
        markSent: (_user, _channel, reminders) => marked.push(...reminders),
        prune: () => 0,
      },
      send: async (_recipient, text) => { sent.push(text); },
      ...(compose ? { compose } : {}),
    },
  };
}

test("a calendar reminder is always delivered, in the model's words when it has them", async () => {
  const now = new Date(2026, 11, 4, 8, 40);
  const worded = reminderDeps(async () => "Dentist in 20, Main Street 4. Take the insurance card.");
  const first = await runCalendarReminders({ now, deps: worded.deps });
  assert.equal(first.delivered, 1);
  assert.deepEqual(worded.sent, ["Dentist in 20, Main Street 4. Take the insurance card."]);

  // The wording step throwing costs nothing: the plain sentence goes out and
  // the reminder is still marked delivered.
  const broken = reminderDeps(async () => { throw new Error("model down"); });
  const second = await runCalendarReminders({ now, deps: broken.deps });
  assert.equal(second.delivered, 1);
  assert.equal(second.failed, 0);
  assert.match(broken.sent[0], /^Your dentist appointment at Main Street 4 starts in 20 minutes/);
  assert.equal(broken.marked.length, 1);

  // An empty answer is not sent either.
  const empty = reminderDeps(async () => "   ");
  await runCalendarReminders({ now, deps: empty.deps });
  assert.match(empty.sent[0], /dentist appointment/);

  const reminders = source("../src/lib/calendar/reminders.ts");
  assert.match(reminders, /fallback: formatReminderSentences\(reminders, now\)/);
  assert.match(reminders, /mustInclude: facts\.events/);
});

test("phone reminders use natural phrasing and Telegram review questions use a plain opening", () => {
  assert.equal(scheduledReminderText("drink water"), "Time to drink water.");
  assert.equal(scheduledReminderSentence("drink water"), "Time to drink water.");
  assert.equal(scheduledReminderSentence("call Sam?\nabout Friday"), "Call Sam?\nabout Friday");
  assert.equal(scheduledReminderSentence("remind me to charge my laptop"), "Time to charge your laptop.");
  assert.equal(scheduledReminderSentence("Physics lecture starts at 10:00 at Room 2\nBring a calculator."),
    "Physics lecture starts at 10:00 in Room 2.\nBring a calculator.");
  assert.equal(scheduledReminderSentence("Bring “My First Atlas”"), "Time to bring “My First Atlas”.");
  const runner = source("../src/lib/schedules/runner.ts");
  assert.match(runner, /job\.delivery_channel === "telegram"/);
  assert.match(runner, /fallback: reminder,/);

  const telegram = formatQuestion({ question: "State Gauss's law.", gardenSlug: "em-1", channel: "telegram" });
  assert.ok(telegram.startsWith("State Gauss's law."));
  assert.doesNotMatch(telegram, EMOJI);
  assert.match(telegram, /send 1 to 4 to grade yourself/);
  assert.match(formatQuestion({ question: "State Gauss's law.", gardenSlug: "em-1" }), EMOJI);
});

const notice = (overrides = {}) => ({
  id: "n1",
  title: "Response ready",
  type: "success",
  response: "The build passes now. The failure came from a stale lockfile; I regenerated it and reran all 412 tests. Everything is green.",
  chatTitle: "Fix the CI build",
  target: { surface: "terminal", chatId: "conv_abc" },
  updatedAt: "2026-12-04 08:00:00",
  ...overrides,
});

test("the result comes first and Bread only offers more when it left something out", () => {
  const done = noticeNote(notice());
  assert.match(done.fallback, /^The build passes now\./);
  assert.match(done.fallback, /I left my reply in "Fix the CI build"\.$/);
  assert.doesNotMatch(done.fallback, /Response ready|Say the word|Want the rest/);
  assert.match(done.event, /Do not paste the whole answer/);
  const bot = noticeNote(notice({ chatTitle:"Sage", taskPrompt:"Does my plot need units?", response:"Yes." }));
  assert.equal(bot.facts.task, "Does my plot need units?");
  assert.match(bot.fallback, /Does my plot need units\?.*Sage.*\n\nYes\./);

  const long = noticeNote(notice({ response: `${"A sentence that goes on. ".repeat(40)}` }));
  assert.ok(long.fallback.length < 400);
  assert.match(long.fallback, /Want the rest of my answer from "Fix the CI build" here\?$/);
  assert.ok(gist("x".repeat(600)).endsWith("…"));

  const failed = noticeNote(notice({ type: "error", title: "Response failed", response: "The model returned an error." }));
  assert.equal(failed.fallback, 'I couldn\'t finish the work in "Fix the CI build". The model returned an error.');

  const question = noticeNote(notice({
    kind: "chat_question",
    title: "Answer needed",
    clarification: { sessionId: 1, requestId: "r", question: "Deploy to staging or production?", choices: ["Staging", "Production"] },
  }));
  assert.deepEqual(question.mustInclude, ["Fix the CI build", "Deploy to staging or production?"]);
  assert.match(question.fallback, /Deploy to staging or production\?$/);
  const approval = noticeNote(notice({kind: "chat_approval", approval: {description: "Publish the preview."}}));
  assert.equal(approval.fallback, 'I need your approval before I continue in "Fix the CI build".\n\nPublish the preview.\n\nOpen Breadboard on your computer to review the request.');
  const proof = noticeNote(notice({ kind: "chat_question", chatTitle: "New chat", taskPrompt: "Check the convergence proof",
    clarification: { question: "Where is the matrix R introduced?", choices: [] } }));
  assert.equal(checkOwnerMessage("Where is the matrix R introduced?", proof), "missing_fact");
  assert.match(proof.fallback, /Check the convergence proof.*Where is the matrix R introduced/);
});

test("notices are worded, sent to the owner's thread and remembered there", () => {
  const service = source("../src/lib/telegram/service.ts");
  assert.doesNotMatch(service, /🌱/u);
  assert.match(service, /note: noticeNote\(notice\)/);
  assert.match(service, /kind: "notification"/);
  assert.match(service, /noticeChatId: notice\.target\.conversationId \?\? notice\.target\.chatId/);
  // The turn that answers "send it" is told which chats it reported on.
  const turns = source("../src/lib/conversations/turn-service.ts");
  assert.match(turns, /# chats_you_told_them_about/);
  assert.match(turns, /metadata\.externalMessagingKind !== "notification"/);
});
