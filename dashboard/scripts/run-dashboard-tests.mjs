import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DASHBOARD_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");
const TESTS_ROOT = path.join(DASHBOARD_ROOT, "tests");

/** These files open a real Chromium/Edge process. Keep the local QA lane
 * serial so each test retains deterministic browser cleanup proof; production
 * admission now permits independently bounded heavyweight classes to overlap. */
export const SERIAL_BROWSER_TEST_FILES = Object.freeze([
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

function isDashboardTestFile(name) {
  return typeof name === "string" && name.endsWith(".test.mjs") &&
    path.basename(name) === name;
}

export function discoverDashboardTestFiles(
  testsRoot = TESTS_ROOT,
  readDirectory = fs.readdirSync,
) {
  return readDirectory(testsRoot, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isDashboardTestFile(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

export function partitionDashboardTestFiles(discoveredFiles) {
  const files = [...new Set(discoveredFiles)]
    .filter(isDashboardTestFile)
    .sort((left, right) => left.localeCompare(right));
  const discovered = new Set(files);
  const missing = SERIAL_BROWSER_TEST_FILES.filter((file) => !discovered.has(file));
  if (missing.length > 0) {
    throw new Error(
      `Dashboard browser-test lane is missing required file(s): ${missing.join(", ")}`,
    );
  }
  const browserFiles = new Set(SERIAL_BROWSER_TEST_FILES);
  return {
    parallel: files.filter((file) => !browserFiles.has(file)),
    browser: [...SERIAL_BROWSER_TEST_FILES],
  };
}

export function dashboardTestLanes(discoveredFiles, platform = process.platform) {
  const partition = partitionDashboardTestFiles(discoveredFiles);
  // Windows limits a child command line to 32,767 UTF-16 code units.
  // Reserve room for the executable and flags. Count quotes and separators too.
  const limit = platform === "win32" ? 24_000 : Infinity;
  const batches = [[]];
  let used = 0;
  for (const file of partition.parallel) {
    const cost = path.join("tests", file).length + 3;
    if (used && used + cost > limit) {
      batches.push([]);
      used = 0;
    }
    batches.at(-1).push(file);
    used += cost;
  }
  return [
    ...batches.map((files, index) => ({
      id: index === 0 ? "parallel" : "parallel-" + (index + 1),
      mode: "parallel",
      files,
    })),
    ...partition.browser.map((file) => ({
      id: `browser:${file}`,
      mode: "serial-browser",
      files: [file],
    })),
  ];
}

export function nodeTestArguments(lane, extraArguments = []) {
  return [
    "--test",
    "--experimental-strip-types",
    ...extraArguments,
    ...lane.files.map((file) => path.join("tests", file)),
  ];
}

export async function runDashboardTestPlan(discoveredFiles, runLane) {
  for (const lane of dashboardTestLanes(discoveredFiles)) {
    const status = await runLane(lane);
    if (!Number.isSafeInteger(status) || status !== 0) {
      return Number.isSafeInteger(status) && status > 0 ? status : 1;
    }
  }
  return 0;
}

async function spawnNodeTestLane(
  lane,
  extraArguments,
  dependencies = {},
) {
  const spawnProcess = dependencies.spawnProcess ?? spawn;
  const executable = dependencies.executable ?? process.execPath;
  const dashboardRoot = dependencies.dashboardRoot ?? DASHBOARD_ROOT;
  const output = dependencies.output ?? process.stderr;
  const laneDescription = lane.mode === "parallel"
    ? `${lane.files.length} ordinary files with Node's default parallelism`
    : lane.files[0];
  output.write(`[dashboard:test] ${lane.id}: ${laneDescription}\n`);
  const child = spawnProcess(
    executable,
    nodeTestArguments(lane, extraArguments),
    {
      cwd: dashboardRoot,
      env: process.env,
      stdio: "inherit",
      windowsHide: true,
    },
  );
  return await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal) {
        output.write(`[dashboard:test] ${lane.id} ended by signal ${signal}.\n`);
        resolve(1);
        return;
      }
      resolve(Number.isSafeInteger(code) ? code : 1);
    });
  });
}

function samePath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

const invokedDirectly = typeof process.argv[1] === "string" &&
  samePath(process.argv[1], SCRIPT_PATH);
if (invokedDirectly) {
  const discoveredFiles = discoverDashboardTestFiles();
  const extraArguments = process.argv.slice(2);
  try {
    process.exitCode = await runDashboardTestPlan(
      discoveredFiles,
      (lane) => spawnNodeTestLane(lane, extraArguments),
    );
  } catch (error) {
    process.stderr.write(
      `[dashboard:test] ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
