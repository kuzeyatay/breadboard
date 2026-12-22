import assert from "node:assert/strict";
import test from "node:test";
import { relativeTime } from "../src/lib/profile/relative-time.ts";

test("Settings renders the same activity ages in the server and browser time zones", () => {
  const renderedAtMs = Date.parse("2026-12-21T16:34:59.999Z");
  const previous = process.env.TZ;
  try {
    for (const zone of ["Europe/Amsterdam", "UTC", "America/Los_Angeles"]) {
      process.env.TZ = zone;
      assert.equal(relativeTime("2026-12-21 16:34:00", renderedAtMs), "just now");
      assert.equal(relativeTime("2026-12-21 16:33:59.999", renderedAtMs), "1m ago");
      assert.equal(relativeTime("2026-12-21T17:33:59.999+01:00", renderedAtMs), "1m ago");
      assert.equal(relativeTime("2026-12-21T15:34:59Z", renderedAtMs), "1h ago");
      assert.equal(relativeTime("2026-12-20 16:34:59", renderedAtMs), "1d ago");
      assert.equal(relativeTime("2026-12-14 16:34:59", renderedAtMs), "Mon 14 Dec");
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("Settings recency uses the render instant at a minute boundary", () => {
  const stamp = "2026-12-21 16:00:00";
  const boundary = Date.parse("2026-12-21T16:01:00Z");
  assert.equal(relativeTime(stamp, boundary - 1), "just now");
  assert.equal(relativeTime(stamp, boundary), "1m ago");
  assert.equal(relativeTime(stamp, boundary - 61_000), "just now");
  assert.equal(relativeTime("unknown", boundary), "unknown");
});
