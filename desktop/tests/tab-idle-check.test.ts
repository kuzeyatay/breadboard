import assert from "node:assert/strict";
import test from "node:test";
import { TabManager } from "../src/main/tab-manager";

function documentPage(probe: () => Promise<boolean>) {
  let destroyed = false;
  return {
    destroy() { destroyed = true; },
    isDestroyed: () => destroyed,
    isCurrentlyAudible() {
      if (destroyed) throw new Error("Object has been destroyed");
      return false;
    },
    isDevToolsOpened: () => false,
    isLoadingMainFrame: () => false,
    getURL: () => "about:blank",
    mainFrame: { executeJavaScript: probe },
  };
}

test("idle tab checks keep pages replaced or closed during the unsaved-input probe", async t => {
  for (const change of ["close", "replace", "navigate", "none"]) {
    await t.test(change, async () => {
      let finish!: (unsaved: boolean) => void;
      const shell = documentPage(() => new Promise(resolve => { finish = resolve; }));
      const site = documentPage(async () => false);
      const tab = { contents: shell, browser: { contents: site }, keepLoaded: false, generation: 1 };
      const tabs = Object.create(TabManager.prototype);
      const result = tabs.canUnloadIdleTab(tab);
      if (change === "close") site.destroy();
      if (change === "replace") tab.browser.contents = documentPage(async () => true);
      if (change === "navigate") tab.generation++;
      finish(false);
      assert.equal(await result, change === "none");
    });
  }
});
