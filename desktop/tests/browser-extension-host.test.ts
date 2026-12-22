import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ContextMenuParams, Extension } from "electron";
import { ExtensionMenus } from "../src/main/extension-menus";
import { ExtensionContent } from "../src/main/extension-content";
import { ExtensionSyncStorage } from "../src/main/extension-storage";
import { ExtensionTabs, type ExtensionTab } from "../src/main/extension-tabs";
import { extensionInstallPrompt, extensionOriginId, extensionPageUrl, hasPageAccess, hasPermission, matchesPage } from "../src/main/extension-policy";
import { additionalPermissions, coversOrigin, ExtensionPermissions } from "../src/main/extension-permissions";
import { allowPageCommand } from "../src/main/extension-debugger";
import { authDestination } from "../src/main/extension-identity";
import { relativeDownloadName } from "../src/main/download-settings";

test("extension pages stay on the owning extension and optional permissions are not grants", () => {
  const id = "a".repeat(32);
  const base = "chrome-extension://" + id + "/";
  assert.equal(extensionPageUrl(id, "/popup.html?settings"), base + "popup.html?settings");
  assert.equal(extensionOriginId(base), id);
  for (const url of ["https://example.test", "file:///test", "javascript:void 0", "data:text/html,test",
    "chrome-extension://" + "b".repeat(32) + "/popup.html", "//other/page", "chrome-extension://user@" + id + "/"]) {
    assert.throws(() => extensionPageUrl(id, url), /own pages/);
  }
  const extension = { manifest: { permissions: ["contextMenus"], optional_permissions: ["downloads"] } } as Extension;
  assert.equal(hasPermission(extension, "downloads"), false);
  assert.equal(hasPermission(extension, "contextMenus"), true);
  const prompt = extensionInstallPrompt(id, { ...extension.manifest, name: "Example\nname",
    content_scripts: [{ matches: ["https://example.test/*"] }] });
  assert.ok(prompt.detail?.includes("example.test"));
  assert.ok(!prompt.detail?.includes("downloads"));
  assert.ok(!prompt.message.includes("\n"));
  assert.equal(matchesPage("*://*.example.test/a*b*", "https://example.test/abc#fragment"), true);
  assert.equal(matchesPage("*://*.example.test/*", "https://otherexample.test/"), false);
  assert.equal(matchesPage("<all_urls>", "file:///test"), false);
});

test("activeTab grants stay with one extension, tab and origin, and expire on cross-site commit", () => {
  const tabs = new ExtensionTabs(() => [], () => {}, () => {}, () => true);
  const page = Object.assign(new EventEmitter(), { id: 8 });
  const tab = { page, url: "https://a.test/first" } as unknown as ExtensionTab;
  const extension = { id: "a".repeat(32), manifest: { permissions: ["activeTab"] } } as Extension;
  const updated = (url: string, id = page.id, owner = extension) =>
    tabs.eventArgs(owner, "tabs.onUpdated", [id, { url }, { id, url, title: "Hidden title" }]);
  tabs.watch(tab.page, () => true);
  assert.equal(updated(tab.url), undefined);
  tabs.grant(extension, tab);
  assert.ok(updated("https://a.test/second"));
  assert.equal(updated(tab.url, 99), undefined);
  assert.equal(updated(tab.url, page.id, { ...extension, id: "b".repeat(32) }), undefined);
  assert.equal(updated("http://a.test/first"), undefined);
  page.emit("did-frame-navigate", {}, "https://b.test/", 200, "OK", true, 1, 1);
  assert.equal(updated(tab.url), undefined, "navigating back does not revive a previous grant");
});

test("optional permission requests stay within declared origins and survive only while declared", async () => {
  const manifest = { manifest_version: 3, permissions: ["storage"], optional_permissions: ["cookies", "downloads", "scripting"],
    optional_host_permissions: ["https://*.example.test/*"] };
  const extension = { id: "c".repeat(32), name: "Sample", manifest } as unknown as Extension;
  const events: string[] = [];
  const store = new ExtensionPermissions(extension, {}, name => events.push(name));
  const grant = { permissions: ["cookies"], origins: ["https://child.example.test/*"] };
  const approve = async () => true;
  assert.equal(await store.invoke("permissions.contains", grant, approve), false);
  assert.equal(await store.invoke("permissions.request", grant, async options => {
    assert.equal(options.defaultId, options.cancelId);
    assert.ok(options.detail?.includes("child.example.test"));
    return false;
  }), false);
  for (const invalid of [{ permissions: ["history"] }, { permissions: ["scripting"] }, { origins: ["https://*/*"] },
    { origins: ["https://*.test/*"] }, { origins: ["*://child.example.test/*"] }, { origins: ["file:///*"] }]) {
    await assert.rejects(store.invoke("permissions.request", invalid, approve), /unavailable/);
  }
  assert.equal(hasPermission(extension, "cookies"), false);
  assert.equal(await store.invoke("permissions.request", grant, approve), true);
  assert.equal(hasPermission(extension, "cookies"), true);
  assert.equal(hasPageAccess(extension, "https://child.example.test/path"), true);
  assert.equal(hasPageAccess(extension, "https://example.test/"), false);
  assert.deepEqual(manifest.permissions, ["storage"]);
  const saved = additionalPermissions(extension);
  const restored = { ...extension };
  new ExtensionPermissions(restored, saved, () => {});
  assert.equal(hasPermission(restored, "cookies"), true);
  const changed = { ...extension, manifest: { permissions: ["storage"] } } as Extension;
  new ExtensionPermissions(changed, saved, () => {});
  assert.equal(hasPermission(changed, "cookies"), false);
  assert.equal(hasPageAccess(changed, "https://child.example.test/"), false);
  assert.equal(await store.invoke("permissions.remove", grant, approve), true);
  assert.equal(await store.invoke("permissions.contains", grant, approve), false);
  assert.equal(await store.invoke("permissions.remove", { permissions: ["storage"] }, approve), false);
  assert.deepEqual(events, ["permissions.onAdded", "permissions.onRemoved"]);
  assert.equal(coversOrigin("https://*.example.test/*", "https://otherexample.test/*"), false);
  assert.equal(coversOrigin("*://*.example.test/*", "http://example.test/*"), true);
});

test("sign-in callbacks belong to one extension and page debugger commands stay on that page", () => {
  const id = "b".repeat(32);
  const host = id + ".chromiumapp.org";
  const classify = (url: string) => authDestination(id, url, candidate => new URL(candidate).host !== "app.test");
  assert.equal(classify("https://signin.example.test/"), "provider");
  assert.equal(classify("https://" + host + "/callback?code=example#test"), "callback");
  for (const input of ["file:///a", "https://app.test/", "http://" + host + "/", "https://other.chromiumapp.org/",
    "https://user@" + host, "https://" + host + ":444/", "javascript:void 0"]) assert.equal(classify(input), "invalid");
  assert.notEqual(classify("https://" + host + ".example.org/"), "callback");
  const url = "https://example.test/";
  assert.ok(allowPageCommand("Page.navigate", { url: url + "next" }, url));
  assert.ok(allowPageCommand("Page.getLayoutMetrics", {}, url));
  for (const method of ["Browser.close", "Target.attachToTarget", "DOM.setFileInputFiles", "IO.read", "Storage.getCookies"]) {
    assert.equal(allowPageCommand(method, {}, url), false);
  }
  assert.equal(allowPageCommand("Page.navigate", { url: "https://other.test/" }, url), false);
  assert.equal(allowPageCommand("Target.getTargetInfo", { targetId: "other" }, url), false);
});

test("suggested download names cannot change the download root or use device paths", () => {
  assert.equal(relativeDownloadName("one/two.txt"), path.join("one", "two.txt"));
  for (const name of ["..", "dir/../x", "dir\\..\\x", "/absolute.txt", "C:\\evil", "\\\\share\\x",
    "com1.txt", "dir/con", "file:stream", "dir//name", "dir./name", "dir /x", "\0", ""]) {
    assert.throws(() => relativeDownloadName(name), /Invalid download filename/);
  }
});

test("store restores reuse the prepared scripts, reloads and unpacked extensions read the source", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-script-restore-"));
  const runtime = path.join(dir, "extension-runtime");
  const managed = path.join(dir, "browser-extensions", "b".repeat(32));
  const developer = path.join(dir, "unpacked");
  const manifest = JSON.stringify({ manifest_version: 3, permissions: ["storage"], background: { service_worker: "worker.js" },
    content_scripts: [{ js: ["content.js"] }, { js: ["main.js"], world: "MAIN" }] });
  const create = (folder: string, value: string) => {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "manifest.json"), manifest);
    fs.writeFileSync(path.join(folder, "content.js"), value);
  };
  const script = (folder: string) => fs.readFileSync(path.join(folder, "content.js"), "utf8");
  try {
    create(managed, "first");
    const copy = await new ExtensionContent(runtime).prepare(managed);
    assert.notEqual(copy, managed);
    assert.equal(fs.readFileSync(path.join(managed, "manifest.json"), "utf8"), manifest);
    const prepared = JSON.parse(fs.readFileSync(path.join(copy, "manifest.json"), "utf8"));
    assert.deepEqual(prepared.content_scripts.map((entry: any) => entry.js), [["breadboard-content-storage.js", "content.js"], ["main.js"]]);
    const copied = path.join(copy, "content.js");
    fs.utimesSync(copied, 100, 100);
    const host = new ExtensionContent(runtime);
    assert.equal(await host.prepare(managed, true), copy);
    assert.equal(fs.statSync(copied).mtimeMs, 100_000, "an unchanged package was not recopied");
    assert.equal(host.sourcePath(copy), managed);
    fs.renameSync(managed, path.join(dir, "previous"));
    create(managed, "reinstall");
    assert.equal(script(await host.prepare(managed, true)), "reinstall", "even a same-version reinstall replaces old files");
    fs.writeFileSync(path.join(managed, "content.js"), "reload");
    assert.equal(script(await host.prepare(copy)), "reload");
    fs.writeFileSync(path.join(copy, "breadboard-content-storage.js"), "stale");
    await host.prepare(managed, true);
    assert.notEqual(fs.readFileSync(path.join(copy, "breadboard-content-storage.js"), "utf8"), "stale");
    create(developer, "development");
    const local = await host.prepare(developer);
    fs.writeFileSync(path.join(developer, "content.js"), "updated");
    assert.equal(script(await host.prepare(developer, true)), "updated");
    for (const folder of [local, copy, managed, developer]) host.removeCopy(folder);
    assert.equal(fs.existsSync(local) || fs.existsSync(copy), false);
    assert.equal(script(managed), "reload");
    assert.equal(script(developer), "updated");
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
});

test("sync settings are local, bounded, and atomic even with unusual keys", () => {
  const store = new ExtensionSyncStorage({});
  const changes: unknown[] = [];
  const run = (name: string, value?: unknown) => store.invoke(name, value, event => changes.push(event));
  run("set", { units: "cm", nested: { ok: true }, ["__proto__"]: 2 });
  assert.equal(changes.length, 1);
  assert.deepEqual(run("get", { units: "", other: 42 }), { units: "cm", other: 42 });
  assert.deepEqual(run("get", "__proto__"), { ["__proto__"]: 2 });
  assert.equal(run("getBytesInUse", "units"), 9);
  run("set", { nested: { ok: true } });
  assert.equal(changes.length, 1);
  assert.throws(() => run("set", { units: "inch", other: "x".repeat(8192) }), /QUOTA_BYTES_PER_ITEM/);
  assert.throws(() => run("set", Object.fromEntries(Array.from({ length: 513 }, (_, i) => [i, i]))), /MAX_ITEMS/);
  assert.deepEqual(run("get", "units"), { units: "cm" });
  run("remove", ["units", "__proto__"]);
  assert.deepEqual(store.snapshot(), { nested: { ok: true } });
  run("clear");
  assert.deepEqual(store.snapshot(), {});
});

test("menu selection, origin filters, hierarchy, checkboxes and stale ids are enforced", () => {
  const menus = new ExtensionMenus();
  const params = { pageURL: "https://example.test/page", frameURL: "", selectionText: "A & B", formControlType: "none", mediaType: "none" } as ContextMenuParams;
  menus.change("create", [{ id: "parent", title: "Tools", contexts: ["selection"] }]);
  menus.change("create", [{ id: "child", parentId: "parent", title: "Save %s", contexts: ["selection"], type: "checkbox",
    documentUrlPatterns: ["https://example.test/*"] }]);
  assert.throws(() => menus.change("update", ["parent", { parentId: "parent" }]), /parent/);
  assert.throws(() => menus.change("create", [{ id: "parent", title: "Duplicate" }]), /Duplicate/);
  const restored = new ExtensionMenus(menus.snapshot());
  const submenu = restored.template(params, () => {})[0]?.submenu;
  assert.ok(Array.isArray(submenu));
  assert.equal(submenu[0]?.label, "Save A && B");
  const click = restored.click("child", params);
  assert.equal(click.checked, true);
  assert.equal(click.wasChecked, false);
  assert.ok("selectionText" in click);
  assert.equal(click.selectionText, "A & B");
  assert.throws(() => restored.click("child", { ...params, pageURL: "https://other.test/" }));
  assert.deepEqual(restored.template({ ...params, formControlType: "input-password" }, () => {}), []);
  restored.change("create", [{ id: "new", contexts: ["selection"], title: "Later parent" }]);
  restored.change("update", ["parent", { parentId: "new" }]);
  const moved = new ExtensionMenus(restored.snapshot());
  assert.equal(moved.snapshot().length, 3);
  assert.equal(moved.click("child", params).wasChecked, true);
  moved.change("update", ["new", { enabled: false }]);
  assert.throws(() => moved.click("child", params), /Unavailable/);
  restored.change("remove", ["new"]);
  assert.deepEqual(restored.snapshot(), []);
  assert.throws(() => restored.click("child", params));
});

test("regular tabs host extension workers, menus, panels, popups and downloads across restarts", async () => {
  const desktop = path.resolve(__dirname, "../..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-extension-host-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_TEST_CONTEXT;
  try {
    for (const phase of ["install", "restore"]) {
      const result = spawnSync(require("electron") as string,
        [path.join(desktop, "tests/fixtures/browser-extension-host.cjs"), phase, dir],
        { cwd: desktop, env, encoding: "utf8", windowsHide: true, timeout: 65_000 });
      const output = phase + "\n" + result.stdout + "\n" + result.stderr;
      assert.equal(result.error, undefined, result.error?.message + "\n" + output);
      assert.equal(result.status, 0, output);
      assert.ok(result.stdout.includes("Verified " + phase + " complete"), output);
      // Chromium can call DumpWithoutCrashing and still return success.
      const reports = fs.readdirSync(path.join(dir, "dumps"), { recursive: true });
      assert.deepEqual(reports.filter(name => /\.dmp$/i.test(String(name))), [], output);
    }
  } finally {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
