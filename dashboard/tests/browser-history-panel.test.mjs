import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { DOMImplementation } from "@xmldom/xmldom";
import { act, createElement } from "react";
import { buildSync } from "esbuild";

// Use React's DOM renderer in memory. Only the document and desktop bridge
// are simulated. No browser, profile, network access or compiled files.
test("unopened history drawers share a warm read and retain the same list on reopen", async t => {
  const document = new DOMImplementation().createDocument("http://www.w3.org/1999/xhtml", "html", null);
  document.oninput = null;
  const window = Object.assign(new EventTarget(), { document, HTMLIFrameElement: class {} });
  const listeners = new Map();
  document.addEventListener = () => {};
  for (const method of ["createElement", "createElementNS"]) {
    const create = document[method].bind(document);
    document[method] = (...args) => Object.assign(create(...args), { style: {}, addEventListener() {} });
  }
  const root = document.createElement("div");
  root.addEventListener = (name, listener, capture) => { if (!capture) listeners.set(name, listener); };
  document.documentElement.appendChild(root);
  let reads = 0;
  window.breadboardDesktop = {
    getBrowserHistory: async () => {
      reads++;
      return { items: Array.from({ length: 205 }, (_, i) => ({
        title: "Test page " + i, url: "https://example.test/" + i, visitedAt: i + 1,
      })), error: null };
    },
    onBrowserHistoryChanged: () => () => {},
    browserHistoryCommand: async () => true,
  };
  Object.assign(globalThis, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT; });
  const require = createRequire(import.meta.url);
  const { createRoot } = require("react-dom/client");
  const source = buildSync({
    entryPoints: [fileURLToPath(new URL("../src/app/browser/browser-history-panel.tsx", import.meta.url))],
    format: "cjs", platform: "node", bundle: true, packages: "external", jsx: "automatic",
    outdir: "inline", write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  Function("module", "require", source)(mod, require);
  const { BrowserHistoryPanel } = mod.exports;
  const app = createRoot(root);
  const searches = { items: ["recent search"], error: null, ready: true };
  const navigations = [];
  const display = (index, label) => act(async () => app.render([0, 1, 2].map(key =>
    createElement(BrowserHistoryPanel, { key, active: index === key, searches, closeButton: null,
      navigate: url => navigations.push({ label, url }) }))));
  const rows = () => root.getElementsByTagName("a").length;
  await display(null);
  assert.equal(reads, 1);
  assert.equal(rows(), 300);
  const first = root.getElementsByTagName("a")[0];
  await display(0, "selected");
  assert.equal(root.getElementsByTagName("a")[0], first);
  await act(async () => listeners.get("click")({ type: "click", target: first, button: 0, preventDefault() {} }));
  assert.deepEqual(navigations, [{ label: "selected", url: "https://example.test/0" }]);
  assert.equal(reads, 1);
  assert.equal(rows(), 300);
  const list = root.getElementsByTagName("a")[0].parentNode.parentNode;
  const more = Array.from(root.getElementsByTagName("button")).find(button => button.textContent === "Show more history");
  await act(async () => listeners.get("click")({ type: "click", target: more, button: 0 }));
  assert.equal(rows(), 400);
  list.scrollTop = 320;
  await display(null);
  await display(0);
  assert.equal(root.getElementsByTagName("a")[0].parentNode.parentNode, list);
  assert.equal(list.scrollTop, 320);
  assert.equal(rows(), 400);
  const search = root.getElementsByTagName("input")[0];
  search.type = "search";
  search.value = "/204";
  await act(async () => listeners.get("input")({ type: "input", target: search }));
  assert.equal(rows(), 201);
  await display(1);
  assert.equal(rows(), 201);
  await display(0);
  assert.equal(root.getElementsByTagName("input")[0].value, "/204");
  assert.equal(root.getElementsByTagName("a")[0].getAttribute("href"), "https://example.test/204");
  assert.equal(reads, 1);
  await act(async () => app.unmount());
});
