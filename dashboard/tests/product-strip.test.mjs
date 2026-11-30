// Product recommendations as one useful strip: one row per answer, a picture
// only when it is of that exact product, and no handle of a visual leaking
// into the answer text. Each case is something seen in the running app.
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(pathToFileURL(path.resolve(import.meta.dirname, "../scripts/learn-worker-import-hook.mjs")));
const lib = (file) => pathToFileURL(path.resolve(import.meta.dirname, "../src/lib", file)).href;
const { mergeProductCarousels } = await import(lib("generative-ui/product-merge.ts"));
const products = await import(lib("product-search/service.ts"));
const { isRuntimeHandleBlock } = await import(lib("chat-runtime-blocks.ts"));

const product = (id, title, extra = {}) => ({ id: `product:${id}`, title, merchant: "bol.com", url: `https://www.bol.com/p/${id}`, sourceIds: [`s-${id}`], ...extra });
const carousel = (id, items, actions = ["open-details", "find-similar", "compare", "visit"]) => ({
  schemaVersion: 1, kind: "product-search", renderer: "product-carousel", id: `product-search:${id}`, title: `Products for “${id}”`,
  createdAt: "2026-11-30T08:00:00.000Z", actions,
  data: { query: id, products: items, sources: items.map((item) => ({ id: item.sourceIds[0], title: item.title, url: item.url, site: "bol.com", accessedAt: "2026-11-30T08:00:00.000Z" })) },
});

test("an answer's product searches are shown as one row", () => {
  const view = { schemaVersion: 1, kind: "openui-answer", renderer: "openui-answer", id: "openui:gen-1", title: "x", createdAt: "2026-11-30T08:00:00.000Z", actions: [], data: { program: "root = Col([])" } };
  const keychron = product("a", "Keychron C3 Pro 8K");
  const { resources, mergedIds } = mergeProductCarousels([
    carousel("keychron", [keychron]),
    view,
    carousel("logitech", [product("b", "Logitech G413 TKL SE")], ["open-details", "visit"]),
    carousel("rk", [product("c", "Royal Kludge RK61"), keychron]),
  ]);
  assert.deepEqual(resources.map((resource) => resource.renderer), ["product-carousel", "openui-answer"]);
  const merged = resources[0];
  // In the order they were found, the same product once.
  assert.deepEqual(merged.data.products.map((item) => item.title), ["Keychron C3 Pro 8K", "Logitech G413 TKL SE", "Royal Kludge RK61"]);
  assert.equal(merged.data.sources.length, 3);
  assert.equal(merged.id, "product-search:keychron");
  // A choice made in any of the original carousels still belongs to the merged one.
  assert.deepEqual(mergedIds.get(merged.id), ["product-search:keychron", "product-search:logitech", "product-search:rk"]);
  // Only what every search offered.
  assert.deepEqual(merged.actions, ["open-details", "visit"]);
  // One carousel, or none, is left exactly as it was.
  const single = [carousel("keychron", [keychron]), view];
  assert.equal(mergeProductCarousels(single).resources, single);
});

test("a product picture is kept only when it is of that exact model", async () => {
  assert.equal(products.productImageQuery("Keychron C3 Pro 8K Mechanical Keyboard, US QWERTY, 80%, Red Switch"), "Keychron C3 Pro 8K Mechanical");
  assert.equal(products.productImageQuery("Royal Kludge RK61 (white) - red switches"), "Royal Kludge RK61");
  const title = "Logitech G413 TKL SE Mechanical Gaming Keyboard, QWERTY ISO";
  assert.equal(products.imageResultMatchesProduct(title, "Logitech G413 TKL SE mechanical keyboard review"), true);
  // The full-size G413 SE is a different keyboard.
  assert.equal(products.imageResultMatchesProduct(title, "Logitech G413 SE mechanical keyboard"), false);
  assert.equal(products.imageResultMatchesProduct(title, "Best mechanical keyboards of 2026"), false);
  const results = [
    { title: "Logitech G413 SE mechanical keyboard", image: "https://a.example/other.jpg", thumbnail: "https://tse1.mm.bing.net/th?id=other", width: 1200, height: 800 },
    { title: "Logitech G413 TKL SE mechanical icon", image: "https://b.example/icon.png", thumbnail: "https://tse1.mm.bing.net/th?id=icon", width: 96, height: 96 },
    { title: "Logitech G413 TKL SE mechanical gaming keyboard", image: "https://c.example/g413.jpg", thumbnail: "https://tse1.mm.bing.net/th?id=right", width: 1000, height: 700 },
  ];
  assert.equal(products.pickProductImage(title, results), "https://tse1.mm.bing.net/th?id=right");
  assert.equal(products.pickProductImage(title, results.slice(0, 2)), "");

  const looked = [];
  const filled = await products.withProductImages([
    product("a", "Keychron C3 Pro 8K", { imageUrl: "https://shop.example/c3.jpg" }),
    product("b", title),
    product("c", "Unknown Board X1"),
    product("d", "Broken Lookup K2"),
  ], "nl-nl", { find: async (item) => { looked.push(item.id); if (item.id === "product:d") throw new Error("search down"); return item.id === "product:b" ? "https://tse1.mm.bing.net/th?id=right" : ""; } });
  assert.deepEqual(filled.map((item) => item.imageUrl), ["https://shop.example/c3.jpg", "https://tse1.mm.bing.net/th?id=right", undefined, undefined]);
  // A product that already has its shop's picture is not looked up; a failed lookup changes nothing.
  assert.deepEqual(looked, ["product:b", "product:c", "product:d"]);
});

test("the handle of a visual is not shown as a code block in the answer", () => {
  // Seen above a working visualizer: ```breadboard-visual {"artifactId":"art_…"}
  assert.equal(isRuntimeHandleBlock("breadboard-visual", '{"artifactId":"art_c647c0bd-948e-49af-835d-dfebcce45e00"}'), true);
  assert.equal(isRuntimeHandleBlock("breadboard-visual", '{\n  "type": "plot",\n  "title": "x"\n}'), true);
  // Ordinary code, and prose about such blocks, stay visible.
  assert.equal(isRuntimeHandleBlock("json", '{"artifactId":"art_1"}'), false);
  assert.equal(isRuntimeHandleBlock(undefined, '{"artifactId":"art_1"}'), false);
  assert.equal(isRuntimeHandleBlock("breadboard-visual", "a block of this kind holds a JSON spec"), false);
  assert.equal(isRuntimeHandleBlock("breadboard-visual", "[1, 2]"), false);
});

test("a visual is shown as building only while it can still finish", async () => {
  const { stillBuilding, BUILD_WINDOW_MS } = await import(lib("hermes/artifact-building.ts"));
  const now = Date.parse("2026-11-30T11:00:00.000Z");
  const made = (minutesAgo, status) => ({ status, createdAt: new Date(now - minutesAgo * 60_000).toISOString() });
  assert.equal(stillBuilding(made(0.3, "draft"), now), true);
  assert.equal(stillBuilding(made(2, "generating"), now), true);
  assert.equal(stillBuilding(made(0.3, "ready"), now), false);
  assert.equal(stillBuilding(made(0.3, "failed"), now), false);
  // A record that stayed "draft" from a run that never finished (two of them were in a real database).
  assert.equal(stillBuilding(made(BUILD_WINDOW_MS / 60_000 + 1, "draft"), now), false);
  assert.equal(stillBuilding({ status: "draft", createdAt: "not a date" }, now), false);
});
