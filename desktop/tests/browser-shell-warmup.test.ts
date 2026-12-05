import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

test("browser shell warmup survives a disconnected response and a failed fetch", async () => {
  const electronPath = require.resolve("electron");
  const original = require(electronPath);
  const electronModule = require.cache[electronPath]!;
  const urls: string[] = [];
  const messages: string[] = [];
  const fetch = async (url: string) => {
    urls.push(url);
    if (urls.length === 2) throw new Error("dashboard offline");
    return new Response(new ReadableStream({
      cancel() { throw new Error("response disconnected"); },
    }));
  };
  try {
    electronModule.exports = { net: { fetch } };
    const { TabManager } = require("../src/main/tab-manager") as typeof import("../src/main/tab-manager");
    const tabs = Object.assign(Object.create(TabManager.prototype), {
      setNotificationOverlayUrl() {},
      log: (message: string) => messages.push(message),
    });
    const first = "http://127.0.0.1:3100/browser";
    const second = "http://127.0.0.1:3101/browser";
    tabs.setBrowserUrl(first);
    tabs.setBrowserUrl(first);
    await setImmediate();
    tabs.setBrowserUrl(second);
    await setImmediate();
    assert.deepEqual(urls, [first, second]);
    assert.deepEqual(messages, [
      "browser shell warmup failed: response disconnected",
      "browser shell warmup failed: dashboard offline",
    ]);
  } finally {
    electronModule.exports = original;
  }
});
