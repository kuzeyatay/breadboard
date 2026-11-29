import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

const source = fs.readFileSync(path.resolve(__dirname, "../../src/main/tab-manager.ts"), "utf8");

test("signing in keeps the window the person sees, not the transparent dashboard preload", () => {
  const start = source.indexOf("private async applyAuthentication");
  const body = source.slice(start, source.indexOf("if (!main) return false;", start));
  // A preload parked behind the sign-in screen can carry the session mark while
  // fully transparent. Choosing it destroyed the visible window, whose closing
  // discarded the preload too: the app kept running with no window at all.
  assert.match(body, /getOpacity\(\) > 0/);
  assert.match(body, /const main = owners\.find\(host => host\.sessionMain && seen\(host\)\)/);
  assert.ok(
    body.indexOf("seen(host)) ??\n      owners.find(host => host.sessionMain)") > 0 ||
      body.indexOf("seen(host)) ??\r\n      owners.find(host => host.sessionMain)") > 0,
    "an unseen session window is only a fallback after every visible one",
  );
});

test("a destroyed window's late load events cannot crash the app", () => {
  const start = source.indexOf("private broadcast(host: Host): void {");
  const head = source.slice(start, start + 400);
  assert.match(head, /if \(host\.window\.isDestroyed\(\)\) return;/);
});

test("an account change that resets the windows is logged", () => {
  assert.ok(source.includes("signed-in account changed ("));
});

const windows = fs.readFileSync(path.resolve(__dirname, "../../src/main/window-manager.ts"), "utf8");

test("the welcome wait timing out cannot reload a window that sign-in already filled", () => {
  const start = windows.indexOf("async showDashboard(");
  const body = windows.slice(start, windows.indexOf("private async restoreTabSession", start));
  // Signing in from the startup window put the dashboard in it; five minutes
  // later the welcome wait timed out and loaded the start page over the chat.
  assert.match(body, /const waitedForWelcome = this.startupShownAt !== null;/);
  const guard = body.indexOf("waitedForWelcome && showsDashboardPage(this.page(window).getURL(), dashboardUrl)");
  assert.ok(guard > 0, "the guard exists");
  assert.ok(guard < body.indexOf("await this.page(window).loadURL(launchUrl);"), "it runs before the start page is loaded");
  // The startup screen is a file page, so the normal first launch still loads.
  assert.match(windows, /return new URL\(pageUrl\)\.origin === new URL\(dashboardUrl\)\.origin;/);
});
