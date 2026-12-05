import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { WebContents } from "electron";

test("browser dialogs settle on normal submission, tab closure and popup failures", async () => {
  const electronPath = require.resolve("electron");
  const original = require(electronPath);
  const electron = require.cache[electronPath]!;
  const popups: Dialog[] = [];
  let canCreate = true;
  class Dialog extends EventEmitter {
    static getFocusedWindow() { return null; }
    static fromWebContents() { return null; }
    webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {} });
    destroyed = false;
    constructor() {
      super();
      if (!canCreate) throw new Error("Window creation failed");
      popups.push(this);
    }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    async loadURL() {}
  }
  try {
    electron.exports = { BrowserWindow: Dialog };
    const { showHtmlDialog, handleBrowserLogin, handleBrowserPrompt } =
      require("../src/main/browser-dialogs") as typeof import("../src/main/browser-dialogs");
    const owner = Object.assign(new EventEmitter(), { isDestroyed: (): boolean => false, ipc: new EventEmitter() });
    for (const reason of ["submit", "tab-closed", "tab-renderer-gone", "dialog-renderer-gone"]) {
      const answer = showHtmlDialog(owner as unknown as WebContents, "Test", "", { width: 400, height: 150 });
      const popup = popups.at(-1)!;
      if (reason === "submit") {
        popup.webContents.emit("will-navigate", { preventDefault() {} }, "https://breadboard-dialog.invalid/ok?value=test");
      } else if (reason === "dialog-renderer-gone") {
        popup.webContents.emit("render-process-gone");
      } else {
        owner.emit(reason === "tab-closed" ? "destroyed" : "render-process-gone");
      }
      assert.equal(popup.destroyed, true, reason);
      assert.deepEqual(await answer, reason === "submit" ? { value: "test" } : null);
      assert.equal(owner.listenerCount("destroyed"), 0);
      assert.equal(owner.listenerCount("render-process-gone"), 0);
    }
    owner.isDestroyed = () => true;
    assert.equal(await showHtmlDialog(owner as unknown as WebContents, "Test", "", { width: 400, height: 150 }), null);
    assert.equal(popups.length, 4);
    owner.isDestroyed = () => false;
    canCreate = false;
    handleBrowserLogin(owner as unknown as WebContents);
    const replies: unknown[][] = [];
    owner.emit("login", { preventDefault() {} }, { url: "https://example.test/" }, { isProxy: false },
      (...values: unknown[]) => { replies.push(values); });
    await setImmediate();
    assert.deepEqual(replies, [[]]);
    owner.emit("login", { preventDefault() {} }, { url: "https://example.test/" }, { isProxy: false },
      () => { throw new Error("Challenge no longer exists"); });
    await setImmediate();
    canCreate = true;
    handleBrowserPrompt(owner as unknown as WebContents);
    let replyAttempts = 0;
    owner.ipc.emit("breadboard:web-dialog:prompt", {
      senderFrame: { url: "https://example.test/" },
      set returnValue(_value: unknown) {
        replyAttempts++;
        throw new Error("The originating frame is gone");
      },
    }, "Prompt", "");
    owner.emit("render-process-gone");
    await setImmediate();
    assert.equal(replyAttempts, 1);
  } finally {
    electron.exports = original;
  }
});
