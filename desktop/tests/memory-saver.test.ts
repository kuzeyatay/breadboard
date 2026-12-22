import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../src/shared/ipc-contract";
import { MemorySaver, registerMemorySaverHandlers } from "../src/main/memory-saver";
import { createDesktopApi } from "../src/preload/preload";

function profile(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bb-memory-saver-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert(path.basename(root).startsWith("bb-memory-saver-"));
    fs.rmSync(root, { force: true, recursive: true });
  });
  return root;
}

function launch(dir: string, args: string[] = []) {
  const switches = new MemorySaver(dir, args).launchArgs();
  const saver = new MemorySaver(dir, switches);
  assert.equal(saver.needsBootstrap(), false);
  assert.deepEqual(saver.launchArgs(), switches);
  return { saver, switches };
}

test("Memory Saver defaults on, applies only at launch and persists per profile", t => {
  const root = profile(t);
  const first = launch(root);
  assert.deepEqual(first.switches, ["--breadboard-memory-saver", "--enable-low-end-device-mode",
    "--renderer-process-limit=6", "--js-flags=--optimize-for-size --max-old-space-size=768", "--disable-rgba-4444-textures"]);
  assert.deepEqual(first.saver.read(), { enabled: true, active: true });
  assert.deepEqual(first.saver.save(false), { enabled: false, active: true });
  assert.deepEqual(first.saver.save(true), { enabled: true, active: true });
  first.saver.save(false);
  assert.deepEqual(first.saver.launchArgs(), []);
  const second = launch(root, first.saver.launchArgs());
  assert.deepEqual(second.switches, []);
  assert.deepEqual(second.saver.read(), { enabled: false, active: false });
  assert.deepEqual(launch(path.join(root, "other")).saver.read(), { enabled: true, active: true });
  assert.deepEqual(second.saver.save(true), { enabled: true, active: false });
  assert.deepEqual(second.saver.launchArgs(), first.switches);
  assert.deepEqual(launch(root).switches, first.switches);
});

test("a managed relaunch upgrades the old shared heap and color settings once", t => {
  const root = profile(t);
  const old = [".", "--breadboard-dev", "--breadboard-memory-saver", "--enable-low-end-device-mode",
    "--renderer-process-limit=6", "--js-flags=--optimize-for-size"];
  const previous = new MemorySaver(root, old);
  assert.equal(previous.needsBootstrap(), true);
  const { switches, saver } = launch(root, old);
  assert.deepEqual(switches, [...old.slice(0, -1), "--js-flags=--optimize-for-size --max-old-space-size=768", "--disable-rgba-4444-textures"]);
  const withColor = launch(root, [...old, "--disable-rgba-4444-textures"]);
  assert.deepEqual([...withColor.switches].sort(), [...switches].sort());
  const custom = [...old, "--js-flags=--max-old-space-size=1536"];
  assert.equal(new MemorySaver(root, custom).needsBootstrap(), false);
  assert.deepEqual(launch(root, custom).switches.filter(s => s.startsWith("--js-flags=")), [custom.at(-1)]);
  saver.save(false);
  assert.deepEqual(saver.launchArgs(), [".", "--breadboard-dev"]);
  assert.deepEqual(launch(root, old).switches, [".", "--breadboard-dev"]);
});

test("explicit policies remain intact and failed writes retain the saved value", t => {
  const root = profile(t);
  const explicit = ["--renderer-process-limit=12", "--enable-low-end-device-mode"];
  assert.deepEqual(launch(root, explicit).switches, explicit);
  const args = [".", "--breadboard-dev", "--enable-logging"];
  const app = launch(root, args);
  app.saver.save(false);
  assert.deepEqual(app.saver.launchArgs(), args);
  const file = path.join(root, "memory-saver.json");
  fs.writeFileSync(file, JSON.stringify({ enabled: "false" }));
  const { saver } = launch(root);
  assert.equal(saver.read().enabled, true);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => saver.save(false));
  assert.deepEqual(saver.read(), { enabled: true, active: true });
});

test("the preload exposes a boolean setting only to trusted dashboard requests", async t => {
  const { saver } = launch(profile(t));
  let trusted = false;
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  registerMemorySaverHandlers({ handle: (name, fn) => { handlers.set(name, fn); } }, saver, () => trusted);
  const api = createDesktopApi({
    on: () => {},
    invoke: async (name, ...args) => handlers.get(name)!({} as IpcMainInvokeEvent, ...args),
  });
  await assert.rejects(api.getMemorySaver(), /only available/);
  await assert.rejects(api.setMemorySaver(false), /Invalid/);
  trusted = true;
  for (const bad of [null, 0, "false", { enabled: false }]) {
    assert.throws(() => handlers.get(IPC_CHANNELS.setMemorySaver)!({} as IpcMainInvokeEvent, bad), /Invalid/);
  }
  assert.deepEqual(await api.getMemorySaver(), { enabled: true, active: true });
  assert.deepEqual(await api.setMemorySaver(false), { enabled: false, active: true });
  assert.deepEqual(await api.getMemorySaver(), saver.read());
});
