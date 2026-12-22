import assert from "node:assert/strict";
import { test } from "node:test";
import type { Extension, Session, WebContents } from "electron";
import { extensionContexts, extensionDocument } from "../src/main/extension-contexts";

const session = {} as Session;
const id = "a".repeat(32);
const origin = "chrome-extension://" + id;
const extension = {
  id, url: origin + "/", manifest: { permissions: ["offscreen"], devtools_page: "devtools.html" },
} as Extension;

function page(overrides: object = {}, frame: object = {}) {
  return {
    session, isDestroyed: () => false, getType: () => "remote", getURL: () => origin + "/document.html",
    mainFrame: { isDestroyed: () => false, detached: false, origin, ...frame },
    ...overrides,
  } as unknown as WebContents;
}

test("only live frames of the calling extension in this session are listed", () => {
  const others = [
    page({ session: {} }),
    page({ isDestroyed: () => true }),
    page({ getURL: () => origin.replace(id, "b".repeat(32)) + "/other.html" }),
    page({ getURL: () => "https://example.org/" }),
    page({}, { origin: "null" }),
    page({}, { detached: true }),
    page({}, { isDestroyed: () => true }),
    page({ getURL: () => { throw new Error("Object has been destroyed"); } }),
    Object.defineProperty(page(), "mainFrame", { get() { throw new Error("Frame removed"); } }),
  ];
  for (const other of others) assert.equal(extensionDocument(other, session, id), undefined);
  const pages = [...others, page({ getType: () => "browserView" }), page()];
  const list = () => extensionContexts(extension, session, undefined, () => [], () => pages);
  const [document] = list();
  assert.ok(document?.contextId && document.documentId);
  assert.equal(document.contextType, "OFFSCREEN_DOCUMENT");
  assert.deepEqual(list(), [document]);
  pages[pages.length - 1] = page();
  assert.notEqual(list()[0]?.documentId, document.documentId);
});

test("worker-only and private queries avoid all frame and tab access", () => {
  const fail = (): never => assert.fail("This query must not enumerate any views");
  const list = (filter: object, worker?: string) =>
    extensionContexts(extension, session, worker, fail, fail, { ...filter });
  const filter = { contextTypes: ["BACKGROUND"], windowIds: [-1], incognito: false };
  assert.deepEqual(list(filter), []);
  assert.equal(list(filter, "current")[0]?.contextId, "current");
  assert.deepEqual(list({ ...filter, contextIds: ["current"] }, "restarted"), []);
  assert.deepEqual(list({ ...filter, documentIds: ["current"] }, "current"), []);
  assert.deepEqual(list({ contextTypes: [] }, "current"), []);
  assert.deepEqual(list({ incognito: true }, "current"), []);
  assert.throws(() => list({ contextTypes: "BACKGROUND" }), /Invalid/);
  assert.throws(() => list({ incognito: "false" }), /Invalid/);
});

test("document origins, URLs, IDs and view filters intersect and permissions limit offscreen discovery", () => {
  const tab = {
    contextType: "TAB", contextId: "tab", tabId: 7, frameId: 0, windowId: 5, incognito: false,
    documentOrigin: origin, documentUrl: origin + "/tab.html", documentId: "document",
  };
  const pages = [page(), page({ getURL: () => origin + "/devtools.html?foo=1" })];
  const list = (filter: Record<string, unknown> = {}, owner = extension) =>
    extensionContexts(owner, session, "worker", () => [tab], () => pages, filter);
  const all = list();
  assert.deepEqual(all.map(item => item.contextType), ["BACKGROUND", "OFFSCREEN_DOCUMENT", "DEVELOPER_TOOLS", "TAB"]);
  assert.deepEqual(list({ contextTypes: ["DEVELOPER_TOOLS"] }), [all[2]]);
  assert.deepEqual(list({ documentOrigins: [origin], documentUrls: [tab.documentUrl], documentIds: ["document"],
    contextIds: ["tab"], frameIds: [0], tabIds: [7], windowIds: [5] }), [tab]);
  assert.deepEqual(list({ documentOrigins: [origin], tabIds: [7], windowIds: [9] }), []);
  assert.deepEqual(list({}, { ...extension, manifest: { devtools_page: "/devtools.html" } }),
    [all[0], all[2], tab]);
});
