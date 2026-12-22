import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { ScreenTimeTracker, screenTimeHelperPath } from "../src/main/screen-time";
import { observedScreenTime, screenTimeActivity, screenTimeExcluded, screenTimePreferences, screenTimeUrl } from "../src/main/screen-time-policy";

test("the Screen Time helper uses a physical path in source and packaged layouts", () => {
  const root = path.join(os.tmpdir(), "Breadboard test");
  for (const [bundle, physical] of [
    ["desktop", "desktop"],
    ["app.asar", "app.asar.unpacked"],
    ["app.asar.unpacked", "app.asar.unpacked"],
    ["app.asar-copy", "app.asar-copy"],
  ] as const) {
    assert.equal(
      screenTimeHelperPath(path.join(root, bundle, "dist", "main")),
      path.join(root, physical, "dist", "native", "windows-screen-time.exe"),
    );
  }
});

const preferences = { enabled: true, excluded: [] };
const sample = { pid: 42, process: "electron", title: "Breadboard", idleSeconds: 0 };
const context = { userId: "7", tab: { id: 3, title: "Signals and systems", url: "http://127.0.0.1:3000/garden/signals?token=private", browser: false, private: false } };

test("overlapping starts schedule one Screen Time poll", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "screen-time-start-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "screen-time", "7");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "settings.json"), '{"enabled":false}');
  let polls = 0;
  const tracker = new ScreenTimeTracker({
    dataRoot: root, moduleDir: root, context: () => { polls++; return context; },
  });
  tracker.start();
  tracker.start();
  await tracker.close();
  assert.equal(polls, 1);
  tracker.resumeAfterFailedQuit();
  await tracker.close();
  assert.equal(polls, 2);
});

test("Screen Time retries a transient status-file lock and removes its staging file", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "screen-time-status-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "screen-time", "7");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "settings.json"), '{"enabled":false}');
  const renamed = fs.rename.bind(fs);
  let attempts = 0;
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (++attempts < 3) throw Object.assign(new Error("reader holds file"), { code: "EBUSY" });
    await renamed(from, to);
  });
  const tracker = new ScreenTimeTracker({ dataRoot: root, moduleDir: root, context: () => context });
  await (tracker as unknown as { tick(): Promise<void> }).tick();
  await tracker.close();
  assert.equal(attempts, 3);
  assert.deepEqual((await fs.readdir(dir)).sort(), ["settings.json", "status.json"]);
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, "status.json"), "utf8")).state, "paused");
});

test("a permanent status failure preserves the previous file and tracking recovers on the next poll", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "screen-time-disk-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "screen-time", "7");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "settings.json"), '{"enabled":false}');
  await fs.writeFile(path.join(dir, "status.json"), '{"version":1,"updatedAt":1}');
  const log: string[] = [];
  const tracker = new ScreenTimeTracker({ dataRoot: root, moduleDir: root, context: () => context, log: line => log.push(line) });
  const rethrow = t.mock.method(fs, "rename", async () => {
    throw Object.assign(new Error("sensitive path"), { code: "ENOSPC" });
  });
  const tick = () => (tracker as unknown as { tick(): Promise<void> }).tick();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await tick();
    assert.equal(rethrow.mock.callCount(), 1);
    assert.deepEqual((await fs.readdir(dir)).sort(), ["settings.json", "status.json"]);
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, "status.json"), "utf8")).updatedAt, 1);
    assert.deepEqual(log, ["[screen-time] Could not save status (ENOSPC)."]);
    rethrow.mock.restore();
    await tick();
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, "status.json"), "utf8")).state, "paused");
  } finally { await tracker.close(); }
});

test("file contention while appending a Screen Time slice records the interval once", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "screen-time-slice-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "screen-time", "7");
  await fs.mkdir(dir, { recursive: true });
  const tracker = new ScreenTimeTracker({ dataRoot: root, moduleDir: root, context: () => context });
  const saved = screenTimeActivity(sample, context, preferences, 42)!;
  const slice = { ...saved, start: 10000, end: 12000 };
  Object.assign(tracker, { userId: "7", pending: slice });
  const open = fs.open.bind(fs);
  let attempts = 0;
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    if (++attempts === 1) throw Object.assign(new Error("file busy"), { code: "EPERM" });
    return open(...args);
  });
  await tracker.close();
  assert.equal(attempts, 2);
  assert.deepEqual((await fs.readFile(path.join(dir, "1970-01-01.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line)), [slice]);
});

test("a broken Screen Time sampler pipe is handled and the owned helper stops", {
  skip: process.platform !== "win32",
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "screen-time-pipe-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const stdout = new PassThrough();
  let killed = false;
  const child = Object.assign(new EventEmitter(), {
    stdout, kill() { killed = true; return true; },
  });
  t.mock.method(childProcess, "spawn", () => child);
  const tracker = new ScreenTimeTracker({ dataRoot: root, moduleDir: root, context: () => context });
  try {
    await (tracker as unknown as { tick(): Promise<void> }).tick();
    assert.doesNotThrow(() => stdout.emit("error", new Error("pipe closed")));
    await setImmediate();
    assert.equal(killed, true);
  } finally { await tracker.close(); stdout.destroy(); }
});

test("foreground Breadboard tab names are retained without credentials or query strings", () => {
  const activity = screenTimeActivity(sample, context, preferences, 42)!;
  assert.equal(activity.app, "Breadboard"); assert.equal(activity.title, "Signals and systems"); assert.equal(activity.url, "/garden/signals");
  assert.equal(activity.kind, "breadboard");
  assert.equal(screenTimeActivity({ ...sample, pid: 8, process: "Code", title: "file.ts" }, context, preferences, 42)?.kind, "app");
  assert.equal(screenTimeActivity({ ...sample, pid: 8, process: "Code", title: "file.ts" }, context, preferences, 42)?.title, "file.ts");
});

test("private, idle, locked, signed-out, paused and excluded activity is never recorded", () => {
  assert.equal(screenTimeActivity(sample, { ...context, tab: { ...context.tab, private: true } }, preferences, 42), null);
  assert.equal(screenTimeActivity({ ...sample, title: "Secret - InPrivate" }, context, preferences, 42), null);
  assert.equal(screenTimeActivity({ ...sample, idleSeconds: 300 }, context, preferences, 42), null);
  assert.equal(screenTimeActivity({ ...sample, process: "LockApp" }, context, preferences, 42), null);
  assert.equal(screenTimeActivity(sample, { userId: null }, preferences, 42), null);
  assert.equal(screenTimeActivity(sample, { userId: "7" }, preferences, 42), null);
  assert.equal(screenTimeActivity(sample, context, { ...preferences, enabled: false }, 42), null);
  assert.equal(screenTimeActivity(sample, context, { ...preferences, excluded: ["Breadboard::Signals"] }, 42), null);
  assert.equal(screenTimeActivity(sample, { ...context, userId: "../7" }, preferences, 42), null);
});

test("exclusion matching supports whole apps, scoped titles and unscoped titles", () => {
  assert.ok(screenTimeExcluded("Breadboard", "My notes", ["breadboard::"]));
  assert.ok(screenTimeExcluded("Breadboard", "My notes", ["::notes"]));
  assert.ok(screenTimeExcluded("Code", "My notes", ["notes"]));
  assert.equal(screenTimeExcluded("Code", "My notes", ["Breadboard::notes"]), false);
  assert.deepEqual(screenTimePreferences({ enabled: false, excluded: [null, "", "  My notes  "] }), { enabled: false, excluded: ["My notes"] });
});

test("sleep, stalled sampling and reversed clocks cannot become foreground time", () => {
  const activity = screenTimeActivity(sample, context, preferences, 42)!;
  const previous = { at: 10000, activity };
  assert.equal(observedScreenTime(previous, 12000)?.end, 12000);
  assert.equal(observedScreenTime(previous, 9000), null);
  assert.equal(observedScreenTime(previous, 10000), null);
  assert.equal(observedScreenTime(previous, 70000), null);
  assert.equal(observedScreenTime(null, 10000), null);
});

test("website metadata excludes unsafe schemes and URL secrets", () => {
  assert.deepEqual(screenTimeUrl("https://www.example.org/paper?secret=1#chapter", true), { url: "https://www.example.org/paper", domain: "example.org" });
  assert.deepEqual(screenTimeUrl("https://user:secret@example.org", true), {});
  assert.deepEqual(screenTimeUrl("javascript:alert(1)", true), {});
});
