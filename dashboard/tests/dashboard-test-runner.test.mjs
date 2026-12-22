import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  SERIAL_BROWSER_TEST_FILES,
  dashboardTestLanes,
  discoverDashboardTestFiles,
  nodeTestArguments,
  partitionDashboardTestFiles,
  runDashboardTestPlan,
} from "../scripts/run-dashboard-tests.mjs";

test("dashboard test discovery partitions the exact real-browser lane", () => {
  const packageJson = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(packageJson.scripts.test, "node scripts/run-dashboard-tests.mjs");
  const discovered = discoverDashboardTestFiles();
  const partition = partitionDashboardTestFiles(discovered);
  assert.ok(discovered.includes("dashboard-test-runner.test.mjs"));
  assert.deepEqual(partition.browser, [...SERIAL_BROWSER_TEST_FILES]);
  assert.deepEqual(partition.browser, [
    "answer-feedback-browser.test.mjs",
    "diagram-in-chat-browser.test.mjs",
    "api-anything-ui.test.mjs",
    "system-prompts-browser.test.mjs",
    "settings-memory-popover-browser.test.mjs",
    "settings-claude-accounts-browser.test.mjs",
    "desktop-tab-overflow-browser.test.mjs",
    "chat-notification-visibility-browser.test.mjs",
    "chat-notification-real-renderer.test.mjs",
    "organization-notification-browser.test.mjs",
    "stored-file-preview.test.mjs",
    "skills-chat-browser.test.mjs",
    "skills-library-browser.test.mjs",
    "spaces-image-browser.test.mjs",
    "private-browser-home-browser.test.mjs",
    "browser-organization-panel-ui.test.mjs",
    "pdf-print-preview-browser.test.mjs",
    "side-chat-browser.test.mjs",
    "side-chat-surface-browser.test.mjs",
    "google-flow-settings-browser.test.mjs",
    "garden-pptx-source.test.mjs",
    "bots-mode.test.mjs",
    "chat-archive-browser.test.mjs",
    "chat-hover-preview-browser.test.mjs",
    "terminal-sidebar-progressive-browser.test.mjs",
    "garden-workspace-panels-browser.test.mjs",
    "authentication-flow-browser.test.mjs",
    "product-carousel-browser.test.mjs",
    "model-change-surfaces-ui.test.mjs",
    "agent-preferences-ui.test.mjs",
    "startup-readiness-ui.test.mjs",
    "chat-auto-scroll-browser.test.mjs",
    "viewport-page-scroll-browser.test.mjs",
    "chat-history-reading-browser.test.mjs",
    "chat-markdown-images-browser.test.mjs",
    "chat-markdown-details-browser.test.mjs",
    "chat-markdown-containment-browser.test.mjs",
    "chat-lens-rail-browser.test.mjs",
    "composer-layout-browser.test.mjs",
    "browser-terminal-layout-browser.test.mjs",
    "chat-prompt-suggestion-browser.test.mjs",
    "new-tab-prompt-suggestion-browser.test.mjs",
    "ask-here-suggestion-browser.test.mjs",
    "sentence-completion-browser.test.mjs",
    "recommendations-browser.test.mjs",
    "composer-add-menu-browser.test.mjs",
    "composer-menu-search-browser.test.mjs",
    "graph-idle-browser.test.mjs",
    "garden-folder-creation.test.mjs",
    "garden-create-browser.test.mjs",
    "garden-upload-refresh-browser.test.mjs",
    "garden-note-creation.test.mjs",
    "garden-new-chat-browser.test.mjs",
    "learn-markdown-sources-browser.test.mjs",
    "garden-markdown-artifacts.test.mjs",
    "garden-markdown-refresh.test.mjs",
    "quartz-view-capacity-browser.test.mjs",
    "artifact-browser-ui.test.mjs",
    "paint-reveal-theme.test.mjs",
    "humanizer-chat-progress.test.mjs",
    "thinking-progress-restore.test.mjs",
    "text-highlight-persistence.test.mjs",
    "page-understanding-ui.test.mjs",
    "reading-dwell-browser.test.mjs",
    "terminal-highlight-click-ui.test.mjs",
    "inline-answer-actions-browser.test.mjs",
    "inline-answer-design-browser.test.mjs",
    "terminal-workspace-menu-browser.test.mjs",
    "quartz-workspace-widgets-ui.test.mjs",
    "quartz-message-controls-ui.test.mjs",
    "quartz-message-stars-browser.test.mjs",
    "quartz-inline-concurrency-browser.test.mjs",
    "browser-inline-concurrency.test.mjs",
    "browser-inline-startup.test.mjs",
    "quartz-document-deletion-browser.test.mjs",
    "quartz-document-move-browser.test.mjs",
    "quartz-same-name-document-browser.test.mjs",
    "garden-proposal-review-ui.test.mjs",
    "bambu-electron-ui.test.mjs",
    "wallpaper-tone-ui.test.mjs",
    "cloud-speech-ui.test.mjs",
    "verified-output-ui.test.mjs",
    "voice-narration-ui.test.mjs",
    "livekit-voice-ui.test.mjs",
    "voice-startup-ui.test.mjs",
    "math-speech-ui.test.mjs",
    "voice-assistant-ui.test.mjs",
    "voice-shortcut-ui.test.mjs",
    "voice-chat-link-ui.test.mjs",
    "clap-to-talk-ui.test.mjs",
    "clap-profile-ui.test.mjs",
    "profile-default-model-ui.test.mjs",
    "queued-steering-ui.test.mjs",
    "instant-steering-browser.test.mjs",
    "garden-instant-steering.test.mjs",
    "smooth-stream-reveal.test.mjs",
    "thought-topology-browser.test.mjs",
    "quartz-folder-view.test.mjs",
    "quartz-navigation-handshake.test.mjs",
    "quartz-handwriting.test.mjs",
    "thought-topology-3d.test.mjs",
    "generated-visual-presentation-convergence.test.mjs",
    "interactive-visualizer.test.mjs",
    "interactive-visualizer-inline-browser.test.mjs",
    "inline-artifact-retry.test.mjs",
    "spotify-inline-player-ui.test.mjs",
    "generated-visual-spatial-scene.test.mjs",
    "generated-visualization-pipeline.test.mjs",
    "messaging-notifications-ui.test.mjs",
    "notification-view-presence-ui.test.mjs",
    "notification-sound-ui.test.mjs",
    "notification-center-browser.test.mjs",
    "notification-question-reply-browser.test.mjs",
    "pdf-assistant-interaction-ui.test.mjs",
    "pdf-assistant-resize-browser.test.mjs",
    "pdf-chat-attachments-browser.test.mjs",
    "pdf-selection-parity-browser.test.mjs",
    "pdf-ocr-selection-browser.test.mjs",
    "markdown-pdf-figures.test.mjs",
    "pdf-background-save-ui.test.mjs",
    "provider-usage-refresh-ui.test.mjs",
    "max-research-interruption-ui.test.mjs",
    "garden-response-completion-ui.test.mjs",
    "garden-retry-reload-ui.test.mjs",
  ]);
  assert.deepEqual(
    [...partition.parallel, ...partition.browser].sort(),
    discovered,
  );
  assert.equal(
    partition.parallel.some((file) => partition.browser.includes(file)),
    false,
  );
  assert.throws(
    () => partitionDashboardTestFiles(
      discovered.filter((file) => file !== "wallpaper-tone-ui.test.mjs"),
    ),
    /missing required file.*wallpaper-tone-ui/u,
  );
});

test("ordinary tests retain one default-parallel lane and browser files run singly", () => {
  const discovered = [
    "zeta.test.mjs",
    ...SERIAL_BROWSER_TEST_FILES,
    "alpha.test.mjs",
  ];
  const lanes = dashboardTestLanes(discovered);
  assert.deepEqual(lanes[0], {
    id: "parallel",
    mode: "parallel",
    files: ["alpha.test.mjs", "zeta.test.mjs"],
  });
  assert.deepEqual(
    lanes.slice(1).map((lane) => lane.files),
    SERIAL_BROWSER_TEST_FILES.map((file) => [file]),
  );
  assert.ok(lanes.slice(1).every((lane) => lane.mode === "serial-browser"));
  const parallelArguments = nodeTestArguments(lanes[0]);
  assert.deepEqual(parallelArguments.slice(0, 2), [
    "--test",
    "--experimental-strip-types",
  ]);
  assert.equal(
    parallelArguments.some((argument) => argument.startsWith("--test-concurrency")),
    false,
  );
  assert.deepEqual(parallelArguments.slice(2), [
    path.join("tests", "alpha.test.mjs"),
    path.join("tests", "zeta.test.mjs"),
  ]);
});

test("the browser lane is awaited serially and the first failure propagates", async () => {
  const discovered = ["ordinary.test.mjs", ...SERIAL_BROWSER_TEST_FILES];
  const started = [];
  let activeBrowserLanes = 0;
  let maximumActiveBrowserLanes = 0;
  const failureLane = `browser:${SERIAL_BROWSER_TEST_FILES[1]}`;
  const status = await runDashboardTestPlan(discovered, async (lane) => {
    started.push(lane.id);
    if (lane.mode === "serial-browser") {
      activeBrowserLanes += 1;
      maximumActiveBrowserLanes = Math.max(
        maximumActiveBrowserLanes,
        activeBrowserLanes,
      );
      await Promise.resolve();
      activeBrowserLanes -= 1;
    }
    return lane.id === failureLane ? 17 : 0;
  });
  assert.equal(status, 17);
  assert.equal(maximumActiveBrowserLanes, 1);
  assert.deepEqual(started, [
    "parallel",
    `browser:${SERIAL_BROWSER_TEST_FILES[0]}`,
    failureLane,
  ]);
});

test("Windows batches preserve every ordinary test once and keep browser order", () => {
  const discovered = [
    ...SERIAL_BROWSER_TEST_FILES,
    ...Array.from({ length: 1800 }, (_, i) => "ordinary test with spaces " + i + ".test.mjs"),
  ];
  const expected = partitionDashboardTestFiles(discovered);
  const lanes = dashboardTestLanes(discovered, "win32");
  const batches = lanes.filter((lane) => lane.mode === "parallel");
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flatMap((lane) => lane.files), expected.parallel);
  assert.deepEqual(lanes.slice(batches.length).flatMap((lane) => lane.files), expected.browser);
  for (const lane of batches) {
    assert.ok(nodeTestArguments(lane).map((arg) => JSON.stringify(arg)).join(" ").length < 32767);
  }
  assert.deepEqual(dashboardTestLanes(discovered, "linux")[0].files, expected.parallel);
});
