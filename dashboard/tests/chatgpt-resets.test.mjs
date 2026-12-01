import assert from "node:assert/strict";
import test from "node:test";
import { readCodexUsageReport } from "../src/lib/chatgpt-codex-usage.ts";
import { chatgptResetsPayload, consumeChatgptReset, readChatgptResets } from "../src/lib/chatgpt-resets.ts";
import {
  notchResetAccountName,
  notchResetAccounts,
  notchResetCountCopy,
  notchResetOutcomeCopy,
  notchResetWindowsCopy,
} from "../src/lib/usage-notch.ts";

/** ChatMock's `/v1/settings/resets` answer: a serving account and a spent sibling. */
function report() {
  return {
    captured_at: "2026-11-29T10:00:00+00:00",
    accounts: [
      {
        key: "acct-spent", account: "spent@example.com", plan: "plus", serving: false, available: 2,
        credits: [
          { id: "credit-soon", title: null, expires_at: "2026-12-05T10:00:00Z" },
          { id: "credit-late", title: "One free rate limit reset", expires_at: "2026-12-20T10:00:00Z" },
        ],
        primary: { used_percent: 100, window_minutes: 300, resets_in_seconds: 12900 },
        secondary: { used_percent: 67, window_minutes: 10080, resets_at: 1796000000 },
      },
      {
        key: "acct-live", account: "live@example.com", plan: "pro", serving: true, available: 1,
        credits: [{ id: "credit-live", expires_at: "not a date" }],
        primary: { used_percent: 21, window_minutes: 10080 }, secondary: null,
      },
      { key: "acct-none", account: "none@example.com", plan: "plus", serving: false, available: 0, credits: [] },
      { account: "no key" },
    ],
  };
}

const NOW = Date.parse("2026-11-29T10:00:00Z");

async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { return await run(); } finally { globalThis.fetch = original; }
}

test("every account with a key is kept, with its credits and windows", () => {
  const payload = chatgptResetsPayload(report());
  assert.equal(payload.available, true);
  assert.deepEqual(payload.accounts.map((row) => row.key), ["acct-spent", "acct-live", "acct-none"]);
  assert.equal(payload.accounts[0].credits[0].id, "credit-soon");
  assert.equal(payload.accounts[1].credits[0].expires_at, null);
  assert.equal(payload.accounts[0].secondary.resets_at, 1796000000);
  assert.equal("secondary" in payload.accounts[1], false);
});

test("the card lists only accounts holding a reset, the serving one first", () => {
  const accounts = notchResetAccounts(chatgptResetsPayload(report()));
  assert.deepEqual(accounts.map((row) => row.key), ["acct-live", "acct-spent"]);
  assert.deepEqual(notchResetAccounts(null), []);
});

test("a row names the account, its resets, and what a reset would restore", () => {
  const [live, spent] = notchResetAccounts(chatgptResetsPayload(report()));
  assert.equal(notchResetAccountName(spent), "spent");
  assert.equal(notchResetAccountName({ account: "acct-123" }), "acct-123");
  assert.match(notchResetCountCopy(spent, NOW), /^2 resets · first expires /);
  assert.equal(notchResetCountCopy(live, NOW), "1 reset");
  assert.equal(notchResetCountCopy({ ...spent, available: 1 }, Date.parse("2026-12-05T02:00:00Z")), "1 reset · expires today");
  assert.equal(notchResetWindowsCopy(spent), "Session 0% left · Weekly 33% left");
  assert.equal(notchResetWindowsCopy(live), "Weekly 79% left");
  assert.equal(notchResetWindowsCopy({ ...live, primary: undefined, error: "sign in again" }), "sign in again");
});

test("the outcome says whether the reset was spent or kept", () => {
  assert.match(notchResetOutcomeCopy({ consumed: true, outcome: "reset" }, "spent"), /Reset used/);
  assert.match(notchResetOutcomeCopy({ consumed: false, outcome: "nothing_to_reset" }, "live"), /reset was kept/);
  assert.match(notchResetOutcomeCopy({ consumed: false, outcome: "noCredit" }, "live"), /no reset left/);
  assert.equal(notchResetOutcomeCopy({ consumed: false, outcome: "error", error: "OpenAI said no." }, "live"), "OpenAI said no.");
});

test("an unreadable reset report is unavailable, not an empty list of accounts", async () => {
  const failed = await withFetch(
    async () => new Response(JSON.stringify({ error: { message: "No ChatGPT account is signed in." } }), { status: 404 }),
    () => readChatgptResets("http://chatmock.test/v1"),
  );
  assert.deepEqual(failed, { available: false, accounts: [], error: "No ChatGPT account is signed in." });
  const offline = await withFetch(async () => { throw new Error("offline"); }, () => readChatgptResets("http://chatmock.test/v1"));
  assert.equal(offline.available, false);
});

test("using a reset posts the credit and idempotency key, then drops the cached usage report", async () => {
  const base = "http://chatmock-resets.test/v1";
  const calls = [];
  const usage = { captured_at: new Date().toISOString(), primary: { used_percent: 100, window_minutes: 10080 } };
  await withFetch(async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body });
    if (String(url).endsWith("/settings/usage")) return new Response(JSON.stringify(usage));
    return new Response(JSON.stringify({ outcome: "reset", consumed: true, account: "spent@example.com" }));
  }, async () => {
    await readCodexUsageReport(base);
    await readCodexUsageReport(base);
    assert.equal(calls.length, 1, "the usage report is cached between reads");
    const { status, result } = await consumeChatgptReset(base, "spent@example.com", { creditId: "credit-soon", requestId: "req-1" });
    assert.equal(status, 200);
    assert.deepEqual(result, { consumed: true, outcome: "reset", account: "spent@example.com" });
    assert.equal(calls[1].url, `${base}/accounts/spent%40example.com/resets/consume`);
    assert.equal(calls[1].method, "POST");
    assert.deepEqual(JSON.parse(calls[1].body), { credit_id: "credit-soon", request_id: "req-1" });
    await readCodexUsageReport(base);
    assert.equal(calls.length, 3, "the restored limits are read fresh");
  });
});

test("a refused reset reports OpenAI's reason and spends nothing", async () => {
  const { status, result } = await withFetch(
    async () => new Response(JSON.stringify({ error: { message: "OpenAI's reset service answered HTTP 403: not needed" } }), { status: 502 }),
    () => consumeChatgptReset("http://chatmock.test/v1", "acct", { requestId: "req-2" }),
  );
  assert.equal(status, 502);
  assert.equal(result.consumed, false);
  assert.match(result.error, /not needed/);
});
