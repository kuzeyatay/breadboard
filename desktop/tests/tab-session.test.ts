import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readAccountTabSession, readTabSession, rebaseDashboardUrl, restoredTabUrl, saveTab, TAB_SESSION_FILE, writeTabSession } from "../src/main/tab-session";
import { isTabsCommand } from "../src/shared/ipc-contract";

test("live dashboard rebinding retains chat selection and ignores other origins", () => {
  const previous = "http://127.0.0.1:64129";
  const next = "http://127.0.0.1:59451/dashboard";
  assert.equal(rebaseDashboardUrl(previous + "/gardens/health?chat=831#message-2", previous, next),
    "http://127.0.0.1:59451/gardens/health?chat=831#message-2");
  for (const value of ["https://example.com/path", "http://127.0.0.1:9999/service", "file:///recovery.html", ""]) {
    assert.equal(rebaseDashboardUrl(value, previous, next), value);
  }
});

test("Clicky never restores automatically with Breadboard tabs", () => {
  for (const url of ["/clicky", "/clicky/", "/clicky?theme=light"]) {
    assert.equal(saveTab({ url: `http://127.0.0.1:3000${url}`, title: "Clicky", anchored: false }, "http://127.0.0.1:3000"), null);
    assert.equal(restoredTabUrl({ kind: "dashboard", url, title: "Clicky", anchored: false }, "http://127.0.0.1:4000"), null);
  }
});

test("internal paths follow the dashboard port while browser addresses retain their origin", () => {
  const tab = { url: "http://127.0.0.1:3000/garden?chat=hello#message", title: "Garden", anchored: true };
  const internal = saveTab(tab, "http://127.0.0.1:3000")!;
  assert.equal(internal.kind, "dashboard");
  assert.equal(restoredTabUrl(internal, "http://127.0.0.1:4000"), "http://127.0.0.1:4000/garden?chat=hello#message");
  const browser = saveTab({ ...tab, browser: {} }, "http://127.0.0.1:3000")!;
  assert.equal(restoredTabUrl(browser, "http://127.0.0.1:4000"), tab.url);
  assert.equal(saveTab({ ...tab, url: "file:///startup.html" }, "http://127.0.0.1:3000"), null);
  assert.equal(saveTab({ ...tab, url: "", browser: {} }, "http://127.0.0.1:3000")?.url, "");
  assert.equal(saveTab({ ...tab, keepLoaded: true }, "http://127.0.0.1:3000")?.keepLoaded, true);
  assert.equal(saveTab({ ...tab, keepLoaded: true, browser: {} }, "http://127.0.0.1:3000")?.keepLoaded, true);
  assert.equal("keepLoaded" in saveTab(tab, "http://127.0.0.1:3000")!, false);
});

test("session files retain duplicates, ordering, selected tabs and anchors, and tolerate corrupt data", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-session-store-"));
  const tab = { kind: "dashboard" as const, url: "/garden", title: "Garden", anchored: true };
  try {
    assert.deepEqual(readTabSession(dir).windows, []);
    const session = { version: 1 as const, windows: [{ tabs: [tab, tab], activeIndex: 1 }] };
    writeTabSession(dir, session);
    assert.deepEqual(readTabSession(dir), session);
    fs.writeFileSync(path.join(dir, TAB_SESSION_FILE), "{");
    assert.deepEqual(readTabSession(dir).windows, []);
    fs.writeFileSync(path.join(dir, TAB_SESSION_FILE), JSON.stringify({ version: 1, windows: [{
      tabs: [null, { ...tab, url: "//evil.example/path" }, { ...tab, url: "/\\evil.example" },
        { ...tab, kind: "browser", url: "javascript:alert(1)" }, tab], activeIndex: 4,
    }] }));
    assert.deepEqual(readTabSession(dir).windows, [{ tabs: [tab], activeIndex: 0 }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the anchor command requires a valid tab id", () => {
  assert.equal(isTabsCommand({ type: "anchor", id: 1 }), true);
  for (const id of [undefined, "1", -1, 1.5, NaN]) {
    assert.equal(isTabsCommand({ type: "anchor", id }), false);
  }
});

test("one damaged saved group leaves valid tabs and other windows restorable", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-partial-session-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tab = { kind: "dashboard", url: "/garden", title: "Garden", anchored: true };
  const group = { id: "research", name: "Research", color: "blue", collapsed: false };
  const saved = { ...group, tabs: [{ ...tab, groupId: "research" }] };
  const first = { tabs: [tab], activeIndex: 0 };
  const second = { tabs: [], activeIndex: 0 };
  fs.writeFileSync(path.join(dir, TAB_SESSION_FILE), JSON.stringify({ version: 1, windows: [
    first, { ...second, savedGroups: [null, { id: "research", name: 7 }, saved] },
  ] }));
  const restored = readTabSession(dir).windows;
  assert.equal(restored.length, 2);
  assert.deepEqual(restored[0], first);
  assert.deepEqual(restored[1]?.savedGroups?.[0]?.tabs, saved.tabs);
});

test("migration of Windows-formatted tabs keeps the signed-in owner's workspace", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-account-session-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tab = { kind: "browser", url: "https://example.test/work", title: "Work", anchored: true };
  const expected = { version: 1, windows: [{ tabs: [tab], activeIndex: 0 }] };
  fs.writeFileSync(path.join(dir, TAB_SESSION_FILE), Buffer.from("\ufeff" + JSON.stringify(expected), "utf16le"));
  assert.deepEqual(readAccountTabSession(dir, "7"), expected);
  assert.deepEqual(readAccountTabSession(dir, "8").windows, []);
  assert.deepEqual(readAccountTabSession(dir, "7"), expected);
});

test("a failed account copy restores the claimed workspace and retries the copy after repair", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-tab-claim-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tab = { kind: "browser" as const, url: "https://example.test/work", title: "Work", anchored: true };
  const expected = { version: 1 as const, windows: [{ tabs: [tab], activeIndex: 0 }] };
  writeTabSession(dir, expected);
  const unavailable = path.join(dir, "tab-sessions");
  fs.writeFileSync(unavailable, "unavailable");
  assert.deepEqual(readAccountTabSession(dir, "7"), expected);
  assert.deepEqual(readAccountTabSession(dir, "8").windows, []);
  fs.unlinkSync(unavailable);
  assert.deepEqual(readAccountTabSession(dir, "7"), expected);
  assert.deepEqual(readTabSession(path.join(unavailable, "7")), expected);
});

test("the first save after an unreadable session preserves its exact bytes for recovery", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-tab-recovery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, TAB_SESSION_FILE);
  const damaged = '{"version":1,"windows":[';
  fs.writeFileSync(file, damaged);
  const fresh = readTabSession(dir);
  writeTabSession(dir, fresh);
  writeTabSession(dir, fresh);
  const copies = fs.readdirSync(dir).filter(name => name.startsWith("tab-session.recovery-"));
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, copies[0]!), "utf8"), damaged);
  assert.deepEqual(readTabSession(dir), fresh);
});
