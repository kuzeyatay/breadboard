import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

// Each document resolves the build flag once. Start a fresh module graph so
// a previous test cannot set the policy for the next document.
for (const [mode, choice, expected] of [
  [undefined, "0", true], ["0", "1", false], ["1", "0", true],
  ["qa", "0", false], ["qa", "1", true], ["qa", null, true],
]) {
  test(`tab subscriptions in ${mode ?? "default"} build with profile choice ${choice}`, () => {
    const env = { ...process.env };
    if (mode === undefined) delete env.NEXT_PUBLIC_BREADBOARD_SHARE_TAB_EVENTS;
    else env.NEXT_PUBLIC_BREADBOARD_SHARE_TAB_EVENTS = mode;
    const script = `
      import assert from "node:assert/strict";
      import { listenToTabState } from "./src/lib/desktop-tab-events.ts";
      let reads = 0, subscriptions = 0;
      globalThis.window = { localStorage: { getItem(key) {
        assert.equal(key, "breadboard:qa-tab-events");
        reads++;
        return ${JSON.stringify(choice)};
      } } };
      const source = { onTabsState() { subscriptions++; return () => {}; } };
      const a = listenToTabState(source, () => {});
      const b = listenToTabState(source, () => {});
      assert.equal(reads, ${mode === "qa" ? 1 : 0});
      assert.equal(subscriptions, ${expected ? 1 : 2});
      assert.equal(window.__breadboardQaSharedTabEvents, ${mode === "qa" ? expected : "undefined"});
      a();
      b();
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script],
      { cwd: new URL("../", import.meta.url), env, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  });
}
