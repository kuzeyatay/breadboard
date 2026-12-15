import { expect, test } from "@playwright/test";
import * as path from "node:path";
import { DiagnosticsCollector } from "../../diagnostics";
import { createQaEnvironment, qaDashboardEnvironment } from "../../environment";
import { launchBreadboard } from "../../launch-breadboard";

test("actual Electron starts in isolated QA mode and reaches local auth", async () => {
  const run = createQaEnvironment({ preserve: "on-failure", env: qaDashboardEnvironment() });
  let failed = true;
  const diagnostics = new DiagnosticsCollector({
    outputDir: path.join(run.paths.repoRoot, ".qa-results", "runs", run.runId, "diagnostics"),
    serviceLogsDir: run.paths.serviceLogsDir,
    secretValues: Object.values(run.bootstrap.auth),
  });
  const app = await launchBreadboard({
    run,
    diagnostics,
  });
  try {
    const snapshot = await app.securitySnapshot();
    expect(snapshot.isPackaged).toBe(false);
    expect(snapshot.userData).toBe(run.paths.userDataDir);
    expect(snapshot.downloads).toBe(run.paths.downloadsDir);
    expect(snapshot.windows.length).toBeGreaterThan(0);
    for (const window of snapshot.windows) {
      expect(window.sandbox).toBe(true);
      expect(window.contextIsolation).toBe(true);
      expect(window.nodeIntegration).toBe(false);
      expect(window.webviewTag).toBe(false);
    }

    const page = await app.dismissWelcome();
    // A disposable profile starts at first-owner setup. A pre-seeded
    // profile instead shows the owner's name and password form.
    await expect(page.getByLabel("Password or PIN", { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.getByRole("button", { name: /^(Continue|Sign in)$/ })).toBeVisible();
    if (await page.getByRole("button", { name: "Continue", exact: true }).isVisible()) {
      await expect(page.getByRole("heading", { name: "Welcome to Breadboard", exact: true })).toBeVisible();
      await expect(page.getByLabel("Your name", { exact: true })).toBeVisible();
    }
    expect(page.url()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/login/);
    if (process.env["BREADBOARD_QA_IDLE_VOICE"] === "1") {
      // The hidden native window can run at full speed even at sign-in.
      // Observe real network events after hydration, with no request mocks.
      const origin = new URL(page.url()).origin;
      const voice = app.application.windows().find(candidate =>
        !candidate.isClosed() && candidate.url().startsWith(origin + "/") &&
        new URL(candidate.url()).pathname === "/voice");
      if (!voice) throw Error("The native voice window is missing from this run");
      await voice.waitForLoadState("domcontentloaded");
      await expect.poll(() => voice.evaluate(() =>
        performance.getEntriesByType("resource").some(r => new URL(r.name).pathname === "/api/profile/voice-assistant")
      ), { timeout: 30_000 }).toBe(true);
      const counts = { preferences: 0, calls: 0 };
      const observe = (request: import("playwright").Request) => {
        const url = new URL(request.url());
        if (url.origin !== origin) return;
        if (url.pathname === "/api/initiative/calls") counts.calls++;
        if (url.pathname === "/api/profile/voice-assistant") counts.preferences++;
      };
      voice.on("request", observe);
      try {
        // Ten old preference intervals and two full call retry intervals.
        await new Promise(resolve => setTimeout(resolve, 30_000));
      } finally {
        voice.off("request", observe);
      }
      expect(voice.isClosed()).toBe(false);
      expect(new URL(voice.url()).pathname).toBe("/voice");
      expect(new URL(page.url()).pathname).toBe("/auth/login");
      console.log("Signed-out voice requests over 30 s", counts);
      expect(counts).toEqual({ preferences: 0, calls: 0 });
    }
    diagnostics.assertNoFatal("cold startup");
    failed = false;
  } catch (error) {
    // Hot development responses may remain open until the test instance
    // closes. Capture the logs now, then drain responses after shutdown.
    await diagnostics.snapshotServiceLogs();
    diagnostics.writeSnapshot("failure-diagnostics.json");
    throw error;
  } finally {
    await app.close();
    await diagnostics.finalize();
    await diagnostics.dispose();
    await run.cleanup(failed ? "failed" : "passed");
  }
});
