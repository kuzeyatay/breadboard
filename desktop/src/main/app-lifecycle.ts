import { randomUUID } from "node:crypto";
import { isCodeDockAction, isCodeDockPage } from "../shared/code-dock";
import { writeDiagnosticBundle } from "./diagnostic-bundle";
import { readDashboardCrashHistory } from "./crash-history";
import { CrashReports, desktopFailure, runtimeFingerprint } from "./crash-reports";
import { openStartupStorage } from "./startup-storage";
import {
  app,
  BrowserWindow,
  clipboard,
  crashReporter,
  dialog,
  ipcMain,
  type IpcMainInvokeEvent,
  Menu,
  powerSaveBlocker,
  session,
  shell,
} from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { LogManager } from "./log-manager";
import { issueMaintenanceKey, startStorageMaintenance, storageMaintenanceIdleSeconds } from "./storage-maintenance";
import { runRequestedStorageCompaction } from "./storage-compaction";
import { cleanReleasedInstallationDownloads } from "../shared/released-downloads";
import { initializeAppSession, signOutDashboard } from "./app-session";
import { installAppAssetTransport } from "./app-assets";
import { sendSpotifyRequest } from "./spotify-control";
import { registerTextHighlightHandler } from "./text-highlight-transport";
import { registerTerminalDataHandlers } from "./terminal-data-transport";
import { SpotifyViewLeases } from "./spotify-view-leases";
import { activeLearnGardens } from "./learn-quit-guard";
import { isOpenLocalPathRequest, openLocalPath } from "./local-path-opener";
import { GestureController } from "./gesture-controller";
import { ScreenTimeTracker } from "./screen-time";
import { SiteLocks } from "./site-locks";
import { isGestureControlAction, isGestureControlPage } from "../shared/gesture-control";
import { restoreBrowserSession, flushBrowserSession } from "./browser-session-persistence";
import {
  repoRootFromModuleDir,
  type ResolvedPaths,
} from "./path-resolver";
import {
  redactSecrets,
  redactedPersistentConfigSummary,
  savePersistentConfig,
  type PersistentDesktopConfig,
} from "./runtime-config";
import {
  detectDevInstallation,
  executeMigration,
  looksLikeSqliteDatabase,
  planMigration,
  MIGRATION_VERSION,
} from "./migration";
import { preflightQaDashboardDevelopment } from "./provisioning";
import { refreshQuartzRuntimeAssets } from "./quartz-runtime-assets";
import { prepareDevelopmentCliproxyRuntime } from "./cliproxy";
import { repairWhisperXFfmpeg } from "./whisperx-ffmpeg-repair";
import {
  WindowManager,
  defaultPreloadPath,
  defaultStartupHtmlPath,
} from "./window-manager";
import { BROWSER_SESSION_PARTITION, BROWSER_TAB_PATH } from "./tab-manager";
import { BrowserDownloads } from "./browser-downloads";
import { DownloadSettings, registerDownloadSettingsHandlers } from "./download-settings";
import { MemorySaver, registerMemorySaverHandlers } from "./memory-saver";
import { registerPdfDownloadHandler } from "./pdf-download";
import { BreadboardUseBridge } from "./breadboard-use";
import {
  allowThemeLocationFor,
  allowedOriginsFor,
  installGlobalSecurity,
  isNavigationAllowed,
  revokeThemeLocationFor,
  type AllowedOrigins,
} from "./security";
import { installPdfViewerRedirect } from "./pdf-viewer-redirect";
import {
  IPC_CHANNELS,
  isBrowserBookmarkOwnerKey,
  isBrowserBookmarks,
  isBrowserRecentSearches,
  isBrowserHistoryCommand,
  isBrowserDownloadCommand,
  isChatgptWebTabRequest,
  isTabsCommand,
} from "../shared/ipc-contract";
import {
  runtimeProductCopy,
  runtimeProductText,
} from "../shared/runtime-product-copy";
import {
  backgroundColorForSurface,
  isWindowSurface,
  titleBarForSurface,
} from "./window-options";
import { installGpuDiagnostics } from "./gpu-diagnostics";
import {
  configureGpuPreferences,
  describeGpuSwitches,
  installGpuCrashRecorder,
} from "./gpu-preferences";
import {
  claimDevInstance,
  duplicateStackWarning,
  releaseDevInstance,
  requiresExclusiveHotCheckout,
} from "./dev-instance-lock";
import { openMicrophoneSettings } from "./microphone-settings";
import {
  isWindowThemeSchedule,
  readLastWindowTheme,
  readLaunchThemeState,
  writeLastWindowTheme,
} from "./theme-state";
import {
  readStartupSoundEnabled,
  writeStartupSoundEnabled,
} from "./startup-sound";
import {
  readBrowserNavigationEnabled,
  writeBrowserNavigationEnabled,
} from "./browser-navigation";
import {
  readBrowserBookmarks,
  writeBrowserBookmarks,
  readBrowserShortcuts,
  writeBrowserShortcuts,
} from "./browser-bookmarks";
import { readBrowserRecentSearches, writeBrowserRecentSearches } from "./browser-recent-searches";
import {
  readCurrentLocationPreference,
  writeCurrentLocationPreference,
} from "./current-location-preference";
import type { QaServiceProfile } from "./startup-options";
import {
  configureBrowserAgentDebugging,
  resolveBrowserAgentDebuggingPort,
  writeBrowserAgentSessionReceipt,
} from "./browser-agent-session";
import {
  RuntimeProcess,
  RUNTIME_EXECUTABLE_NAME,
  type RuntimeLaunchMode,
  type RuntimeProcessOptions,
  type RuntimeReadySnapshot,
  type RuntimeServiceStatus,
  type RuntimeStatusSnapshot,
} from "./runtime-process";
import { runtimeLaunchMode } from "./runtime-launch-mode";
import { runtimeInitialStartupTimeoutMs } from "./runtime-startup-timeout";
import {
  classifyRuntimeStartup,
  runtimeStartupFailureReason,
} from "./runtime-startup-state";
import { inhibitSystemSleepUntilQuit } from "./sleep-inhibitor";
import {
  ComputerUseIndicator,
  defaultComputerUseOverlayHtmlPath,
} from "./computer-use-indicator";
import { rebuildDevelopmentInstallation } from "./development-rebuild";
import { initializeSourceRepair, recoverInterruptedRepairActivation, readRepairJournal,
  writeRepairJournal, updateSourceRepair } from "../shared/source-repair";
import { SourceRepairActivator } from "../shared/source-repair-activation";
import { VoiceCompanion } from "./voice-companion";
import { SystemDictation } from "./system-dictation";

export interface StartupFailure {
  serviceId: string;
  displayName: string;
  reason: string;
  logTail: string[];
}

export interface StartupState {
  phase: "preparing" | "starting" | "ready" | "failed";
  message: string;
  services: Array<{
    id: string;
    displayName: string;
    required: boolean;
    state: string;
    lastError: string | null;
    restarts: number;
    /** Reused from an instance that was already running, not started here. */
    adopted: boolean;
  }>;
  failure?: StartupFailure;
}

export interface UnhandledRejectionActions {
  recordFailure?(report: ReturnType<typeof desktopFailure>["report"]): void;
  writeDiagnostic(line: string): void;
  killAllNow(): void;
  exit(code: number): void;
}

/**
 * The runtime root is not one of the services returned by Runtime status. Give
 * its startup-card Retry action a distinct target so it cannot be rejected by
 * service-level validation (or confused with a failed data-preparation step).
 */
export const RUNTIME_ROOT_RETRY_ID = "desktop-runtime";

/**
 * Closing the desktop window must return control to its launcher promptly.
 * Runtime V2 has its own longer internal drain ceiling, but Electron cannot
 * wait for that entire ceiling after its last visible window has disappeared.
 */
export const DESKTOP_RUNTIME_EXIT_TIMEOUTS = Object.freeze({
  controlRequestTimeoutMs: 2_000,
  gracefulShutdownTimeoutMs: 5_000,
  forcedShutdownTimeoutMs: 3_000,
});

/**
 * A fail-closed Runtime root is intentionally single-use. The desktop owns
 * recovery by replacing it with a fresh root, using a capped backoff so a
 * persistent machine/configuration failure cannot become a tight spawn loop.
 */
export const RUNTIME_ROOT_AUTO_RETRY_DELAYS_MS = Object.freeze([
  1_000,
  2_000,
  5_000,
  10_000,
  30_000,
]);
export const RUNTIME_ROOT_STABILITY_WINDOW_MS = 60_000;

export function runtimeRootAutoRetryDelayMs(attempt: number): number {
  const boundedAttempt = Number.isFinite(attempt)
    ? Math.max(0, Math.floor(attempt))
    : 0;
  const finalDelay =
    RUNTIME_ROOT_AUTO_RETRY_DELAYS_MS[
      RUNTIME_ROOT_AUTO_RETRY_DELAYS_MS.length - 1
    ] ?? 30_000;
  return (
    RUNTIME_ROOT_AUTO_RETRY_DELAYS_MS[
      Math.min(boundedAttempt, RUNTIME_ROOT_AUTO_RETRY_DELAYS_MS.length - 1)
    ] ?? finalDelay
  );
}

/**
 * Install the fatal unhandled-rejection path through injectable actions so the
 * process-level behavior can be covered without terminating the test runner.
 */
export function installUnhandledRejectionGuard(
  subscribe: (listener: (reason: unknown) => void) => void,
  actions: UnhandledRejectionActions,
): void {
  subscribe((reason) => {
    const { report, diagnostic } = desktopFailure(reason);
    try { actions.recordFailure?.(report); }
    catch { /* The regular log may still be writable. */ }
    try {
      actions.writeDiagnostic(`[desktop] unhandled rejection: ${diagnostic}`);
    } catch {
      // Logging must not block emergency cleanup.
    }
    try {
      actions.killAllNow();
    } finally {
      actions.exit(1);
    }
  });
}

/**
 * The Electron application lifecycle prepares user data, owns the windows, and
 * launches exactly one fixed Runtime V2 root. Rust alone supervises every
 * service/worker descendant and closes the complete process tree on exit.
 */
export class AppLifecycle {
  private paths!: ResolvedPaths;
  private persistentConfig!: PersistentDesktopConfig;
  private logs!: LogManager;
  private crashReports?: CrashReports;
  private windows!: WindowManager;
  private browserDownloads!: BrowserDownloads;
  private downloadSettings!: DownloadSettings;
  private memorySaver!: MemorySaver;
  private runtime: RuntimeProcess | null = null;
  private managedRuntimeEnabled = false;
  private desktopStartupInFlight: Promise<boolean> | null = null;
  private sourceRepairActivator: SourceRepairActivator | null = null;
  private runtimeDashboardUrl: string | null = null;
  private storageMaintenanceKey: string | null = null;
  private readonly spotifyViews = new Map<number, { origin: string; client: SpotifyViewLeases }>();
  private spotifyAppHold: { origin: string; viewId: string; client: SpotifyViewLeases } | null = null;
  private allowedOrigins!: AllowedOrigins;
  private runtimeStatusTimer: NodeJS.Timeout | null = null;
  private runtimeStatusRefreshInFlight: RuntimeProcess | null = null;
  private statusLoss: { runtime: RuntimeProcess; failures: number } | null = null;
  private runtimeRestartInFlight: Promise<boolean> | null = null;
  private storageCompactionInFlight: Promise<boolean> | null = null;
  private runtimeRootRetryTimer: NodeJS.Timeout | null = null;
  private runtimeRootStabilityTimer: NodeJS.Timeout | null = null;
  private runtimeRootRetryAttempt = 0;
  private appRestartInFlight: Promise<boolean> | null = null;
  private relaunchAfterDrain: string[] | null = null;
  private desktopHelpersDrained = false;
  private lastRuntimeStatusSignature: string | null = null;
  private dashboardShown = false;
  private startupState: StartupState = {
    phase: "preparing",
    message: "Preparing Breadboard",
    services: [],
  };
  private quitting = false;
  private runtimeStopped = false;
  private learnQuitConfirmed = false;
  private computerUseIndicator: ComputerUseIndicator | null = null;
  private voiceCompanion: VoiceCompanion | null = null;
  private systemDictation: SystemDictation | null = null;
  private gestureController: GestureController | null = null;
  private screenTime: ScreenTimeTracker | null = null;
  private siteLocks: SiteLocks | null = null;
  /** Random loopback-only CDP port reserved for visible browser-agent tabs. */
  private browserAgentDebuggingPort: number | null = null;
  /** Decided pre-ready, logged once the log exists. */
  private gpuPreferences: ReturnType<typeof configureGpuPreferences> | null = null;
  private breadboardUse: BreadboardUseBridge | null = null;
  /** Set only after this process successfully claims a Hot dev checkout. */
  private devInstanceLockRepoRoot: string | null = null;
  private readonly moduleDir: string;
  private readonly forceDev: boolean;
  private readonly qaMode: boolean;
  private readonly qaServiceProfile: QaServiceProfile;

  constructor(
    moduleDir: string,
    forceDev: boolean,
    qaMode = false,
    qaServiceProfile: QaServiceProfile = "critical",
  ) {
    this.moduleDir = moduleDir;
    this.forceDev = forceDev;
    this.qaMode = qaMode;
    this.qaServiceProfile = qaServiceProfile;
    // This must precede run(): startup itself contains several awaited steps,
    // and Playwright cannot observe a rejection that predates its attachment.
    installUnhandledRejectionGuard(
      (listener) => process.on("unhandledRejection", listener),
      {
        recordFailure: report => this.crashReports?.record({
          process: "desktop", reason: "unhandledRejection", pid: process.pid, ...report,
        }),
        writeDiagnostic: (line) => {
          if (this.logs) {
            // The LogManager applies the existing per-install secret redactor.
            this.logs.forService("desktop").write(line);
          } else {
            // Before config exists there is no safe known-secret set. Preserve
            // the failure category on stderr without printing its payload.
            console.error(
              "[breadboard-desktop] unhandled rejection before desktop logging initialized",
            );
          }
        },
        killAllNow: () => this.runtime?.terminateNow(),
        exit: (code) => process.exit(code),
      },
    );
  }

  recordStartupFailure(error: unknown): void {
    try {
      this.crashReports?.record({ process: "desktop", reason: "startup-failed", pid: process.pid,
        ...desktopFailure(error).report });
    } catch { /* Do not mask the startup error. */ }
  }

  async run(): Promise<void> {
    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return;
    }
    this.memorySaver = new MemorySaver(app.getPath("userData"), process.argv.slice(1));
    if (!this.qaMode && this.memorySaver.needsBootstrap()) {
      // A direct launch needs the switches before Chromium initialization.
      // No windows or services have started, and the marker prevents loops.
      app.relaunch({ args: this.memorySaver.launchArgs() });
      app.exit(0);
      return;
    }
    // Install before any awaited startup work. A damaged crash database must
    // not prevent opening Breadboard or writing a JS failure report.
    try {
      this.crashReports = new CrashReports({
        root: app.getPath("crashDumps"),
        version: app.getVersion(),
        memorySaverActive: this.memorySaver.read().active,
        windowsDumps: process.platform === "win32" && process.env.LOCALAPPDATA
          ? path.join(process.env.LOCALAPPDATA, "CrashDumps") : undefined,
      });
      this.crashReports.scheduleRefresh();
      app.on("web-contents-created", (_event, contents) => {
        this.crashReports?.observeRenderer(contents, () => this.runtimeDashboardUrl);
      });
      crashReporter.start({
        productName: "Breadboard", uploadToServer: false, compress: true,
        globalExtra: { breadboard_version: app.getVersion(), electron_version: process.versions.electron },
      });
    } catch { console.warn("[breadboard-desktop] Local crash collection unavailable"); }
    this.registerFatalExitGuards();
    this.browserAgentDebuggingPort = configureBrowserAgentDebugging(
      app.commandLine,
      app.getPath("userData"),
    );
    // Chromium reads its GPU switches once, at startup. There is no log yet to
    // write the decision into, so keep it for the baseline written below.
    this.gpuPreferences = configureGpuPreferences(
      app.commandLine,
      app.getPath("userData"),
    );
    if (process.platform === "win32") {
      // Electron has no Google location key, so geolocation fails on the
      // network provider. Use Windows Location instead, as Chrome does.
      const enabled = app.commandLine.getSwitchValue("enable-features").split(",").filter(Boolean);
      app.commandLine.appendSwitch("enable-features", [...enabled,
        "LocationProviderManager:LocationProviderManagerMode/PlatformOnly", "WinrtGeolocationImplementation"].join(","));
    }
    // Chromium allows six HTTP/1.1 connections per host across ALL tabs. Every
    // Breadboard tab talks to the one loopback dashboard, and event streams,
    // long polls, chat answers and media hold connections open, so a handful
    // of tabs starved every other request (pages, PDFs, notifications) for
    // minutes while the server sat idle.
    app.commandLine.appendSwitch("ignore-connections-limit", "127.0.0.1,localhost");
    app.on("second-instance", () => {
      const window = this.windows?.window;
      if (window) {
        if (window.isMinimized()) window.restore();
        if (!window.isVisible()) window.show();
        window.focus();
      }
    });

    await app.whenReady();
    // Choose the cache policy immediately and start signing out while local
    // configuration loads. No window may navigate until this finishes.
    const dashboardSignedOut = signOutDashboard(initializeAppSession());
    const stopStorageMaintenance = startStorageMaintenance({
      dashboardUrl: () => this.quitting ? null : this.runtimeDashboardUrl,
      idleSeconds: () => this.quitting ? 0 : storageMaintenanceIdleSeconds(),
      session: session.defaultSession,
      maintenanceKey: () => this.storageMaintenanceKey,
      afterMaintenance: async result => {
        if (result.housekeepingAllowed) {
          this.logs?.prune();
          const deadline = Date.now() + 50;
          const yieldNow = () => Date.now() >= deadline || storageMaintenanceIdleSeconds() < 120;
          cleanReleasedInstallationDownloads(path.join(this.paths.configDir, "code", "versions"), yieldNow);
        }
        await this.runStorageCompaction();
      },
    });
    // A Learn prompt can veto before-quit. Keep maintenance available if it does.
    app.once("will-quit", stopStorageMaintenance);
    installAppAssetTransport(session.defaultSession, () => this.runtimeDashboardUrl);

    inhibitSystemSleepUntilQuit(powerSaveBlocker, (listener) => {
      app.once("will-quit", listener);
    });

    const storage = await openStartupStorage({
      isPackaged: app.isPackaged,
      forceDev: this.forceDev,
      qaMode: this.qaMode,
      userDataDir: app.getPath("userData"),
      electronResourcesPath: process.resourcesPath,
      moduleDir: this.moduleDir,
    }, app.getVersion(), async failure => {
      const result = await dialog.showMessageBox({
        ...failure, type: "error", buttons: ["Retry", "Quit"],
        defaultId: 0, cancelId: 1, noLink: true,
      });
      return result.response === 0;
    });
    if (!storage) {
      app.quit();
      return;
    }
    if (storage.kind === "newer") {
      dialog.showErrorBox(
        "Breadboard cannot open this data",
        `This data was last used by Breadboard ${storage.version}, which is newer than this Breadboard ${app.getVersion()}. ` +
          `Install Breadboard ${storage.version} or newer, or move the data folder aside first: ${storage.dataRoot}`,
      );
      app.exit(78);
      return;
    }
    this.paths = storage.paths;
    this.crashReports?.observeServices(this.paths, path.join(this.paths.binDir, RUNTIME_EXECUTABLE_NAME));
    this.persistentConfig = storage.config;
    this.storageMaintenanceKey = issueMaintenanceKey(this.paths.configDir);

    this.logs = new LogManager({
      logsDir: this.paths.logsDir,
      redact: (line) =>
        runtimeProductText(redactSecrets(line, this.persistentConfig)),
    });
    const supervisorLog = this.logs.forService("desktop");
    const browserRestored = restoreBrowserSession(session.fromPartition(BROWSER_SESSION_PARTITION),
      line => supervisorLog.write(line));
    supervisorLog.write("[desktop] local app HTTP cache disabled; immutable app assets use a separate transport/cache; browser cache retained");
    // Renderer exits and Node warnings otherwise only reach the terminal,
    // leaving an unexplained clean shutdown in the persistent log.
    app.on("render-process-gone", (_event, contents, details) => {
      try {
        if (details.reason !== "clean-exit" && !(this.quitting && details.reason === "killed")) {
          this.crashReports?.recordRenderer(contents, details.reason, details.exitCode);
        }
        supervisorLog.write(`[desktop] renderer gone: contents=${contents.id} reason=${details.reason} exitCode=${details.exitCode}`);
      } catch { /* Diagnostics must not interrupt recovery. */ }
    });
    app.on("child-process-gone", (_event, details) => {
      if (details.reason === "clean-exit") return;
      if (!(this.quitting && details.reason === "killed")) {
        this.crashReports?.record({ process: "child", reason: details.reason, exitCode: details.exitCode, childType: details.type });
      }
      try { supervisorLog.write(`[desktop] child gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`); }
      catch { /* The child can exit during shutdown. */ }
    });
    process.on("warning", warning => {
      try { supervisorLog.write(`[desktop] warning: ${warning.stack ?? warning.message}`); }
      catch { /* Diagnostics must not interrupt recovery. */ }
    });
    supervisorLog.write(
      `[desktop] starting; mode=${this.paths.mode}${this.paths.qaMode ? `; qa-profile=${this.qaServiceProfile}` : ""}; config=${JSON.stringify(redactedPersistentConfigSummary(this.persistentConfig))}`,
    );

    const launchMode = runtimeLaunchMode(this.paths.mode);
    if (!this.paths.qaMode && launchMode === "lean" && fs.existsSync(path.join(this.paths.appRoot, ".git"))) {
      try {
      initializeSourceRepair(this.paths.dataRoot, this.paths.appRoot, true, { bulkRoot: this.paths.bulkRoot });
      recoverInterruptedRepairActivation(this.paths.dataRoot);
      this.sourceRepairActivator = new SourceRepairActivator(this.paths.dataRoot, this.paths.appRoot, {
        quiesce: async () => {
          if (!this.runtime || this.runtime.state === "stopped" || this.runtime.state === "failed") return { workers: 0, leases: 0 };
          return this.runtime.quiesceForRepair();
        },
        resumeAdmission: async () => { if (this.runtime?.state === "ready") await this.runtime.resumeAfterRepairDeferral(); },
        restart: () => this.retryRuntimeRoot(),
        healthy: async (releaseId) => {
          if (!this.runtimeDashboardUrl || this.runtime?.state !== "ready") return false;
          try {
            const response = await fetch(new URL("/api/health", this.runtimeDashboardUrl), { signal: AbortSignal.timeout(5000), cache: "no-store" });
            const health = await response.json() as { status?: string; sourceReleaseId?: string | null };
            return response.ok && health.status === "ok" && (health.sourceReleaseId ?? null) === releaseId;
          } catch { return false; }
        },
        log: message => supervisorLog.write(`[source-repair] ${message}`),
      });
      } catch (error) {
        supervisorLog.write(`[source-repair] Controller unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.gpuPreferences) {
      supervisorLog.write(
        `[desktop] gpu switches: ${describeGpuSwitches(this.gpuPreferences.applied)}` +
          (this.gpuPreferences.backend === "software"
            ? " (software GL: the GPU process crashed repeatedly on recent launches)"
            : this.gpuPreferences.backend === "alternate"
              ? " (alternate graphics backend: the GPU process crashed repeatedly on the default one)"
              : ""),
      );
    }

    // A GPU crash is what strands the compositor and takes WebGL down with it.
    // Record it so the next launch can route around the driver.
    installGpuCrashRecorder(
      {
        onChildProcessGone: (listener) =>
          void app.on("child-process-gone", (_event, details) => {
            listener(details);
          }),
        recordingBackend: () => {
          const backend = this.gpuPreferences?.backend ?? "hardware";
          return this.quitting || backend === "software" ? null : backend;
        },
      },
      app.getPath("userData"),
      (line) => supervisorLog.write(line),
    );

    installGpuDiagnostics(
      {
        onChildProcessGone: (listener) =>
          void app.on("child-process-gone", (_event, details) =>
            listener(details),
          ),
        // GPUFeatureStatus is a fixed-key interface, not an index signature.
        getGPUFeatureStatus: () =>
          ({ ...app.getGPUFeatureStatus() }) as Record<string, unknown>,
        getGPUInfo: (mode) => app.getGPUInfo(mode),
      },
      (line) => supervisorLog.write(line),
    );

    const startupHtmlPath = defaultStartupHtmlPath(this.moduleDir);
    const recoveryHtmlPath = path.join(
      path.dirname(startupHtmlPath),
      "recovery.html",
    );
    const loadingHtmlPath = path.join(
      path.dirname(startupHtmlPath),
      "loading.html",
    );
    const computerUseOverlayHtmlPath = defaultComputerUseOverlayHtmlPath(this.moduleDir);
    this.allowedOrigins = allowedOriginsFor([
      pathToFileURL(startupHtmlPath).toString(),
      pathToFileURL(recoveryHtmlPath).toString(),
      pathToFileURL(loadingHtmlPath).toString(),
      pathToFileURL(computerUseOverlayHtmlPath).toString(),
    ]);
    installGlobalSecurity(this.allowedOrigins);
    // A raw PDF or video address on the dashboard must open Breadboard's own
    // viewer, never Chromium's PDF plugin or bare media page. Product pages
    // load in the default session.
    installPdfViewerRedirect(session.defaultSession, {
      dashboardOrigin: () =>
        this.runtimeDashboardUrl ? new URL(this.runtimeDashboardUrl).origin : null,
      log: (line) => supervisorLog.write(line),
    });

    // These are independent Chromium partitions. Both must be ready before a
    // window can navigate, including when restoring previously signed-in tabs.
    await Promise.all([dashboardSignedOut, browserRestored]);

    this.downloadSettings = new DownloadSettings(this.paths.configDir, app.getPath("downloads"), line => supervisorLog.write(line));
    this.downloadSettings.attach(session.defaultSession);
    this.downloadSettings.attach(session.fromPartition(BROWSER_SESSION_PARTITION));
    app.on("session-created", created => this.downloadSettings.attach(created));
    this.browserDownloads = new BrowserDownloads(this.paths.configDir, shell, (line) => supervisorLog.write(line));
    this.browserDownloads.attach(session.defaultSession);
    this.browserDownloads.attach(session.fromPartition(BROWSER_SESSION_PARTITION));

    this.windows = new WindowManager({
      bulkRoot: this.paths.bulkRoot,
      allowed: this.allowedOrigins,
      startupHtmlPath,
      recoveryHtmlPath,
      loadingHtmlPath,
      preloadPath: defaultPreloadPath(this.moduleDir),
      iconPath: this.iconPath(),
      initialTheme: readLastWindowTheme(this.paths.configDir),
      // Window recovery runs entirely in the main process, where nothing else
      // is written down. A reconnect scene that never lifts is unexplainable
      // without this.
      log: (line) => supervisorLog.write(line),
      confirmMainWindowClose: (window) => this.confirmQuitDuringLearn(window),
      onMainWindowCloseRequested: () => this.requestMainWindowClose(),
      devTools: this.paths.mode === "dev",
      browserExtensionsConfigDir: this.paths.configDir,
      browserDownloads: this.browserDownloads,
      downloadSettings: this.downloadSettings,
      browserVisitedLinksConfigDir: this.paths.configDir,
      browserHistoryConfigDir: this.paths.configDir,
      tabSessionConfigDir: this.paths.configDir,
      onBrowserAgentPageReady: async (runId, targetUrl) => {
        const debuggingPort = this.browserAgentDebuggingPort;
        if (!debuggingPort) return false;
        const cdpPort = await resolveBrowserAgentDebuggingPort(
          debuggingPort,
          targetUrl,
        );
        if (!cdpPort) {
          supervisorLog.write(
            `[desktop] could not resolve the built-in browser target for ${runId}`,
          );
          return false;
        }
        try {
          writeBrowserAgentSessionReceipt(this.paths.dataRoot, {
            protocolVersion: 1,
            runId,
            cdpPort,
            targetUrl,
            createdAt: new Date().toISOString(),
          });
          return true;
        } catch (error) {
          supervisorLog.write(
            `[desktop] could not publish the built-in browser target for ${runId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          return false;
        }
      },
    });
    this.windows.tabs.setEnabled(readBrowserNavigationEnabled(this.paths.configDir));
    this.screenTime = new ScreenTimeTracker({ dataRoot: this.paths.dataRoot, moduleDir: this.moduleDir,
      context: () => this.windows.tabs.screenTimeContext(), log: line => supervisorLog.write(line) });
    this.screenTime.start();
    this.siteLocks = new SiteLocks({ dataRoot: this.paths.dataRoot, context: () => this.windows.tabs.screenTimeContext(),
      enforce: () => this.windows.tabs.enforceSiteLocks() });
    this.windows.tabs.siteLocks = this.siteLocks;
    this.siteLocks.start();
    await this.startBreadboardUse();

    this.computerUseIndicator = new ComputerUseIndicator({
      dataDir: path.join(this.paths.dataRoot, "ui-tars"),
      overlayHtmlPath: computerUseOverlayHtmlPath,
      allowed: this.allowedOrigins,
      log: (line) => supervisorLog.write(line),
    });
    this.computerUseIndicator.start();

    this.registerIpcHandlers();
    this.registerExitGuards();
    this.installApplicationMenu();

    await this.windows.showStartupScreen();
    await this.startDesktop();
  }

  private startBreadboardUse(): Promise<void> {
    this.breadboardUse = new BreadboardUseBridge({
      tabs: this.windows.tabs, dataRoot: this.paths.dataRoot,
      dashboardUrl: () => this.runtimeDashboardUrl,
      cdpPort: () => this.browserAgentDebuggingPort,
      log: line => this.logs.forService("desktop").write(line),
      agentApi: {
        directory: app.getPath("userData"),
        downloads: this.browserDownloads,
        approve: async (scope, signal) => {
          const window = this.windows.window;
          if (!window || window.isDestroyed() || signal.aborted) return false;
          const access = [
            ...(scope.app ? ["Use Breadboard app pages in background tabs."] : []),
            ...scope.origins.map(origin => `Read and interact with signed-in pages at ${origin}`),
            ...(scope.origins.some(origin => origin.startsWith("https:")) ? ["Request a protected website sign-in with your approval."] : []),
            ...(scope.downloadDirectory ? [`Save downloads in ${scope.downloadDirectory}`] : []),
            ...(scope.downloadDirectory && scope.garden ? [`Link video files from that folder in the ${scope.garden} garden.`] : []),
            ...(scope.garden ? [`List and upload files in the ${scope.garden} garden.`] : []),
          ];
          const result = await dialog.showMessageBox(window, {
            type: "question",
            title: "Connect a coding agent",
            message: "Allow a local coding agent to control Breadboard?",
            detail: `Agent: ${scope.label}\n\n${access.join("\n")}\n\nAccess expires in three hours. Use Breadboard → Disconnect coding agents to revoke it sooner.`,
            buttons: ["Cancel", "Allow"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            signal,
          });
          return result.response === 1 && !signal.aborted;
        },
      },
    });
    return this.breadboardUse.start();
  }

  private startDesktop(): Promise<boolean> {
    if (this.desktopStartupInFlight) return this.desktopStartupInFlight;
    if (this.quitting || this.runtime) return Promise.resolve(false);
    this.desktopStartupInFlight = this.prepareAndStartDesktop().finally(() => { this.desktopStartupInFlight = null; });
    return this.desktopStartupInFlight;
  }

  private async prepareAndStartDesktop(): Promise<boolean> {
    const supervisorLog = this.logs.forService("desktop");
    this.setStartupState({ phase: "preparing", message: "Preparing Breadboard", services: [] });
    let message = "Breadboard could not apply its launch settings";
    try {
      const configured = process.env["BREADBOARD_DESKTOP_ATTACH_DASHBOARD_URL"]?.trim();
      const attached = configured && URL.canParse(configured) ? new URL(configured) : null;
      if (configured && (!attached || attached.protocol !== "http:" ||
          !["127.0.0.1", "localhost", "[::1]"].includes(attached.hostname) ||
          attached.username || attached.password || attached.search || attached.hash)) {
        throw new Error("BREADBOARD_DESKTOP_ATTACH_DASHBOARD_URL must be an unauthenticated loopback HTTP URL.");
      }
      if (!this.devInstanceLockRepoRoot && requiresExclusiveHotCheckout({
        desktopMode: this.paths.mode, launchMode: runtimeLaunchMode(this.paths.mode), qaMode: this.paths.qaMode,
      })) {
        const repoRoot = repoRootFromModuleDir(this.moduleDir);
        const claim = claimDevInstance({ repoRoot, owner: "desktop" });
        if (claim.conflict && claim.existing) throw new Error(duplicateStackWarning(claim.existing));
        if (claim.staleReplaced) supervisorLog.write("[desktop] replaced a stale development-instance lock");
        this.devInstanceLockRepoRoot = repoRoot;
      }
      message = "Breadboard could not prepare its data folder";
      await this.prepareDataLayer();
      if (this.quitting) return false;
      if (attached) {
        message = "Breadboard could not open the configured dashboard";
        const attachedDashboardUrl = attached.href;
        this.runtimeDashboardUrl = attachedDashboardUrl;
        this.allowDashboardOrigin(attachedDashboardUrl);
        this.startVoiceCompanion();
        this.windows.tabs.setNewTabUrl(new URL("/terminal", attached).href);
        this.windows.tabs.setAuthenticationUrl(attachedDashboardUrl);
        this.windows.tabs.setBrowserUrl(new URL(BROWSER_TAB_PATH, attached).href);
        this.setStartupState({ phase: "ready", message: "Ready", services: [] });
        await this.windows.showDashboard(attachedDashboardUrl, new URL("/terminal", attached).href);
        this.dashboardShown = true;
        return true;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      supervisorLog.write(`[desktop] ${message}: ${reason}`);
      this.setStartupState({
        phase: "failed",
        message,
        services: [],
        failure: {
          serviceId: "desktop",
          displayName: "Breadboard startup",
          reason,
          logTail: supervisorLog.readTail(20),
        },
      });
      return false;
    }
    this.managedRuntimeEnabled = true;
    return this.startManagedRuntime();
  }

  private iconPath(): string | undefined {
    const icon = path.join(
      this.paths.mode === "packaged"
        ? path.join(this.paths.resourcesRoot, "assets")
        : path.join(repoRootFromModuleDir(this.moduleDir), "desktop", "assets"),
      "icon.ico",
    );
    return icon;
  }

  /** A RuntimeProcess owns one OS process exactly once; retries get a new owner. */
  private async startManagedRuntime(): Promise<boolean> {
    try { this.runtime = this.createRuntimeProcess(); }
    catch (error) {
      this.runtime = null;
      this.failRuntimeStartup(error instanceof Error ? error.message : String(error));
      this.scheduleRuntimeRootRetry();
      return false;
    }
    await this.startRuntime();
    return this.runtime?.state === "ready";
  }

  private createRuntimeProcess(): RuntimeProcess {
    const launchMode = runtimeLaunchMode(this.paths.mode);
    return new RuntimeProcess({
      ...this.runtimeProcessOptions(launchMode),
      startupTimeoutMs: runtimeInitialStartupTimeoutMs(this.paths.runtimeRoot, launchMode),
    });
  }

  private runtimeProcessOptions(
    launchMode: RuntimeLaunchMode,
  ): Omit<RuntimeProcessOptions, "startupTimeoutMs"> {
    const supervisorLog = this.logs.forService("desktop");
    const evidence: string[] = [];
    const fingerprint = runtimeFingerprint(path.join(this.paths.binDir, RUNTIME_EXECUTABLE_NAME));
    return {
      binDir: this.paths.binDir,
      bootstrap: {
        mode: launchMode,
        appRoot: this.paths.appRoot,
        runtimeRoot: this.paths.runtimeRoot,
        dataRoot: this.paths.dataRoot,
        bulkRoot: this.paths.bulkRoot,
        configRoot: this.paths.configDir,
      },
      ...DESKTOP_RUNTIME_EXIT_TIMEOUTS,
      onLog: (source, line) => supervisorLog.write(`[runtime:${source}] ${line}`),
      onFailureEvidence: failure => {
        // A lane and its dispatcher can report the same retained authority.
        // Keep the underlying cause even when teardown repeats the summary.
        if (evidence.includes(failure)) return;
        if (evidence.length === 8) evidence.shift();
        evidence.push(failure);
      },
      onCrash: (pid, phase, exit, runtimeStartedAtMs) => this.crashReports?.record({
        process: "runtime", pid, phase, reason: "abnormal-exit", exitCode: exit.code, signal: exit.signal,
        runtimeStartedAtMs, evidence,
      }, fingerprint),
      onUnexpectedExit: (exit) => this.handleUnexpectedRuntimeExit(exit),
    };
  }

  private async prepareDataLayer(): Promise<void> {
    preflightQaDashboardDevelopment(this.paths);
    const quartzAssets = refreshQuartzRuntimeAssets(
      path.join(this.paths.dashboardServerDir, 'public', 'quartz-runtime'),
      path.join(this.paths.quartzWorkspace, 'public'),
    );
    this.logs.forService('desktop').write(`[desktop] Refreshed ${quartzAssets} Quartz shared assets`);

    // QA data is always fresh/disposable. Never detect or copy a developer
    // checkout into it: doing so would make scenarios non-deterministic and
    // risks pulling real user content into failure artifacts.
    if (this.paths.qaMode) return;

    // 2. One-time migration from a detected dev checkout (copy, never delete).
    const persistent = { ...this.persistentConfig };
    if (persistent.migrationVersion < MIGRATION_VERSION) {
      const candidates = [
        process.env["BREADBOARD_MIGRATE_FROM"] ?? "",
        repoRootFromModuleDir(this.moduleDir),
      ].filter((candidate) => candidate.length > 0);
      const source = candidates.find((candidate) =>
        detectDevInstallation(candidate),
      );
      if (source) {
        const plan = planMigration(source, this.migrationTargets());
        const pending = plan.items.filter(
          (item) => item.exists && !item.alreadyMigrated,
        );
        if (pending.length > 0) {
          const choice = await dialog.showMessageBox({
            type: "question",
            title: "Import existing Breadboard data?",
            message:
              "An existing Breadboard workspace was found on this computer.",
            detail:
              `Location: ${source}\n\nThe following will be copied (originals stay untouched):\n` +
              pending.map((item) => `  â€¢ ${item.label}`).join("\n"),
            buttons: ["Import a copy", "Start fresh"],
            defaultId: 0,
            cancelId: 1,
          });
          if (choice.response === 0) {
            this.setStartupState({
              ...this.startupState,
              message: "Importing your existing gardens",
            });
            const result = executeMigration(plan, this.migrationTargets());
            const brainDb = path.join(this.paths.databaseDir, "brain.db");
            if (
              result.performed.some((item) => item.destination === brainDb) &&
              !looksLikeSqliteDatabase(brainDb)
            ) {
              throw new Error(
                "The imported database failed validation. See the migration report in the config folder.",
              );
            }
            persistent.migratedFrom = source;
          }
        }
      }
      persistent.migrationVersion = MIGRATION_VERSION;
      savePersistentConfig(this.paths.configDir, persistent);
      this.persistentConfig = persistent;
    }

    const whisperXRepair = repairWhisperXFfmpeg(
      path.join(this.paths.runtimeDir, "scriberr"),
    );
    this.logs
      .forService("desktop")
      .write(
        `[desktop] WhisperX FFmpeg repair: ${whisperXRepair.reason} (${whisperXRepair.linked} linked)`,
      );

    // Runtime V2's hot/lean CLIProxyAPI launch profile uses a data-root
    // executable. Restore the first-run preparation that the cutover omitted;
    // subscriptions remain optional, so an offline download never blocks the
    // rest of Breadboard from starting.
    if (persistent.cliproxyMode !== "disabled") {
      try {
        await prepareDevelopmentCliproxyRuntime(this.paths, (message) =>
          this.logs.forService("desktop").write(`[desktop] ${message}`),
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logs
          .forService("desktop")
          .write(`[desktop] CLIProxyAPI preparation failed: ${reason}`);
      }
    }
  }

  private migrationTargets() {
    return {
      databaseDir: this.paths.databaseDir,
      quartzContent: this.paths.quartzContent,
      backupsDir: this.paths.backupsDir,
      configDir: this.paths.configDir,
    };
  }

  private async startRuntime(): Promise<void> {
    if (this.quitting) return;
    const runtime = this.runtime;
    if (!runtime) {
      this.failRuntimeStartup("Runtime was not initialized.");
      return;
    }
    this.setStartupState({
      phase: "starting",
      message: "Starting local services",
      services: [],
    });
    try {
      const ready = await runtime.start();
      if (this.quitting || this.runtime !== runtime) return;
      this.runtimeDashboardUrl = ready.dashboardUrl;
      this.allowDashboardOrigin(ready.dashboardUrl);
      this.startVoiceCompanion();
      this.windows.tabs.setNewTabUrl(new URL("/terminal", ready.dashboardUrl).toString());
      this.windows.tabs.setAuthenticationUrl(ready.dashboardUrl);
      this.windows.tabs.setBrowserUrl(new URL(BROWSER_TAB_PATH, ready.dashboardUrl).toString());
      this.startRuntimeStatusPolling();
      await this.refreshRuntimeStatus(true);
    } catch (error) {
      if (this.quitting || this.runtime !== runtime) return;
      const reason = error instanceof Error ? error.message : String(error);
      this.logs
        .forService("desktop")
        .write(`[desktop] Runtime startup failed: ${reason}`);
      this.scheduleRuntimeRootRetry();
      this.failRuntimeStartup(reason);
    }
  }

  private retryRuntimeRoot(): Promise<boolean> {
    if (!this.runtime && !this.managedRuntimeEnabled) return Promise.resolve(false);
    this.clearScheduledRuntimeRootRetry();
    if (this.runtimeRestartInFlight) return this.runtimeRestartInFlight;
    const retry = this.retryRuntimeRootOnce();
    this.runtimeRestartInFlight = retry;
    const clearRetry = (ready: boolean) => {
      if (this.runtimeRestartInFlight === retry) {
        this.runtimeRestartInFlight = null;
      }
      if (!ready) this.scheduleRuntimeRootRetry();
    };
    // Observe both outcomes without creating the rejected promise that
    // `finally()` would return and leave detached from the IPC invocation.
    void retry.then(clearRetry, () => clearRetry(false));
    return retry;
  }

  private clearScheduledRuntimeRootRetry(): void {
    if (!this.runtimeRootRetryTimer) return;
    clearTimeout(this.runtimeRootRetryTimer);
    this.runtimeRootRetryTimer = null;
  }

  private clearRuntimeRootStabilityTimer(): void {
    if (!this.runtimeRootStabilityTimer) return;
    clearTimeout(this.runtimeRootStabilityTimer);
    this.runtimeRootStabilityTimer = null;
  }

  private scheduleRuntimeRootRetry(): void {
    if (
      this.quitting ||
      this.runtimeStopped ||
      this.runtimeRootRetryTimer ||
      this.runtimeRestartInFlight
    ) {
      return;
    }
    const attempt = this.runtimeRootRetryAttempt;
    const delayMs = runtimeRootAutoRetryDelayMs(attempt);
    this.runtimeRootRetryAttempt = attempt + 1;
    this.logs
      ?.forService("desktop")
      .write(
        `[desktop] scheduling Runtime recovery attempt ${attempt + 1} in ${delayMs}ms`,
      );
    this.runtimeRootRetryTimer = setTimeout(() => {
      this.runtimeRootRetryTimer = null;
      if (this.quitting || this.runtimeStopped) return;
      void this.retryRuntimeRoot();
    }, delayMs);
    this.runtimeRootRetryTimer.unref?.();
  }

  private armRuntimeRootStabilityReset(): void {
    // Healthy optional-service updates should neither postpone a successful
    // recovery nor start a new reset/log cycle on an already stable Runtime.
    if (!this.runtimeRootRetryAttempt || this.runtimeRootStabilityTimer) return;
    this.runtimeRootStabilityTimer = setTimeout(() => {
      this.runtimeRootStabilityTimer = null;
      if (this.quitting || this.runtime?.state !== "ready") return;
      this.runtimeRootRetryAttempt = 0;
      this.logs
        ?.forService("desktop")
        .write("[desktop] Runtime recovery is stable; retry backoff reset");
    }, RUNTIME_ROOT_STABILITY_WINDOW_MS);
    this.runtimeRootStabilityTimer.unref?.();
  }

  private async retryRuntimeRootOnce(): Promise<boolean> {
    if (this.quitting) return false;
    const previousRuntime = this.runtime;
    if (!previousRuntime) return this.managedRuntimeEnabled && this.startManagedRuntime();

    this.clearRuntimeRootStabilityTimer();
    this.stopRuntimeStatusPolling();
    const stopped = await previousRuntime.stop();
    if (this.quitting) return false;
    if (!stopped.exited) {
      this.failRuntimeStartup(
        "Waiting for the previous Runtime process to exit. Breadboard will retry automatically.",
      );
      return false;
    }

    if (this.runtimeDashboardUrl) {
      this.allowedOrigins.origins.delete(new URL(this.runtimeDashboardUrl).origin);
    }
    this.runtimeDashboardUrl = null;
    this.systemDictation?.stop();
    this.systemDictation = null;
    this.windows.tabs.setNewTabUrl(null);
    this.windows.tabs.setBrowserUrl(null);
    this.dashboardShown = false;
    this.lastRuntimeStatusSignature = null;
    return this.startManagedRuntime();
  }

  private async runStorageCompaction(): Promise<void> {
    if (this.quitting || this.runtimeRestartInFlight || this.sourceRepairActivator?.busy || this.runtime?.state !== "ready") return;
    const runtime = this.runtime;
    const work = (async () => {
      await runRequestedStorageCompaction({
        dataRoot: this.paths.dataRoot, appRoot: this.paths.appRoot, runtimeRoot: this.paths.runtimeRoot, binDir: this.paths.binDir,
        idle: () => !this.quitting && storageMaintenanceIdleSeconds() >= 120,
        quiesce: () => runtime.quiesceForRepair(),
        resume: () => runtime.resumeAfterRepairDeferral(),
        stop: async () => {
          this.clearRuntimeRootStabilityTimer(); this.stopRuntimeStatusPolling(); this.clearScheduledRuntimeRootRetry();
          return (await runtime.stop()).exited;
        },
        restart: async () => { if (!this.quitting) await this.retryRuntimeRootOnce(); },
      });
      return this.runtime?.state === "ready";
    })();
    this.runtimeRestartInFlight = work;
    this.storageCompactionInFlight = work;
    try { await work; }
    finally {
      this.storageCompactionInFlight = null;
      if (this.runtimeRestartInFlight === work) {
        this.runtimeRestartInFlight = null;
        if (this.runtime?.state !== "ready") this.scheduleRuntimeRootRetry();
      }
    }
  }

  private allowDashboardOrigin(dashboardUrl: string): void {
    this.allowedOrigins.origins.add(new URL(dashboardUrl).origin);
  }

  private runtimeServices(
    snapshot: RuntimeReadySnapshot | RuntimeStatusSnapshot,
  ): StartupState["services"] {
    return snapshot.services.map((status) => ({
      id: status.id,
      displayName: status.displayName,
      required: status.required,
      state: status.state,
      lastError: status.lastError,
      restarts: status.restarts,
      adopted: false,
    }));
  }

  private async applyRuntimeSnapshot(
    snapshot: RuntimeStatusSnapshot,
  ): Promise<void> {
    const runtime = this.runtime;
    const isCurrent = () => this.runtime === runtime && !this.quitting && (!runtime || runtime.state === "ready");
    const signature = JSON.stringify({
      acceptingWork: snapshot.acceptingWork,
      services: snapshot.services,
    });
    if (signature === this.lastRuntimeStatusSignature) return;
    this.crashReports?.scheduleServiceRefresh();
    const classification = classifyRuntimeStartup(snapshot.services);
    const services = this.runtimeServices(snapshot);
    if (classification.phase !== "ready" || !snapshot.acceptingWork) {
      this.clearRuntimeRootStabilityTimer();
    }
    if (classification.failure) {
      const failed = classification.failure;
      if (this.dashboardShown) {
        // A live session keeps its window. Under memory pressure a service can
        // be briefly failed or resource-blocked; swapping in the startup screen
        // tore down every tab and replayed the restore on recovery. Pages whose
        // server is away already show their own reconnect scene and reload.
        this.logs.forService("desktop").write(
          `[desktop] ${failed.displayName} unavailable (${failed.state}); keeping the open window while it recovers`,
        );
        this.lastRuntimeStatusSignature = signature;
        return;
      }
      this.dashboardShown = false;
      this.setStartupState({
        phase: "failed",
        message: classification.message,
        services,
        failure: {
          serviceId: failed.id,
          displayName: failed.displayName,
          reason: runtimeStartupFailureReason(failed),
          logTail: this.logs.forService("desktop").readTail(20),
        },
      });
      await this.windows.showStartupScreen();
      if (isCurrent()) this.lastRuntimeStatusSignature = signature;
      return;
    }

    if (classification.phase !== "ready" || !snapshot.acceptingWork) {
      this.setStartupState({
        phase: "starting",
        message:
          classification.phase === "ready"
            ? "Finishing local service recovery"
            : classification.message,
        services,
      });
      this.lastRuntimeStatusSignature = signature;
      return;
    }

    this.setStartupState({ phase: "ready", message: "Ready", services });
    this.armRuntimeRootStabilityReset();
    const dashboardUrl = this.runtimeDashboardUrl;
    if (!this.dashboardShown && dashboardUrl) {
      this.dashboardShown = true;
      try {
        await this.windows.showDashboard(
          dashboardUrl,
          new URL("/terminal", dashboardUrl).toString(),
        );
      } catch (error) {
        if (!isCurrent()) return;
        this.dashboardShown = false;
        this.lastRuntimeStatusSignature = null;
        throw error;
      }
    }
    if (isCurrent()) this.lastRuntimeStatusSignature = signature;
  }

  private startRuntimeStatusPolling(): void {
    if (this.runtimeStatusTimer) return;
    this.runtimeStatusTimer = setInterval(() => {
      void this.refreshRuntimeStatus().catch(() => {
        // Even a failure while publishing the error card is recoverable.
        try { this.logs?.forService("desktop").write("[desktop] Could not publish service status. Retrying."); }
        catch { /* The desktop log can already be closed. */ }
      });
    }, 2_000);
    this.runtimeStatusTimer.unref?.();
  }

  private stopRuntimeStatusPolling(): void {
    this.statusLoss = null;
    if (!this.runtimeStatusTimer) return;
    clearInterval(this.runtimeStatusTimer);
    this.runtimeStatusTimer = null;
  }

  private async refreshRuntimeStatus(initial = false): Promise<void> {
    const runtime = this.runtime;
    if (this.quitting || !runtime || runtime.state !== "ready" || this.runtimeStatusRefreshInFlight === runtime) return;
    this.runtimeStatusRefreshInFlight = runtime;
    let receivedStatus = false;
    try {
      const status = await runtime.status();
      receivedStatus = true;
      if (this.quitting || this.runtime !== runtime || runtime.state !== "ready") return;
      this.statusLoss = null;
      await this.applyRuntimeSnapshot(status);
      if (!initial && this.runtime === runtime && !this.quitting && !this.runtimeRestartInFlight) {
        await this.sourceRepairActivator?.tick();
      }
    } catch (error) {
      // The ready handshake can succeed even when the status listener stops
      // answering immediately afterward. Keep polling the same process, but
      // don't leave the user staring at an indefinite startup animation.
      if (!receivedStatus && !this.quitting && this.runtime === runtime && runtime.state === "ready") {
        this.clearRuntimeRootStabilityTimer();
        if (this.statusLoss?.runtime !== runtime) this.statusLoss = { runtime, failures: 0 };
        if (++this.statusLoss.failures === 3) {
          this.logs?.forService("desktop").write("[desktop] Local service status unavailable after three polls. Still retrying.");
          if (!this.dashboardShown) {
            this.failRuntimeStartup("Local services aren’t responding. Breadboard will keep checking. Choose Retry to restart them now.");
          }
        }
        if (this.runtimeRootRetryAttempt) this.lastRuntimeStatusSignature = null;
      }
      if (initial) this.logs.forService("desktop").write(
        `[desktop] Initial runtime status or dashboard display failed; retrying on the next poll: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (this.runtimeStatusRefreshInFlight === runtime) this.runtimeStatusRefreshInFlight = null;
    }
  }

  private failRuntimeStartup(reason: string): void {
    this.lastRuntimeStatusSignature = null;
    const snapshot = this.runtime?.snapshot() ?? null;
    this.setStartupState({
      phase: "failed",
      message: "Breadboard Runtime could not start",
      services: snapshot ? this.runtimeServices(snapshot) : [],
      failure: {
        serviceId: RUNTIME_ROOT_RETRY_ID,
        displayName: "Breadboard Runtime",
        reason,
        logTail: this.logs.forService("desktop").readTail(20),
      },
    });
  }

  private handleUnexpectedRuntimeExit(exit: {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }): void {
    if (this.quitting || this.runtimeStopped) return;
    this.scheduleRuntimeRootRetry();
    if (this.sourceRepairActivator) {
      try {
      const journal = readRepairJournal(this.paths.dataRoot);
      if (journal.phase === "probation" && journal.repairId) {
        writeRepairJournal(this.paths.dataRoot, { ...journal, phase: "rolling_back", active: journal.previous });
        updateSourceRepair(this.paths.dataRoot, journal.repairId, { stage: "rollback_requested", reason: "The provisional runtime exited unexpectedly." });
      }
      } catch (error) {
        this.logs.forService("desktop").write(`[source-repair] Could not persist runtime rollback: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.stopRuntimeStatusPolling();
    this.clearRuntimeRootStabilityTimer();
    this.lastRuntimeStatusSignature = null;
    const reason = exit.signal
      ? `Runtime stopped with signal ${exit.signal}.`
      : `Runtime stopped with exit code ${exit.code ?? "unknown"}.`;
    this.logs?.forService("desktop").write(`[desktop] ${reason}`);
    if (!this.windows) return;
    this.failRuntimeStartup(reason);
    this.dashboardShown = false;
    void this.windows.showStartupScreen().catch(error => {
      this.logs?.forService("desktop").write(
        `[desktop] Could not show the runtime recovery screen: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private setStartupState(state: StartupState): void {
    const productState = runtimeProductCopy(state);
    this.startupState = productState;
    this.windows.sendToRenderer(IPC_CHANNELS.startupState, productState);
  }

  private registerIpcHandlers(): void {
    ipcMain.handle(IPC_CHANNELS.getVersions, () => ({
      app: app.getVersion(),
      electron: process.versions.electron ?? "unknown",
    }));
    ipcMain.handle(IPC_CHANNELS.getStartupState, event => {
      this.crashReports?.noteCollectionReply(event.sender, "services", this.startupState.services.length);
      return this.startupState;
    });
    ipcMain.handle(
      IPC_CHANNELS.retryService,
      async (_event, serviceId: unknown) => {
        if (serviceId === "desktop" && this.startupState.failure?.serviceId === "desktop") {
          return this.startDesktop();
        }
        if (
          serviceId === RUNTIME_ROOT_RETRY_ID &&
          this.startupState.failure?.serviceId === RUNTIME_ROOT_RETRY_ID
        ) {
          return this.retryRuntimeRoot();
        }
        const runtime = this.runtime;
        const log = (message: string) =>
          this.logs?.forService("desktop").write(`[desktop] service retry ${String(serviceId).slice(0, 64)}: ${message}`);
        if (typeof serviceId !== "string" || !runtime || runtime.state !== "ready") {
          log("refused: Runtime is not ready");
          return false;
        }
        // Judge against a fresh status, not the 2 s poll cache: a service that
        // failed moments ago must be retryable from the Retry it was offered.
        const snapshot = await runtime.status().catch(() => runtime.snapshot());
        if (this.quitting || this.runtime !== runtime || runtime.state !== "ready") return false;
        const current = snapshot?.services.find((status) => status.id === serviceId);
        if (
          !snapshot || !current ||
          !["failed", "resource-blocked", "installation-unavailable"].includes(current.state)
        ) {
          log(`refused: service state is ${current?.state ?? "unknown"}`);
          return false;
        }
        this.lastRuntimeStatusSignature = null;
        this.setStartupState({
          phase: "starting",
          message: "Retrying",
          services: this.runtimeServices(snapshot),
        });
        let accepted: boolean;
        try {
          accepted = (await runtime.retryService(serviceId)).accepted;
        } catch (error) {
          log(`failed: ${error instanceof Error ? error.message : String(error)}`);
          await this.refreshRuntimeStatus();
          return false;
        }
        log(accepted ? "accepted" : "not accepted by Runtime");
        // The retry already happened; a failed window refresh must not report it as refused.
        await this.refreshRuntimeStatus();
        return accepted;
      },
    );
    ipcMain.handle(IPC_CHANNELS.openLogs, async () => {
      await shell.openPath(this.logs.directory);
    });
    ipcMain.handle(IPC_CHANNELS.openCrashReports, (event) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
          !this.windowForSender(event.sender) || !this.runtimeDashboardUrl ||
          new URL(event.senderFrame.url).origin !== new URL(this.runtimeDashboardUrl).origin) return false;
      return this.openCrashReports();
    });
    ipcMain.handle(IPC_CHANNELS.copyDiagnostics, () => {
      clipboard.writeText(
        JSON.stringify(runtimeProductCopy(this.diagnosticsReport()), null, 2),
      );
    });
    ipcMain.handle(IPC_CHANNELS.exportDiagnostics, async (event) => {
      const window = this.windowForSender(event.sender);
      if (!window || window.isDestroyed()) return null;
      const stamp = new Date().toISOString().slice(0, 19).replace(/:/gu, "-");
      const result = await dialog.showSaveDialog(window, {
        title: "Save Breadboard diagnostics including private crash dumps",
        defaultPath: path.join(app.getPath("downloads"), `Breadboard-diagnostics-${stamp}.zip`),
        filters: [{ name: "Zip archive", extensions: ["zip"] }],
      });
      if (result.canceled || !result.filePath) return null;
      await this.crashReports?.refresh();
      const bundle = await writeDiagnosticBundle({
        destination: result.filePath,
        report: runtimeProductCopy(this.diagnosticsReport()),
        logsDir: this.logs.directory,
        crashDumpsDir: app.getPath("crashDumps"),
      });
      this.logs.forService("desktop").write(`[desktop] diagnostic bundle written: ${bundle.path} (${bundle.files} files)`);
      return bundle.path;
    });
    ipcMain.handle(IPC_CHANNELS.quit, (event) => {
      // Browser tabs are created with the product preload, so every page the
      // in-app browser loads can invoke this - including the hidden
      // chatgpt.com page the openaiweb provider drives. Without this check a
      // web page can end the process and every job running inside it, and the
      // log shows only an unattributed clean shutdown (2026-09-22 06:43: a
      // seven-hour telecom-1 Learn run died exactly this way). Quitting is the
      // product's own decision, never a loaded page's.
      if (this.refuseProcessEndFromPage(event.sender, "quit")) return;
      app.quit();
    });
    ipcMain.handle(IPC_CHANNELS.restartApp, (event) => {
      // Same hazard: a restart ends the current process too.
      if (this.refuseProcessEndFromPage(event.sender, "restart")) return false;
      const window = this.windowForSender(event.sender);
      if (!window || window.isDestroyed()) return false;
      return this.restartApplication();
    });
    ipcMain.handle(IPC_CHANNELS.startupContinue, () => {
      this.windows.markStartupContinued();
    });
    ipcMain.handle(IPC_CHANNELS.startupAwaitDashboard, async () => {
      await this.windows.waitForDashboardPaint();
    });
    ipcMain.handle(IPC_CHANNELS.pickFolder, async () => {
      const window = this.windows.window;
      if (!window) return null;
      const result = await dialog.showOpenDialog(window, {
        title: "Choose a folder to grant access to",
        properties: ["openDirectory", "dontAddToRecent"],
      });
      const selected = result.filePaths[0];
      if (result.canceled || !selected) return null;
      try {
        // Canonicalize (resolves junctions/symlinks) so the grant stored by
        // Breadboard's filesystem-grant flow matches the real location.
        return fs.realpathSync(path.resolve(selected));
      } catch {
        return null;
      }
    });
    ipcMain.handle(IPC_CHANNELS.openMicrophoneSettings, async (event) => {
      const window = this.windowForSender(event.sender);
      if (!window || window.isDestroyed()) return false;
      return openMicrophoneSettings();
    });
    ipcMain.handle(IPC_CHANNELS.allowThemeLocation, (event) => {
      const window = this.windowForSender(event.sender);
      if (!window || window.isDestroyed()) return false;
      const webContentsId = event.sender.id;
      if (allowThemeLocationFor(webContentsId)) {
        event.sender.once("destroyed", () => {
          revokeThemeLocationFor(webContentsId);
        });
      }
      return true;
    });
    ipcMain.handle(IPC_CHANNELS.getThemeState, (event) => {
      const window = this.windowForSender(event.sender);
      if (!window || window.isDestroyed()) return null;
      return readLaunchThemeState(this.paths.configDir);
    });
    ipcMain.handle(
      IPC_CHANNELS.setTheme,
      (event, surface: unknown, schedule: unknown) => {
        if (!isWindowSurface(surface)) return false;
        const window = this.windowForSender(event.sender);
        if (!window || window.isDestroyed()) return false;
        window.setBackgroundColor(backgroundColorForSurface(surface));
        if (process.platform === "win32") {
          window.setTitleBarOverlay(titleBarForSurface(surface));
        }
        // Windows forgets an overlay's colours whenever it rebuilds the frame, so
        // the manager keeps what this window asked for and states it again.
        this.windows.rememberWindowSurface(window, surface);
        if (surface === "light" || surface === "dark") {
          this.windows.rememberTheme(surface);
          try {
            // The dashboard says how it chose the theme, so the next launch can
            // open on the right side of sunrise. A malformed schedule is treated
            // as none: the chrome still follows the page.
            writeLastWindowTheme(
              this.paths.configDir,
              surface,
              isWindowThemeSchedule(schedule) ? schedule : undefined,
            );
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.logs
              .forService("desktop")
              .write(`[desktop] could not persist window theme: ${reason}`);
          }
        }
        return true;
      },
    );
    // Asked by two renderers that never meet: the startup screen, which plays
    // the chime, and the Profile page, which is where it is switched off.
    // The floating recording controller for a teaching session. The shell opens
    // it on a Breadboard route of its own; the session id is validated here
    // because it becomes part of a URL, and a renderer is not trusted to have
    // kept it to the shape the route expects.
    ipcMain.handle(IPC_CHANNELS.openTeachController, (_event, sessionId: unknown) => {
      if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) return false;
      const dashboardUrl = this.runtimeDashboardUrl;
      if (!dashboardUrl) return false;
      const target = new URL("/workflows/teach-controller", dashboardUrl);
      target.searchParams.set("session", sessionId);
      return this.windows.openTeachControllerWindow(target.toString()) !== null;
    });
    ipcMain.handle(IPC_CHANNELS.closeTeachController, () =>
      this.windows.closeTeachControllerWindow(),
    );
    ipcMain.handle(IPC_CHANNELS.getStartupSound, () =>
      readStartupSoundEnabled(this.paths.configDir),
    );
    ipcMain.handle(IPC_CHANNELS.claimStartupSound, (event) => {
      if (event.senderFrame !== event.sender.mainFrame) return false;
      return this.windows.claimStartupSound(event.sender.id);
    });
    ipcMain.handle(IPC_CHANNELS.setStartupSound, (_event, enabled: unknown) => {
      if (typeof enabled !== "boolean") return false;
      try {
        writeStartupSoundEnabled(this.paths.configDir, enabled);
        return true;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logs
          .forService("desktop")
          .write(
            `[desktop] could not persist the startup sound preference: ${reason}`,
          );
        // The switch puts itself back on a false: a preference that silently
        // failed to save would come back on at the next launch anyway.
        return false;
      }
    });
    // Location consent is installation-scoped. Unlike coordinates, this bit
    // has to outlive the dashboard's changing loopback origin.
    ipcMain.handle(IPC_CHANNELS.getCurrentLocationPreference, () =>
      readCurrentLocationPreference(this.paths.configDir),
    );
    ipcMain.handle(
      IPC_CHANNELS.setCurrentLocationPreference,
      (_event, enabled: unknown) => {
        if (typeof enabled !== "boolean") return false;
        try {
          writeCurrentLocationPreference(this.paths.configDir, enabled);
          return true;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.logs
            .forService("desktop")
            .write(
              `[desktop] could not persist the current location preference: ${reason}`,
            );
          return false;
        }
      },
    );
    // Browser navigation: the tabs along a window's caption strip. Every page
    // may only act on the tabs of the window it is itself a tab of; the
    // manager resolves that from the sender and refuses anyone else.
    ipcMain.handle(IPC_CHANNELS.getTabsState, event => {
      const state = this.windows.tabs.stateFor(event.sender);
      this.crashReports?.noteCollectionReply(event.sender, "tabs", state.tabs.length);
      return state;
    });
    ipcMain.handle(IPC_CHANNELS.getBrowserTerminalAccess, (event) =>
      event.senderFrame === event.sender.mainFrame
        ? this.windows.tabs.browserTerminalAccess(event.sender) : null,
    );
    ipcMain.handle(IPC_CHANNELS.captureWorkspaceView, (event) => {
      if (!this.runtimeDashboardUrl || !event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
          new URL(event.senderFrame.url).origin !== new URL(this.runtimeDashboardUrl).origin) return null;
      return this.windows.tabs.captureWorkspaceView(event.sender);
    });
    ipcMain.handle(IPC_CHANNELS.spotifyRequest, async (event, request: unknown) => {
      if (!this.runtimeDashboardUrl || event.senderFrame !== event.sender.mainFrame ||
          !this.windowForSender(event.sender) ||
          new URL(event.senderFrame.url).origin !== new URL(this.runtimeDashboardUrl).origin) {
        throw new Error("Spotify controls are only available in Breadboard.");
      }
      const sender = event.sender;
      const origin = new URL(this.runtimeDashboardUrl).origin;
      let entry = this.spotifyViews.get(sender.id);
      if (entry && entry.origin !== origin) {
        void entry.client.dispose();
        this.spotifyViews.delete(sender.id);
        entry = undefined;
      }
      if (!entry) {
        const session = sender.session;
        const client = new SpotifyViewLeases(async request => {
          // Cleanup can release an old hold after navigation, but a stale tab
          // can never keep renewing across sign-out or a Runtime replacement.
          if (request.method !== "DELETE" && (this.quitting || sender.isDestroyed() ||
              this.runtimeDashboardUrl === null || new URL(this.runtimeDashboardUrl).origin !== origin ||
              new URL(sender.getURL()).origin !== origin)) {
            return {status:401,body:JSON.stringify({message:"The Spotify player view is closed."})};
          }
          return sendSpotifyRequest({dashboardUrl:origin,request,readCookies:url=>session.cookies.get({url})});
        });
        entry = {origin,client};
        this.spotifyViews.set(sender.id,entry);
        const clear = () => {
          if (this.spotifyViews.get(sender.id)?.client === client) this.spotifyViews.delete(sender.id);
          sender.removeListener("did-start-navigation", navigated);
          sender.removeListener("destroyed", clear);
          void client.dispose();
        };
        const navigated = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => {
          if (mainFrame && !inPlace) clear();
        };
        sender.on("did-start-navigation",navigated);
        sender.once("destroyed",clear);
      }
      const response = await entry.client.request(request);
      const held = request as { resource?: unknown; method?: unknown };
      if (held.resource === "engine" && held.method === "POST" && response.status < 300) this.holdSpotifyForApp(origin, sender.session);
      return response;
    });
    registerTextHighlightHandler(ipcMain, {
      ownsSender: sender => Boolean(this.windowForSender(sender)),
      dashboardUrl: () => this.runtimeDashboardUrl,
    });
    registerTerminalDataHandlers(ipcMain, {
      ownsSender: sender => Boolean(this.windowForSender(sender)),
      dashboardUrl: () => this.runtimeDashboardUrl,
    });
    ipcMain.handle(IPC_CHANNELS.tabsCommand, (event, command: unknown) => {
      if (!isTabsCommand(command)) return false;
      if (command.type === "open-local-document" || command.type === "local-document-ready") {
        if (event.senderFrame !== event.sender.mainFrame || !this.runtimeDashboardUrl ||
            new URL(event.senderFrame.url).origin !== new URL(this.runtimeDashboardUrl).origin) return false;
      }
      if (command.type === 'voice-open') {
        if (event.senderFrame !== event.sender.mainFrame || !this.windows.tabs.stateFor(event.sender)?.selfId) return false;
        const url = event.sender.getURL();
        if (!this.runtimeDashboardUrl || new URL(url).origin !== new URL(this.runtimeDashboardUrl).origin) return false;
        this.startVoiceCompanion();
        return this.voiceCompanion?.launch(command.conversationKey).catch(() => false) ?? false;
      }
      if ((command.type === 'voice-overlay' || command.type === 'auth-sync') && event.senderFrame !== event.sender.mainFrame) return false;
      return this.windows.tabs.handleCommand(event.sender, command);
    });
    ipcMain.handle(IPC_CHANNELS.getBrowserNavigation, () => this.windows.tabs.isEnabled);
    ipcMain.handle(IPC_CHANNELS.getBrowserSignIns, (event) => {
      if (event.senderFrame !== event.sender.mainFrame || !this.windowForSender(event.sender) ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url)) {
        throw new Error("Browser sign-ins are only available in Breadboard.");
      }
      return this.windows.tabs.browserSignIns();
    });
    ipcMain.handle(IPC_CHANNELS.openBrowserSignIn, (event, url: unknown) => {
      if (event.senderFrame !== event.sender.mainFrame || !this.windowForSender(event.sender) ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url)) return false;
      return this.windows.tabs.openBrowserSignIn(event.sender, url);
    });
    ipcMain.handle(IPC_CHANNELS.chatgptWebTab, (event, request: unknown) => {
      // A Breadboard page relaying ChatMock: only the product origin, only a
      // main frame, and only a well-formed request reach the tab manager.
      if (event.senderFrame !== event.sender.mainFrame || !this.windowForSender(event.sender) ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url)) {
        return { ok: false, error: "only a Breadboard page may ask for the ChatGPT tab" };
      }
      if (!isChatgptWebTabRequest(request)) return { ok: false, error: "invalid request" };
      return this.windows.tabs.openChatgptWebTab({
        foreground: request.foreground,
        reset: request.reset === true,
        lane: request.lane,
        microphone: request.microphone,
        close: request.close === true,
        cdpPort: this.browserAgentDebuggingPort,
      });
    });
    ipcMain.handle(IPC_CHANNELS.resetBrowserSignIns, (event) => {
      if (event.senderFrame !== event.sender.mainFrame || !this.windowForSender(event.sender) ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url)) return false;
      return this.windows.tabs.resetBrowserSignIns();
    });
    ipcMain.handle(IPC_CHANNELS.setBrowserNavigation, (_event, enabled: unknown) => {
      if (typeof enabled !== "boolean") return false;
      try {
        writeBrowserNavigationEnabled(this.paths.configDir, enabled);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logs
          .forService("desktop")
          .write(`[desktop] could not persist the browser navigation preference: ${reason}`);
        return false;
      }
      // Applied only once written down: a switch that took effect now and
      // came back the other way at the next launch would be lying.
      this.windows.tabs.setEnabled(enabled);
      return true;
    });
    ipcMain.handle(IPC_CHANNELS.getBrowserBookmarks, (event, ownerKey: unknown) => {
      if (!isBrowserBookmarkOwnerKey(ownerKey)) return null;
      const items = readBrowserBookmarks(this.paths.configDir, ownerKey);
      if (items) this.crashReports?.noteCollectionReply(event.sender, "bookmarks", items.length);
      return items;
    });
    ipcMain.handle(
      IPC_CHANNELS.setBrowserBookmarks,
      (_event, ownerKey: unknown, bookmarks: unknown) => {
        if (!isBrowserBookmarkOwnerKey(ownerKey) || !isBrowserBookmarks(bookmarks)) return false;
        try {
          const previous = writeBrowserBookmarks(this.paths.configDir, ownerKey, bookmarks);
          this.windows.tabs.browserBookmarksChanged(ownerKey, previous, bookmarks);
          return true;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.logs
            .forService("desktop")
            .write(`[desktop] could not persist browser bookmarks: ${reason}`);
          return false;
        }
      },
    );
    ipcMain.handle(IPC_CHANNELS.getBrowserShortcuts, (_event, ownerKey: unknown) => {
      if (!isBrowserBookmarkOwnerKey(ownerKey)) return null;
      return readBrowserShortcuts(this.paths.configDir, ownerKey);
    });
    ipcMain.handle(IPC_CHANNELS.setBrowserShortcuts, (_event, ownerKey: unknown, shortcuts: unknown) => {
      if (!isBrowserBookmarkOwnerKey(ownerKey) || !isBrowserBookmarks(shortcuts) || shortcuts.length > 8) return false;
      try {
        writeBrowserShortcuts(this.paths.configDir, ownerKey, shortcuts);
        return true;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logs.forService("desktop").write(`[desktop] could not persist browser shortcuts: ${reason}`);
        return false;
      }
    });
    ipcMain.handle(IPC_CHANNELS.getBrowserRecentSearches, (_event, ownerKey: unknown) => {
      if (!isBrowserBookmarkOwnerKey(ownerKey)) return null;
      return readBrowserRecentSearches(this.paths.configDir, ownerKey);
    });
    ipcMain.handle(IPC_CHANNELS.getBrowserHistory, (event, scope?: unknown) => {
      if (!this.windowForSender(event.sender) || !event.senderFrame ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url)) {
        throw new Error("History is only available in Breadboard.");
      }
      const result = this.windows.tabs.browserHistory.snapshot(scope === "suggestions" ? scope : undefined);
      this.crashReports?.noteCollectionReply(event.sender, scope === "suggestions" ? "history-suggestions" : "history", result.items.length);
      return result;
    });
    ipcMain.handle(IPC_CHANNELS.browserHistoryCommand, (event, command: unknown) => {
      if (!this.windowForSender(event.sender) || !event.senderFrame ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url) || !isBrowserHistoryCommand(command)) return false;
      const done = this.windows.tabs.browserHistory.command(command);
      // What was recorded about reading those pages goes with the history.
      if (done && (command.type === "clear" || command.type === "remove")) {
        void this.windows.tabs.webReading?.forget(event.sender, new URL(event.senderFrame.url).origin,
          command.type === "remove" ? command.url : null);
      }
      return done;
    });
    ipcMain.handle(IPC_CHANNELS.setBrowserRecentSearches, (event, ownerKey: unknown, searches: unknown) => {
      if (this.windows.tabs.isPrivateBrowser(event.sender)) return false;
      if (!isBrowserBookmarkOwnerKey(ownerKey) || !isBrowserRecentSearches(searches)) return false;
      try {
        writeBrowserRecentSearches(this.paths.configDir, ownerKey, searches);
        return true;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.logs.forService("desktop").write(`[desktop] could not persist browser recent searches: ${reason}`);
        return false;
      }
    });
    ipcMain.handle(IPC_CHANNELS.getBrowserDownloads, (event, view?: unknown) => {
      if (!this.windowForSender(event.sender) || !event.senderFrame ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url)) {
        throw new Error("Downloads are only available in Breadboard.");
      }
      const result = this.browserDownloads.snapshot(view === "toolbar" || view === "popover" ? view : undefined);
      if (!result.activity) this.crashReports?.noteCollectionReply(event.sender, "downloads", result.items.length);
      return result;
    });
    const trustedSettingsSender = (event: IpcMainInvokeEvent) => {
      try {
        return Boolean(this.windowForSender(event.sender) && this.runtimeDashboardUrl &&
          event.senderFrame === event.sender.mainFrame && event.senderFrame &&
          new URL(event.senderFrame.url).origin === new URL(this.runtimeDashboardUrl).origin);
      } catch { return false; }
    };
    registerMemorySaverHandlers(ipcMain, this.memorySaver, trustedSettingsSender);
    registerDownloadSettingsHandlers(ipcMain, {
      settings: this.downloadSettings,
      trusted: trustedSettingsSender,
      chooseDirectory: async (event, current) => {
        const result = await dialog.showOpenDialog(this.windowForSender(event.sender)!, {
          title: "Download folder", defaultPath: current, properties: ["openDirectory", "createDirectory"],
        });
        return result.canceled ? null : result.filePaths[0] ?? null;
      },
    });
    registerPdfDownloadHandler(ipcMain, {
      ownsSender: (sender) => Boolean(this.windowForSender(sender)),
      dashboardUrl: () => this.runtimeDashboardUrl,
      downloadsDirectory: () => this.downloadSettings.read().directory,
      askWhereToSave: () => this.downloadSettings.read().askWhereToSave,
      chooseSavePath: async (sender, defaultPath) => {
        const result = await dialog.showSaveDialog(this.windowForSender(sender)!, {
          title: "Save PDF", defaultPath, filters: [{ name: "PDF document", extensions: ["pdf"] }],
        });
        return result.canceled ? null : result.filePath ?? null;
      },
      onSaved: (savePath, sourceUrl) => this.browserDownloads.recordSavedPdf(savePath, sourceUrl),
      log: (line) => this.logs.forService("desktop").write(line),
    });
    ipcMain.handle(IPC_CHANNELS.browserDownloadCommand, (event, command: unknown) => {
      if (!this.windowForSender(event.sender) || !event.senderFrame ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url) || !isBrowserDownloadCommand(command)) {
        return { ok: false, error: "Invalid download action." };
      }
      return this.browserDownloads.command(command, file => this.windows.tabs.openDownloadedPdf(event.sender, file));
    });
    ipcMain.handle(IPC_CHANNELS.codeDock, (event, action: unknown) => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
          !isCodeDockPage(event.senderFrame.url, this.runtimeDashboardUrl) || !isCodeDockAction(action)) throw new Error("Invalid Code request.");
      return this.windows.tabs.codeDockRequest(event.sender, action);
    });
    ipcMain.handle(IPC_CHANNELS.gestureControl, (event, action: unknown, settings: unknown) => {
      if (!this.windowForSender(event.sender) || !event.senderFrame ||
          event.senderFrame !== event.sender.mainFrame ||
          !isGestureControlPage(event.senderFrame.url, this.runtimeDashboardUrl) ||
          !isGestureControlAction(action)) throw new Error("Invalid gesture control request.");
      this.gestureController ??= new GestureController({ appRoot: this.paths.appRoot,
        log: line => this.logs.forService("desktop").write(line) });
      return this.gestureController.request(action, settings);
    });
    ipcMain.handle(IPC_CHANNELS.openLocalPath, async (event, request: unknown) => {
      if (!this.windowForSender(event.sender) || !event.senderFrame ||
          !isNavigationAllowed(this.allowedOrigins, event.senderFrame.url) ||
          !isOpenLocalPathRequest(request)) {
        return { ok: false, code: "invalid_path", error: "Invalid open request." };
      }
      const result = await openLocalPath(request, {
        openPath: (target) => shell.openPath(target),
        showItemInFolder: (target) => shell.showItemInFolder(target),
      });
      this.logs
        .forService("desktop")
        .write(`[desktop] open local path ${result.ok ? result.opened : `refused: ${result.code}`}`);
      return result;
    });
  }

  private startVoiceCompanion() {
    if (process.platform === 'win32') {
      this.systemDictation ??= new SystemDictation({ dashboardUrl: () => this.runtimeDashboardUrl,
        allowed: this.allowedOrigins, log: line => this.logs.forService('desktop').write(line) });
      void this.systemDictation.start().catch(error => this.logs.forService('desktop').write(`[dictation] ${String(error)}`));
    }
    this.voiceCompanion ??= new VoiceCompanion({ dashboardUrl: () => this.runtimeDashboardUrl, allowed: this.allowedOrigins,
      prepareCapture: contents => this.windows.tabs.prepareBreadboardUseInput(contents),
      contextTargets: window => this.windows.tabs.voiceContextTargets(window) });
    this.windows.tabs.onVoiceNotification = notice => this.voiceCompanion?.notify(notice);
    void this.voiceCompanion.start().catch(error => this.logs.forService('desktop').write(`[voice] ${String(error)}`));
  }

  /**
   * The window a request came from. A window's own page is found by Electron;
   * a page inside one of the window's tabs is known only to the tab manager.
   */
  /**
   * Refuse a process-ending request that came from a loaded page, and say so
   * in the log so the next one is attributable rather than an unexplained
   * clean shutdown.
   */
  private refuseProcessEndFromPage(sender: Electron.WebContents, action: string): boolean {
    if (!this.windows.tabs.isTabPageContents(sender)) return false;
    try {
      const url = sender.getURL();
      this.logs?.forService("desktop").write(
        `[desktop] refused ${action} requested by page content: ${url || "(no url)"}`,
      );
    } catch {
      // Diagnostics must never turn a refusal into a crash.
    }
    return true;
  }

  /** Page holds die with their tab. This one keeps the player and its Spotify
   * device alive for the app session, so closing Terminal never stops audio.
   * Sign-out, disconnecting Spotify or a Runtime replacement end it; the next
   * page that connects starts a new one. */
  private holdSpotifyForApp(origin: string, session: Electron.Session): void {
    if (this.spotifyAppHold?.origin !== origin) {
      void this.spotifyAppHold?.client.dispose();
      this.spotifyAppHold = {
        origin,
        viewId: randomUUID(),
        client: new SpotifyViewLeases(async request => {
          if (request.method !== "DELETE" && (this.quitting || this.runtimeDashboardUrl === null ||
              new URL(this.runtimeDashboardUrl).origin !== origin)) {
            return { status: 401, body: JSON.stringify({ message: "The Spotify player is closed." }) };
          }
          return sendSpotifyRequest({ dashboardUrl: origin, request, readCookies: url => session.cookies.get({ url }) });
        }),
      };
    }
    this.spotifyAppHold.client.ensureHold(this.spotifyAppHold.viewId);
  }

  private windowForSender(sender: Electron.WebContents): BrowserWindow | null {
    return BrowserWindow.fromWebContents(sender) ?? this.windows.tabs.windowFor(sender);
  }

  private async openCrashReports(): Promise<boolean> {
    try {
      await this.crashReports?.refresh();
      const directory = this.crashReports?.directory;
      if (!directory || !fs.lstatSync(directory).isDirectory()) return false;
      return await shell.openPath(directory) === "";
    } catch { return false; }
  }

  /** The redacted state behind "Copy diagnostics" and the diagnostic bundle. */
  private diagnosticsReport() {
    return {
      dashboardCrashHistory: readDashboardCrashHistory(this.logs.directory),
      recentCrashReports: this.crashReports?.recent() ?? [],
      app: app.getVersion(),
      electron: process.versions.electron,
      mode: this.paths.mode,
      config: redactedPersistentConfigSummary(this.persistentConfig),
      runtime: this.runtime?.snapshot() ?? null,
      services: this.runtime?.snapshot()?.services ?? [],
      failure: this.startupState.failure ?? null,
    };
  }

  /** Development compiles changes before closing the current application. */
  private restartApplication(): Promise<boolean> {
    if (this.appRestartInFlight) return this.appRestartInFlight;
    if (this.quitting || this.runtimeStopped) return Promise.resolve(false);

    const attempt = (async () => {
      if (this.paths.mode === "dev") {
        const launchMode = runtimeLaunchMode(this.paths.mode);
        const rebuilt = await rebuildDevelopmentInstallation({
          repoRoot: repoRootFromModuleDir(this.moduleDir),
          dashboardMode: launchMode === "lean" ? "lean" : "hot",
          writeLog: (line) =>
            this.logs.forService("desktop").write(`[desktop restart] ${line}`),
        });
        if (!rebuilt) {
          this.logs
            .forService("desktop")
            .write("[desktop restart] rebuild failed; keeping Breadboard open");
          return false;
        }
      }

      if (this.quitting || this.runtimeStopped) return false;
      // Electron remembers relaunch() until the process exits, even after a
      // cancelled quit. Only schedule it once this particular drain succeeds.
      this.relaunchAfterDrain = this.memorySaver.launchArgs();
      app.quit();
      return this.quitting;
    })().catch((error) => {
      const reason = error instanceof Error ? error.message : String(error);
      this.logs
        .forService("desktop")
        .write(`[desktop restart] could not prepare relaunch: ${reason}`);
      return false;
    });

    this.appRestartInFlight = attempt.finally(() => {
      // `before-quit` flips this synchronously. Keep the completed promise in
      // that path so a second tab cannot schedule another relaunch while the
      // Runtime is still draining.
      if (!this.quitting) {
        this.relaunchAfterDrain = null;
        this.appRestartInFlight = null;
      }
    });
    return this.appRestartInFlight;
  }

  private installApplicationMenu(): void {
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: "&Breadboard",
        submenu: [
          {
            label: "Reload page",
            accelerator: "CmdOrCtrl+R",
            // Reloads renderer content only; backend services are untouched.
            click: () => this.windows.reload(),
          },
          { type: "separator" },
          {
            label: "Open logs folder",
            click: () => void shell.openPath(this.logs.directory),
          },
          {
            label: "Open data folder",
            click: () => void shell.openPath(this.paths.dataRoot),
          },
          {
            label: "Add website password…",
            click: (_item, focusedWindow) => {
              const window = focusedWindow ?? this.windows.window;
              if (window instanceof BrowserWindow && !window.isDestroyed()) {
                void this.windows.tabs.addSavedBrowserPassword(window.webContents);
              }
            },
          },
          {
            label: "Disconnect coding agents",
            click: () => this.breadboardUse?.disconnectCodingAgents(),
          },
          { type: "separator" },
          { role: "quit", label: "Quit Breadboard" },
        ],
      },
      {
        label: "&View",
        submenu: [
          { role: "zoomIn" },
          { role: "zoomOut" },
          { role: "resetZoom" },
          { type: "separator" },
          {
            label: "Toggle full screen",
            accelerator: "CmdOrCtrl+Shift+F",
            click: (_menuItem, focusedWindow) => {
              const window = focusedWindow ?? this.windows.window;
              if (!window || window.isDestroyed()) return;
              window.setFullScreen(!window.isFullScreen());
            },
          },
          ...(this.paths.mode === "dev"
            ? ([
                { role: "toggleDevTools" },
              ] as Electron.MenuItemConstructorOptions[])
            : []),
        ],
      },
      {
        label: "&Help",
        submenu: [
          {
            label: "Open crash reports folder",
            click: () => void this.openCrashReports(),
          },
          {
            label: `Breadboard ${app.getVersion()} (local, offline-first)`,
            enabled: false,
          },
          {
            label: "Service status (diagnostics to clipboard)",
            click: () => {
              clipboard.writeText(
                JSON.stringify(
                  {
                    app: app.getVersion(),
                    services: this.runtime?.snapshot()?.services ?? [],
                  },
                  null,
                  2,
                ),
              );
            },
          },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  /** Closing Breadboard stops the runtime, and with it any Learn run, which
   * then rolls back and has to start over. Ask first. */
  private confirmQuitDuringLearn(window?: BrowserWindow): boolean {
    if (this.learnQuitConfirmed || this.quitting) return true;
    const gardens = activeLearnGardens(this.paths.dataRoot);
    if (gardens.length === 0) return true;
    const options = {
      type: "warning" as const,
      buttons: ["Keep Breadboard open", "Quit and stop Learn"],
      defaultId: 0,
      cancelId: 0,
      title: "Learn is still running",
      message: `Learn is building ${gardens.join(", ")}.`,
      detail: "Quitting stops the run. Its changes are rolled back and it has to start over.",
    };
    const choice = window && !window.isDestroyed()
      ? dialog.showMessageBoxSync(window, options)
      : dialog.showMessageBoxSync(options);
    this.logs?.forService("desktop").write(
      `[desktop] quit during Learn (${gardens.join(", ")}): ${choice === 1 ? "confirmed" : "declined"}`,
    );
    if (choice !== 1) return false;
    this.learnQuitConfirmed = true;
    return true;
  }

  private requestMainWindowClose(): boolean {
    if (this.runtimeStopped) return false;
    if (!this.quitting) setImmediate(() => {
      if (!this.quitting && !this.runtimeStopped) app.quit();
    });
    // Keep the Windows accessibility provider's parent HWND alive while the
    // embedded editor, native helpers and runtime are being released.
    return process.platform === "win32";
  }

  private registerExitGuards(): void {
    app.on("before-quit", (event) => {
      if (this.runtimeStopped) return;
      event.preventDefault();
      if (this.quitting) return;
      const relaunch = this.relaunchAfterDrain;
      this.relaunchAfterDrain = null;
      try {
        if (!this.confirmQuitDuringLearn(this.windows?.window ?? undefined)) return;
      } catch (error) {
        this.quitStep("report quit error", () => dialog.showErrorBox("Breadboard could not close safely", String(error)));
        return;
      }
      this.quitting = true;
      this.clearScheduledRuntimeRootRetry();
      this.clearRuntimeRootStabilityTimer();
      void this.prepareDesktopExit(relaunch).then(
        () => this.finishDesktopExit(),
        error => this.resumeAfterFailedQuit(error),
      );
    });
    app.on("window-all-closed", () => {
      if (this.quitting || this.runtimeStopped || !this.windows) return;
      if (this.windows.consumeMainWindowCloseRequest()) {
        app.quit();
        return;
      }

      // `window-all-closed` is not proof that the person closed Breadboard.
      // Chromium can lose the native window when its renderer/GPU process is
      // torn down under memory pressure. Keep the supervised services alive
      // and create a fresh shell around the same dashboard in that case.
      this.logs
        ?.forService("desktop")
        .write(
          "[desktop] all windows disappeared unexpectedly; reopening the dashboard",
        );
      const reopen = this.runtimeDashboardUrl
        ? this.windows.showDashboard(
            this.runtimeDashboardUrl,
            new URL("/terminal", this.runtimeDashboardUrl).toString(),
          )
        : this.windows.showStartupScreen();
      void reopen.catch((error) => {
        this.logs
          ?.forService("desktop")
          .write(
            `[desktop] dashboard window reopen failed: ${error instanceof Error ? error.message : String(error)}`,
          );
      });
    });
  }

  // Fatal failures can precede the first window or a usable log directory.
  // Save exactly one report synchronously before releasing the Runtime tree.
  private registerFatalExitGuards(): void {
    process.on("uncaughtExceptionMonitor", (error, origin) => {
      const { report, diagnostic } = desktopFailure(error);
      try { this.crashReports?.record({ process: "desktop", reason: origin, pid: process.pid, ...report }); }
      catch { /* Still try the ordinary desktop log. */ }
      try {
        this.logs?.forService("desktop").write(`[desktop] main process exception: origin=${origin} pid=${process.pid} uptimeSeconds=${Math.round(process.uptime())} rssBytes=${process.memoryUsage.rss()}\n${diagnostic}`);
      } catch { /* Logging must not block emergency cleanup. */ }
    });
    process.on("uncaughtException", () => {
      try { this.runtime?.terminateNow(); }
      finally { process.exit(1); }
    });
    process.on("exit", () => {
      // Last-resort synchronous path: signal only the fixed Runtime V2 root.
      try { if (!this.runtimeStopped) this.runtime?.terminateNow(); }
      catch { /* Process exit will close the private Runtime pipe. */ }
    });
  }

  // Optional cleanup and recovery steps must remain independent. A destroyed
  // view, for example, cannot prevent the Runtime retry or the final app.quit.
  private quitStep(label: string, run: () => void | Promise<unknown>): void {
    const failed = (error: unknown) => {
      try { this.logs?.forService("desktop").write(`[desktop] could not ${label}: ${String(error)}`); }
      catch { /* The log may already be closed. */ }
    };
    try { void Promise.resolve(run()).catch(failed); } catch (error) { failed(error); }
  }

  private async prepareDesktopExit(relaunch: string[] | null): Promise<void> {
    this.quitStep("log quit", () => this.logs?.forService("desktop").write(`[desktop] quit requested: ${new Error().stack}`));
    this.windows?.tabs.freezeSession();
    this.windows?.tabs.prepareForQuit();
    await this.closeDesktopServices();
    if (relaunch) app.relaunch({ args: relaunch });
  }

  private finishDesktopExit(): void {
    // Nothing below can roll back a successful drain or a scheduled relaunch.
    this.runtimeStopped = true;
    this.quitStep("release checkout", () => this.releaseCheckout());
    this.quitStep("finish downloads", () => this.browserDownloads.prepareForQuit());
    if (process.platform === "win32") this.quitStep("detach views", () => this.windows?.tabs.detachViewsForQuit());
    this.quitStep("close logs", () => this.logs?.closeAll());
    // Retire child accessibility providers before destroying their parent HWND.
    setImmediate(() => app.quit());
  }

  private resumeAfterFailedQuit(error: unknown): void {
    this.quitting = false;
    this.learnQuitConfirmed = false;
    this.appRestartInFlight = null;
    this.quitStep("reset window close", () => { this.windows?.consumeMainWindowCloseRequest(); });
    this.quitStep("resume tabs", () => this.windows?.tabs.resumeSessionAfterFailedQuit());
    if (this.desktopHelpersDrained) {
      this.desktopHelpersDrained = false;
      this.quitStep("resume indicator", () => this.computerUseIndicator?.start());
      this.quitStep("resume site locks", () => this.siteLocks?.start());
      this.quitStep("resume screen time", () => this.screenTime?.resumeAfterFailedQuit());
      this.quitStep("resume gesture controls", () => this.gestureController?.resumeAfterFailedQuit());
      if (this.breadboardUse) this.quitStep("resume AI tab control", () => this.startBreadboardUse());
    }
    // stop() and the startup handshake can both finish while quitting. They
    // suppress recovery then, so check the current owner before resuming.
    if (this.managedRuntimeEnabled) {
      this.lastRuntimeStatusSignature = null;
      if (this.runtime?.state === "ready" && this.runtimeDashboardUrl) {
        this.quitStep("resume Runtime status", () => this.startRuntimeStatusPolling());
      } else if (this.runtime?.state !== "starting") {
        this.quitStep("retry Runtime", () => this.scheduleRuntimeRootRetry());
      }
    } else if (!this.runtimeDashboardUrl && this.startupState?.phase === "preparing" && !this.desktopStartupInFlight) {
      this.quitStep("resume desktop startup", () => this.startDesktop());
    }
    if (this.runtimeDashboardUrl && (!this.managedRuntimeEnabled || this.runtime?.state === "ready") && !this.voiceCompanion) {
      this.quitStep("resume voice", () => this.startVoiceCompanion());
    }
    this.quitStep("report quit error", () => dialog.showErrorBox("Breadboard could not close safely", String(error)));
  }

  private async closeDesktopServices(): Promise<void> {
    // The editor must be detached while its native parent is still intact.
    await this.windows.tabs.codeDock.close();
    const cleanup = [
      () => this.computerUseIndicator?.stop(),
      () => { this.voiceCompanion?.stop(); this.voiceCompanion = null; },
      () => { this.systemDictation?.stop(); this.systemDictation = null; },
      () => this.breadboardUse?.close(), () => this.gestureController?.close(),
      () => this.screenTime?.close(), () => this.siteLocks?.close(), () => this.shutdownRuntime(false),
    ];
    const results = await Promise.allSettled(cleanup.map(async close => close()));
    this.desktopHelpersDrained = true;
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  private async shutdownRuntime(releaseCheckout = true): Promise<void> {
    this.stopRuntimeStatusPolling();
    this.logs?.forService("desktop").write("[desktop] shutting down Runtime");
    const runtime = this.runtime;
    if (runtime) {
      let exited = false;
      try {
        const stopped = await runtime.stop();
        exited = stopped.exited;
        if (stopped.forced) {
          this.logs?.forService("desktop").write("[desktop] Attempted forced termination of the runtime during shutdown");
        } else if (exited && stopped.graceful === false) {
          this.logs?.forService("desktop").write("[desktop] Runtime exited without a clean shutdown");
        }
      } catch (error) {
        this.logs?.forService("desktop").write(`[desktop] Runtime shutdown failed: ${String(error)}`);
        runtime.terminateNow();
      }
      // The first wait can expire just before the exit notification. A bounded
      // second attempt still addresses the original child and preserves ownership.
      if (!exited && !(await runtime.stop()).exited) {
        throw new Error("Breadboard could not confirm the runtime process exited. Try closing Breadboard again.");
      }
    }
    // Compaction runs in its own exclusive database process after the regular
    // runtime has already stopped. Quitting interrupts it through host.idle().
    if (this.storageCompactionInFlight) {
      let timeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.storageCompactionInFlight.catch(() => {}),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error("Breadboard is waiting for storage maintenance to exit. Try closing it again.")), 10_000);
          }),
        ]);
      } finally { clearTimeout(timeout); }
    }
    try {
      await flushBrowserSession(session.fromPartition(BROWSER_SESSION_PARTITION));
    } catch {
      this.logs?.forService("desktop").write("[browser] Browser session data could not be saved before shutdown.");
    }
    if (releaseCheckout) this.releaseCheckout();
    this.logs?.forService("desktop").write("[desktop] Runtime stopped");
  }

  private releaseCheckout(): void {
    if (this.devInstanceLockRepoRoot !== null) {
      releaseDevInstance(this.devInstanceLockRepoRoot);
      this.devInstanceLockRepoRoot = null;
    }
  }
}
