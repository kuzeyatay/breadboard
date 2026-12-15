import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";
import { cacheWeight } from "../src/lib/cache-weight.ts";
import { gardenReads } from "./helpers/garden-reads.mjs";

test("the selected owner transcript overlaps the rail by default and rolls back independently of PDF", async () => {
  const source = fs.readFileSync(new URL("../src/lib/resource-experiments.ts", import.meta.url), "utf8");
  const { code } = transformSync(source, { loader:"ts", format:"cjs" });
  for (const mode of [undefined, "0", "1"]) {
    const module = { exports:{} };
    new Function("module", "process", code)(module, { env:{
      NEXT_PUBLIC_BREADBOARD_FAST_RETURN:mode, NEXT_PUBLIC_BREADBOARD_CACHE_BOUNDS:mode,
    } });
    const flags = module.exports;
    assert.equal(flags.fastReturnEnabled, mode === "1");
    assert.equal(flags.expireStale, mode !== "0");
    assert.equal(flags.cacheBoundsEnabled, mode === "1");
    const calls = [];
    const reader = gardenReads(async url => {
      calls.push(url.includes("summary=1") ? "rail" : "transcript");
      return Response.json({ sessions:[{ id:8, user_id:7, isOwn:true, updated_at:"first", messages:["ok"] }] });
    }, "8", flags.parallelChatReadEnabled);
    try {
      const rail = reader.readSummary(new URLSearchParams("summary=1"));
      await Promise.resolve();
      assert.deepEqual(calls, mode === "0" ? ["rail"] : ["rail", "transcript"]);
      await rail;
      assert.equal(await reader.loadChatTranscript(8), true);
      assert.deepEqual(calls, ["rail", "transcript"]);
      assert.deepEqual(reader.rows.current[0].messages, ["ok"]);
    } finally { reader.dispose(); }
  }
});

// Expose only entry counts in the fixture. The app exports no cache handles.
async function compareExpiry(expireStale, selectOne = false) {
  let now = 0, requests = 0, serial = 0;
  const timers = new Map();
  function advance(ms) {
    now += ms;
    for (const [id, timer] of timers) if (timer.until <= now) {
      timers.delete(id);
      timer.callback();
    }
  }
  function load(file, readCounts) {
    const source = fs.readFileSync(new URL("../src/lib/" + file, import.meta.url), "utf8");
    const { code } = transformSync(source + "\nexport const counts = () => " + readCounts, { loader:"ts", format:"cjs" });
    const module = { exports:{} };
    const globals = {
      Date:{ now:() => now },
      fetch:async () => {
        requests++;
        return Response.json({ session:{ messages:[{ text:"abc" }] }, sessions:[{ id:"a" }] });
      },
      setTimeout(callback, ms) { timers.set(++serial, { callback, until:now + ms }); return serial; },
      clearTimeout(id) { timers.delete(id); },
    };
    new Function("require", "module", "exports", ...Object.keys(globals), code)(
      name => name.endsWith("cache-weight.ts") ? { cacheWeight }
        : name.endsWith("resource-experiments.ts") ? { cacheBoundsEnabled:false, expireStale }
        : { AUTH_CHANGED_EVENT:"account" },
      module, module.exports, ...Object.values(globals)
    );
    return module.exports;
  }
  const chat = load("hermes/session-client.ts", "[summaries.size, details.size]");
  const settings = load("settings-client-cache.ts", "snapshots.size");
  const counts = () => [...chat.counts(), settings.counts()];
  const read = async () => {
    await chat.loadHermesSessionSummaries("garden_chat");
    for (let i=0;i<12;i++) await chat.prefetchHermesSessionDetail("garden_chat", String(i));
    for (const url of settings.SETTINGS_OVERVIEW_URLS) await settings.fetchCachedSettings(url);
    return requests;
  };
  const initial = await read();
  advance(4999);
  const warm = await read();
  assert.deepEqual(counts(), [1,12,4]);
  if (selectOne) await chat.loadHermesSessionDetail("garden_chat", "0", { reuseRecentPrefetch:true });
  advance(1);
  const afterChatTtl = counts();
  advance(settings.SETTINGS_CACHE_TTL_MS-5000);
  const afterSettingsTtl = counts();
  assert.equal(timers.size, 0);
  if (selectOne) {
    chat.updateCachedHermesSessionMessages("garden_chat", "0", ["renewed"]);
    assert.deepEqual(chat.cachedHermesSessionDetail("garden_chat", "0")?.messages, ["renewed"]);
  }
  const cold = await read();
  return { initial, warm, cold, afterChatTtl, afterSettingsTtl };
}

test("scheduled expiry releases only stale entries without changing fresh reads", async () => {
  const calls = { initial:17, warm:17, cold:34 };
  assert.deepEqual(await compareExpiry(false), { ...calls, afterChatTtl:[1,12,4], afterSettingsTtl:[1,12,4] });
  assert.deepEqual(await compareExpiry(true), { ...calls, afterChatTtl:[0,0,4], afterSettingsTtl:[0,0,0] });
  assert.deepEqual(await compareExpiry(true, true), { ...calls, cold:33, afterChatTtl:[0,1,4], afterSettingsTtl:[0,1,0] });
});

