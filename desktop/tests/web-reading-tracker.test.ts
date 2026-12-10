import { test } from "node:test";
import assert from "node:assert/strict";
import type { WebContents } from "electron";
import {
  readableWebUrl, WebReadingTracker, WEB_READING_FLUSH_MS, WEB_READING_MIN_REPORT_MS,
  type ProbeSection, type WebReadingTarget,
} from "../src/main/web-reading-tracker";

let nextId = 1;
function fakePage(url: string, probe: () => unknown) {
  const page = {
    id: nextId++, url, destroyed: false,
    isDestroyed: () => page.destroyed,
    getURL: () => page.url,
    executeJavaScriptInIsolatedWorld: async () => probe(),
  };
  return page;
}

const chrome = { isDestroyed: () => false } as unknown as WebContents;
const section = (heading: string, words: number, text = ""): ProbeSection => ({ heading, words, visibleFraction: 1, text });

function harness(options: { idle?: () => number } = {}) {
  let now = 1_000_000;
  let targets: WebReadingTarget[] = [];
  const sent: Array<{ method: string; body: any }> = [];
  const tracker = new WebReadingTracker({
    timer: false,
    now: () => now,
    targets: () => targets,
    idleSeconds: options.idle ?? (() => 0),
    send: async request => { sent.push({ method: request.method, body: request.body }); return 200; },
  });
  const show = (page: ReturnType<typeof fakePage>, title = "Page") => {
    targets = [{ page: page as unknown as WebContents, chrome, shellUrl: "http://127.0.0.1:3000", url: page.getURL(), title }];
  };
  return {
    tracker, sent, show,
    hide: () => { targets = []; },
    advance: async (ms: number) => { now += ms; await tracker.tick(); },
  };
}

test("time on a website goes to the sections on screen by their visible words", async () => {
  const { sent, show, advance } = harness();
  show(fakePage("https://example.com/bonds#top", () => [section("Intro", 30, "Bonds are loans."), section("Prices", 90, "Prices move.")]), "Bonds");
  for (let i = 0; i < 4; i++) await advance(5_000);
  assert.equal(sent.length, 0);
  await advance(WEB_READING_FLUSH_MS);
  assert.equal(sent.length, 1);
  const { method, body } = sent[0]!;
  assert.equal(method, "POST");
  assert.equal(body.kind, "web");
  assert.equal(body.source, "https://example.com/bonds", "the fragment is not part of the page");
  assert.equal(body.title, "Bonds");
  // 4 ticks of 5 s, then one tick capped at 10 s: 30 s in all, shared 1:3.
  assert.deepEqual(body.sections.map((s: any) => [s.key, s.heading, s.ms, s.words, s.excerpt]), [
    ["intro", "Intro", 7_500, 30, "Bonds are loans."],
    ["prices", "Prices", 22_500, 90, "Prices move."],
  ]);
});

test("glances, idle readers, local pages and pages that navigate mid-probe earn nothing", async () => {
  let idle = 0;
  const { sent, show, hide, advance } = harness({ idle: () => idle });
  show(fakePage("https://example.com/glance", () => [section("", 10)]));
  await advance(5_000);
  await advance(5_000);
  hide();
  await advance(WEB_READING_FLUSH_MS);
  assert.equal(sent.length, 0, `under ${WEB_READING_MIN_REPORT_MS} ms is a glance and is never sent`);

  idle = 61;
  show(fakePage("https://example.com/away", () => [section("", 10)]));
  for (let i = 0; i < 10; i++) await advance(5_000);
  idle = 0;
  show(fakePage("http://127.0.0.1:8081/physics/lesson", () => [section("", 10)]));
  for (let i = 0; i < 10; i++) await advance(5_000);
  const moving = fakePage("https://example.com/first", () => { moving.url = "https://example.com/second"; return [section("", 10)]; });
  show(moving);
  for (let i = 0; i < 10; i++) await advance(5_000);
  await advance(WEB_READING_FLUSH_MS);
  assert.deepEqual(sent, []);
});

test("once a page has been reported, later reading is sent even in small amounts", async () => {
  const { sent, show, advance } = harness();
  const page = fakePage("https://example.com/long-read", () => [section("Part", 50)]);
  show(page);
  for (let i = 0; i < 4; i++) await advance(5_000);
  await advance(WEB_READING_FLUSH_MS - 20_000);
  assert.equal(sent.length, 1);
  await advance(5_000);
  await advance(WEB_READING_FLUSH_MS);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.body.sections[0].ms, 15_000);
});

test("clearing history forgets pending reading and asks the dashboard to delete it", async () => {
  const { tracker, sent, show, advance } = harness();
  show(fakePage("https://example.com/private-matter", () => [section("", 40)]));
  for (let i = 0; i < 5; i++) await advance(5_000);
  await tracker.forget(chrome, "http://127.0.0.1:3000", "https://example.com/private-matter#x");
  await tracker.forget(chrome, "http://127.0.0.1:3000", null);
  assert.deepEqual(sent, [
    { method: "DELETE", body: { kind: "web", source: "https://example.com/private-matter#x" } },
    { method: "DELETE", body: { kind: "web" } },
  ]);
  await tracker.flush();
  assert.equal(sent.length, 2, "nothing about the forgotten page is sent afterwards");
});

test("only ordinary websites are readable", () => {
  assert.equal(readableWebUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1");
  for (const url of ["http://localhost:3000/", "http://127.0.0.1/x", "http://[::1]/", "file:///C:/notes.html", "chrome://settings", "about:blank", "nonsense"]) {
    assert.equal(readableWebUrl(url), null, url);
  }
});
