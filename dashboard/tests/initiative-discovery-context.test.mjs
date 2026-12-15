import assert from "node:assert/strict";
import test from "node:test";
import {
  discoveryContext, discoveryLead, discoveryMessage, discoveryObservations,
  discoveryStillGrounded, researchDiscovery,
} from "../src/lib/initiative/discovery.ts";
import { responseTextForSpeech } from "../src/lib/speech/response-text.ts";
import { formatTelegramText } from "../src/lib/telegram/format.ts";

const now = new Date("2026-12-12T10:00:00Z");
const signals = [
  { source: "chat", title: "Museum exhibit", summary: "I need to print the display panels in A2." },
  { source: "calendar", title: "Museum exhibit", summary: "Installation is on 18 December." },
];
const context = discoveryContext("", signals);
const direction = {
  title: "Large-format printing", category: "exhibits", goal: "Have panels ready for installation",
  source_quote: signals[0].summary, supporting_quote: signals[1].summary,
  query: "library large format printing turnaround",
};
const item = discoveryLead(direction, context, "2026-12-12");
const found = {
  decision: "found", why: "Your museum exhibit goes up on 18 December and you need A2 panels.",
  claim: "The public library prints A2 in two days, so you could have them ready before installation.",
  condition: "You’ll need a library card.", unverified: "I couldn’t confirm whether they accept foam board.",
  offer: "Want me to check the panel files against their print specifications?",
  citations: [{ page: 1, passage: 1 }],
};
const url = "https://library.example/printing";
const read = async () => ({ title: "Print desk | Public library", content: "Library members can print A2 in two days with their card." });
const tools = { search: async () => [{ title: "Print desk", url }], read, ask: async () => found };

test("the planner keeps a distinct clue from a busy feed and verifies both observations on retry", () => {
  const extra = { source: "chat", title: "Print sizes", summary: "We can also use A3." };
  assert.deepEqual(discoveryObservations([...Array(50).fill(signals[0]), extra, signals[1]]), [...signals, extra]);
  assert.ok(discoveryStillGrounded(context, item));
  assert.equal(discoveryStillGrounded(discoveryContext("", signals.slice(0, 1)), item), false);
  assert.equal(discoveryStillGrounded(discoveryContext("", signals.slice(1)), item), false);
  assert.equal(discoveryLead({ ...direction, supporting_quote: "The exhibit was cancelled." }, context, "today"), null);
  assert.equal(discoveryLead({ ...direction, source_quote: "panels in A2. Museum exhibit" }, context, "today"), null);
  const single = discoveryLead({ ...direction, supporting_quote: undefined }, context, "today");
  assert.ok(discoveryStillGrounded(context, single));
  assert.equal(single.situation, single.sourceQuote);
});

test("the reviewer gets both observations and the opening makes sense before the source link, including on a phone", async () => {
  const result = await researchDiscovery(item, "", [], now, {
    ...tools, ask: async (_, data) => {
      const { observed } = JSON.parse(data);
      for (const signal of signals) assert.ok(observed.includes(signal.summary));
      return found;
    },
  });
  const message = discoveryMessage(result);
  const body = [found.why + " " + found.claim, found.condition + " " + found.unverified, found.offer].join("\n\n");
  assert.equal(message, body + "\n\n[Print desk](" + url + ")");
  const phone = formatTelegramText(message);
  assert.ok(phone.text.startsWith(body));
  assert.equal(phone.entities.find(link => link.type === "text_link")?.url, url);
  assert.equal(await responseTextForSpeech(message), body + "\n\nPrint desk");
  const legacy = discoveryMessage({ ...result, condition: undefined, unverified: undefined,
    whyItMatters: "It fits your printing schedule.", sourceTitles: undefined });
  assert.ok(legacy.startsWith(found.claim));
  assert.ok(legacy.endsWith("[library.example](" + url + ")"));
  assert.doesNotMatch(legacy, /undefined|null/);
});

test("a long or malformed source title never turns into a second link or displaces a qualification", async () => {
  const finding = await researchDiscovery(item, "", [], now, tools);
  const message = discoveryMessage({ ...finding, sourceTitles: ["[go](https://elsewhere.example)"],
    sourceUrls: [url, "https://docs.example/" + "x".repeat(4_000), "invalid"] });
  assert.ok(message.includes(found.unverified) && message.includes(url));
  assert.doesNotMatch(message, /elsewhere|docs\.example|invalid/);
  assert.equal(discoveryMessage({ ...finding, sourceUrls: ["invalid"] }), "");
});

test("the researcher spends its existing reads across domains and can promote an unread result only by opening it", async () => {
  const hits = Array.from({ length: 5 }, (_, i) => ({ title: "Library large format printing", url: "https://list.example/" + i }));
  hits.push({ title: "Print desk", url });
  const opened = [];
  let reviewCount = 0;
  const result = await researchDiscovery(item, "", [], now, {
    search: async () => hits,
    read: async href => { opened.push(href); return read(); },
    ask: async (_, data) => {
      const { pages, otherResults } = JSON.parse(data);
      if (++reviewCount === 1) {
        assert.equal(opened.length, 4);
        assert.ok(opened.includes(url));
        assert.equal(otherResults.length, 2);
        assert.equal(pages.length, 4);
        return { decision: "open", urls: [otherResults[0].url, "https://invented.example/"] };
      }
      return { ...found, citations: [{ page: 5, passage: 1 }] };
    },
  });
  assert.equal(reviewCount, 2);
  assert.equal(opened.length, 5);
  assert.ok(hits.some(hit => hit.url === opened[4]));
  assert.deepEqual(result.sourceUrls, [opened[4]]);
});

test("a blocked first group can use the second read round without another model call", async () => {
  const hits = Array.from({ length: 6 }, (_, i) => ({ title: "Library", url: "https://list.example/" + i }));
  let asks = 0, reads = 0;
  const result = await researchDiscovery(item, "", [], now, {
    search: async () => hits,
    read: async () => { if (++reads <= 4) throw Error("offline"); return read(); },
    ask: async () => { asks++; return found; },
  });
  assert.equal(asks, 1);
  assert.equal(reads, 6);
  assert.deepEqual(result.sourceUrls, [hits[4].url]);
});

test("copied personal searches, injected links and offers without a concrete step stay quiet", async () => {
  assert.equal(discoveryLead({ ...direction, query: "I need to print the display panels" }, context, "today"), null);
  const queries = [];
  const result = await researchDiscovery(item, "", [], now, { ...tools,
    search: async query => { queries.push(query); return tools.search(); },
    ask: async () => ({ decision: "search", query: direction.source_quote }),
  });
  assert.equal(result.worthTelling, false);
  assert.deepEqual(queries, [direction.query]);
  const investigate = override => researchDiscovery(item, "", [], now, { ...tools, ask: async () => ({ ...found, ...override }) });
  assert.equal(await investigate({ claim: "[read this](javascript:alert())" }), null);
  assert.equal((await investigate({ offer: "Want me to look into it?" })).worthTelling, false);
  assert.equal((await investigate({ offer: "Would you like me to assist with this?" })).worthTelling, false);
});

test("the discovery itself reads like Bread, even without the separate phone writer", async () => {
  const finding = await researchDiscovery(item, "", [], now, {
    ...tools, ask: async system => {
      assert.match(system, /You're Bread, texting them/);
      assert.match(system, /the connection they would otherwise have to guess/);
      return {...found, why:"Why this matters: You could have the A2 panels ready for the exhibit on 18 December.",
        claim:"What I found: The library can print them in two days", offer:"Next step: Want me to check the file sizes"};
    },
  });
  assert.equal(discoveryMessage(finding), [
    "You could have the A2 panels ready for the exhibit on 18 December. The library can print them in two days.",
    found.condition + " " + found.unverified, "Want me to check the file sizes?", "[Print desk](" + url + ")",
  ].join("\n\n"));
});
