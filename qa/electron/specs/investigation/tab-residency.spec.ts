// Opt-in only, launched with a disposable local owner and a standalone dashboard.
// Both arms use the same client bundle. Change the tested policy alone.
// Never count this as pre-change dashboard or packaged evidence.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "@playwright/test";
import { createQaEnvironment, qaDashboardEnvironment, QA_RUNTIME_DIRECTORY } from "../../environment";
import { ElectronQaHarness } from "../../fixtures";
import { residencyBuildFiles, residencyRoot } from "../../residency-root";
import { requestCategory } from "../../request-categories";
import { registerAndSignIn } from "../../user-journeys";
import { protectedWorkspaces, workspaceResidency, type WorkspaceRun } from "../../workspace-residency";
import { repeatTabCycles, type Cycle } from "../../residency-cycles";
import { measureSpares, type SpareTrial } from "../../residency-spares";
import { probeScrollPixels } from "../../residency-scroll";
import { trackBroadcasts, type BroadcastCounts } from "../../residency-broadcasts";
import { measureHiddenBrowser, type BrowserBlock } from "../../residency-hidden-browser";
import { measureActivity } from "../../residency-activity";
import { inspectLayout, layoutSeed, type LayoutTrial } from "../../residency-layout";
import {
  attachPdf, clickLocalSite, focusComposer, initialTab, inspectFailedReturn, inspectGardenSurfaces, inspectIdleGarden, keepLoaded, localSites, present, processRoles, rapidReturn,
  probeGardenPixels, releaseFixtureFocus, usable,
  type ComposerTiming, type Destination, type Visit,
} from "../../residency";

const arm = process.env.BREADBOARD_QA_RESIDENCY;
const scenario = process.env.BREADBOARD_QA_RESIDENCY_SCENARIO ?? "smoke";
const count = Number(process.env.BREADBOARD_QA_RESIDENCY_TABS ?? 26);
const pins = process.env.BREADBOARD_QA_DEFAULT_KEEP !== "1";
const flags = ["BREADBOARD_RUNTIME_FAST_COMMIT", "BREADBOARD_RUNTIME_BATCH_STATUS",
  "BREADBOARD_RECALL_INDEX_FIRST", "BREADBOARD_RECALL_SHARE_HEALTH", "BREADBOARD_GARDEN_INDEXED_REVISIONS"];

test("real standalone page residency and return", async () => {
  test.skip(!arm, "Explicit resource run only");
  test.setTimeout(50 * 60_000);
  assert.equal(process.platform, "win32");
  assert(arm === "defaults" || arm === "rollback");
  const surfaces = scenario === "surfaces";
  const workspace = scenario === "workspace";
  const mixed = scenario === "mixed-workspaces";
  const cycles = scenario === "cycles";
  const spares = scenario === "spares";
  const sparePolicy = process.env.BREADBOARD_QA_SPARE_POLICY;
  assert(sparePolicy === undefined || (spares && sparePolicy === "moderate"));
  if (cycles || spares) assert(count === 26 && pins && arm === "defaults");
  const workspaceMode = process.env.BREADBOARD_QA_WORKSPACE;
  const binding = workspaceMode === "fresh" || workspaceMode === "activity" || workspaceMode === "mounted"
    ? workspaceMode : undefined;
  if (workspace) assert(!pins && arm === "defaults" && [3, 9].includes(count) &&
    (binding || workspaceMode === "resident" || workspaceMode === "route" || workspaceMode === "frames" || workspaceMode === "history" ||
      (workspaceMode === "recent" && count === 9)));
  else if (mixed) assert(count === 26 && pins && arm === "defaults" &&
    (workspaceMode === "resident" || workspaceMode === "activity" || workspaceMode === "mounted"));
  else assert(workspaceMode === undefined);
  const graphics = scenario === "graphics" || scenario === "graphics-return";
  const traceAllocations = scenario === "graphics";
  const unlock = process.env.BREADBOARD_QA_UNLOCK_EVICTED;
  assert(unlock === undefined || (graphics && ["0", "1"].includes(unlock)));
  const optimizeSize = process.env.BREADBOARD_QA_RENDERER_SIZE;
  assert(optimizeSize === undefined || (graphics && unlock === undefined && ["0", "1"].includes(optimizeSize)));
  // Diagnostic upper bound only. A site-wide policy also affects helpers and
  // browser tabs. Restrict it to this isolated profile and loopback workload.
  const perSite = process.env.BREADBOARD_QA_PROCESS_PER_SITE;
  assert(perSite === undefined || (scenario === "graphics-return" && unlock === undefined &&
    optimizeSize === undefined && ["0", "1"].includes(perSite)));
  const pressure = process.env.BREADBOARD_QA_CHROMIUM_PRESSURE;
  const policies = createRequire(__filename)("../../renderer-policy.cjs");
  const { lowEnd, limit, inspectPartitions, notify, perSite: shareSite, smallHeap } =
    policies.rendererPolicy(pressure ?? "control") as {
      lowEnd: boolean; limit: string; inspectPartitions: boolean; notify: boolean; perSite: boolean; smallHeap: boolean;
    };
  const rendererSoak = scenario === "soak" && pressure !== undefined;
  assert(pressure === undefined || ((rendererSoak ? policies.soakRendererTrial(pressure, arm)
    : scenario === "graphics-return" && arm === "defaults") &&
    unlock === undefined && optimizeSize === undefined && perSite === undefined));
  const shell = process.env.BREADBOARD_QA_RESIDENCY_SHELL;
  assert(!shell || /^\.tmp-qa-shell-[a-zA-Z0-9]{6}$/.test(shell));
  const hide = process.env.BREADBOARD_QA_HIDE_SURFACES;
  if (surfaces) assert(arm === "defaults" && !pins && (hide === "1" || hide === "0"));
  assert(workspace || mixed || cycles || spares || ["smoke", "quiet", "soak", "return", "rapid", "close-gardens", "close-pdfs", "surfaces", "graphics", "graphics-return"].includes(scenario));
  if (graphics) assert(arm === "defaults" && pins && count === 26);
  if (scenario === "return" || scenario === "rapid") assert(count === 5 && !pins, "Use five Gardens with default protection");
  if (scenario.startsWith("close-")) assert.equal(count, 26);
  assert(workspace || [5, 15, 26, 30].includes(count));
  assert.equal(process.env.BREADBOARD_QA_NO_TRACE, "1");
  assert.equal(process.env.BREADBOARD_QA_DASHBOARD_MODE, "standalone");
  assert(!process.env.BREADBOARD_QA_PACKAGED_EXE);
  const checkout = join(__dirname, "../../../..");
  const runtimeRoot = join(tmpdir(), QA_RUNTIME_DIRECTORY);
  const staged = residencyRoot(process.env, runtimeRoot);
  const repoDesktop = process.env.BREADBOARD_QA_REPO_DESKTOP === "1";
  if (repoDesktop) {
    assert(!staged && !shell && !process.env.ELECTRON_OVERRIDE_DIST_PATH &&
      !process.env.BREADBOARD_DASHBOARD_OUTPUT && count === 26 && pins && arm === "defaults" &&
      (rendererSoak || (scenario === "smoke" && pressure === undefined)),
      "Use the repo's regular desktop build and standalone server for this comparison");
  }
  const broadcasts = process.env.BREADBOARD_QA_BROADCASTS;
  const layout = process.env.BREADBOARD_QA_GUEST_LAYOUT;
  const placement: boolean = policies.preparedRendererTrial(pressure, layout);
  assert(broadcasts === undefined || (staged && shell && ["0", "1"].includes(broadcasts) &&
    (placement || pressure === "site-low-end" || pressure === "limit-six-low-end" || pressure === "limit-four-low-end" ||
      (pressure === "limit-control" && broadcasts === "0"))), "Use a matched standalone broadcast comparison");
  const tabEvents = process.env.BREADBOARD_QA_SHARE_TAB_EVENTS;
  const activity = process.env.BREADBOARD_QA_IDLE_WORK;
  const allocator = process.env.BREADBOARD_QA_ALLOCATOR_CACHE;
  const timed = process.env.BREADBOARD_QA_SWITCH_TIMING;
  const browserBlocks = process.env.BREADBOARD_QA_HIDDEN_BROWSER;
  if (rendererSoak) assert(((staged && shell) || repoDesktop) && count === 26 && pins &&
    [broadcasts, layout, tabEvents, activity, allocator, timed, browserBlocks].every(value => value === undefined),
    "Compare only renderer placement on the isolated 26-tab soak");
  assert(browserBlocks === undefined || (browserBlocks === "1" && timed === "1" && broadcasts === "0"),
    "Hidden browser comparison requires the unmodified broadcast policy and switch timing");
  assert(timed === undefined || (timed === "1" && broadcasts !== undefined && layout === "control" && !allocator),
    "Use the isolated guest placement workload for timing diagnostics");
  assert(allocator === undefined || (layout === "control" && !placement), "Measure allocator caches separately");
  const cacheFeatures = policies.allocatorFeatures as (mode: string) => string[];
  const smallerCaches = allocator === undefined ? [] : cacheFeatures(allocator);
  assert(layout === undefined || ((layout === "control" || layout === "collapse" || layout === "skip") &&
    !activity && tabEvents === "1" && (pressure === "limit-control" || placement) && shell && staged),
    "Use the isolated standalone GPU workload with matched guest placement");
  assert(activity === undefined || (["1", "pointer"].includes(activity) && tabEvents === "1" && pressure === "limit-control"),
    "Use the normal process model and local QA build for activity attribution");
  assert(tabEvents === undefined || ((broadcasts === "0" || (placement && broadcasts === "1")) && ["0", "1"].includes(tabEvents) &&
    (pressure === "limit-control" || tabEvents === "1")), "Use a matched standalone tab subscription comparison");
  const smallerArea = process.env.BREADBOARD_QA_SMALLER_INTEREST_AREA;
  assert(smallerArea === undefined || (graphics && staged && shell && ["0", "1"].includes(smallerArea) &&
    [pressure, unlock, optimizeSize, perSite].every(value => value === undefined)),
    "Use the isolated graphics workload without other overrides for tile comparisons");
  if (binding || mixed) assert(staged, "Direct bindings require the isolated workspace build");
  if (pressure !== undefined) assert(staged || repoDesktop, "Pressure diagnostics require an isolated standalone run");
  if (cycles) assert(staged, "Repeat only the generated standalone workload");
  if (spares) assert(staged && shell, "Pool measurements require a staged QA shell");
  const local = createRequire(__filename);
  const { graphicsAllocations } = local("../../graphics-allocations.cjs");
  const { treeSampler, totals, cpuDelta, byRole, stableGroup } = local("../../../../desktop/tests/helpers/tab-resource-sampling.cjs");
  // Keep the native ESM preflight and PDF generator out of Playwright's
  // CommonJS transform. Admission runs before the first Electron process.
  const { reserveMb, pdf } = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { assertWindowsCommitHeadroom } from "./desktop/scripts/commit-preflight.mjs";
    import { generatedPdf } from "./dashboard/tests/helpers/pdf-return.mjs";
    const tabs = Number(process.argv[1]);
    // Five Gardens peaked at 5.8 GiB including the app. Budget the standard
    // 6 GiB standalone QA estimate plus 256 MiB per tab for the small drill.
    // Retain the larger launch estimate for PDFs, sites and Terminals.
    const { reserveMb } = assertWindowsCommitHeadroom({
      operation: "Standalone tab workload", estimateMb: (tabs === 5 ? 6144 : 8192) + tabs * 256,
    });
    console.log(JSON.stringify({ reserveMb, pdf: (await generatedPdf()).toString("base64") }));
  `, String(count)], { cwd: checkout, encoding: "utf8", windowsHide: true }));
  const control = arm === "rollback";
  const eventChoice = rendererSoak && !repoDesktop ? (control ? "0" : "1") : tabEvents;
  const cadOverride = activity === "pointer" ? "1" : activity || (rendererSoak && control) ? "0" : undefined;
  const run = createQaEnvironment({
    repoRoot: staged ?? checkout, runtimeRoot,
    preserve: "never", desktopConfigProfile: "isolated-disabled", gbrainMode: "disabled",
    env: { ...qaDashboardEnvironment(), BREADBOARD_QA_NATIVE_GPU: "1",
      BREADBOARD_QA_RESIDENCY_SHELL: shell,
      BREADBOARD_QA_REPO_DESKTOP: repoDesktop ? "1" : undefined,
      // Controlled trials supply their own switches, including a bare
      // baseline. Smoke tests exercise the normal saved startup preference.
      BREADBOARD_QA_MANUAL_RENDERER_POLICY: scenario === "smoke" ? undefined : "1",
      BREADBOARD_TRIM_SPARES: sparePolicy ? "1" : undefined,
      BREADBOARD_COALESCE_BACKGROUND_TABS: broadcasts,
      BREADBOARD_FILTER_HIDDEN_BROWSER: "0",
      BREADBOARD_CAD_HINT_ON_DEMAND: cadOverride,
      BREADBOARD_HIDE_COVERED_SURFACES: surfaces ? hide : undefined,
      ...Object.fromEntries(flags.map(name => [name, control ? "0" : undefined])) },
  });
  // Keep the diagnostic writer on the same host volume for both layouts.
  // Synchronous log appends to a busy staging drive can stall the input driver.
  const extra = unlock === "1" ? ["--enable-features=EvictionUnlocksResources"]
    : smallerArea === "1" ? ["--enable-features=SmallerInterestArea"]
    : optimizeSize === "1" ? ["--js-flags=--optimize-for-size"]
    : perSite === "1" ? ["--process-per-site"]
    : lowEnd ? ["--enable-low-end-device-mode", "--disable-rgba-4444-textures"] : [];
  if (limit) extra.push("--renderer-process-limit=" + limit);
  if (smallHeap) extra.push("--js-flags=--optimize-for-size");
  if (shareSite) extra.push("--process-per-site");
  if (smallerCaches.length) extra.push("--disable-features=" + smallerCaches.join(","));
  const qa = new ElectronQaHarness(extra.length ? { ...run, electronArgs: [...run.electronArgs, ...extra] } : run,
    undefined, checkout);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  const report = {
    arm, scenario, count, pins, flags, revision: git("rev-parse", "HEAD"),
    repoDesktop: repoDesktop || undefined,
    startupCompositing: undefined as string | undefined,
    broadcasts: undefined as BroadcastCounts | undefined,
    activity: activity ? [] as Awaited<ReturnType<typeof measureActivity>>[] : undefined,
    allocator: allocator === undefined ? undefined : { mode: allocator, disabled: [] as string[], enabled: [] as string[] },
    layout: layout ? { policy: layout, warmed: 0, checks: [], returns: 0, sites: 0, resizedReturns: 0, emptyReturns: 0,
      lostScroll: 0 } as LayoutTrial : undefined,
    cadOnDemand: activity ? activity === "pointer" : undefined,
    cadBlankOnly: rendererSoak ? !control : undefined,
    tabEvents: undefined as { shared: boolean; verifiedGardens: number } | undefined,
    unlockEvicted: graphics ? unlock === "1" : undefined,
    smallerInterestArea: smallerArea === undefined ? undefined : smallerArea === "1",
    tileDocuments: smallerArea === undefined ? undefined : 0,
    optimizeSize: optimizeSize === undefined ? undefined : optimizeSize === "1",
    perSite: perSite === undefined ? undefined : perSite === "1",
    pressure: pressure === undefined ? undefined : {
      mode: pressure, events: [] as { phase: string; sent: boolean; elapsedMs: number }[], verifiedDocuments: 0,
      lowEnd: undefined as boolean | undefined,
      rendererLimit: undefined as string | undefined,
      smallHeap: undefined as boolean | undefined,
      shareSite: undefined as boolean | undefined,
      inspectPartitions,
    },
    workspace: workspace ? { route: workspaceMode === "route", frames: workspaceMode === "frames",
      recent: workspaceMode === "recent", history: workspaceMode === "history", binding,
      opens: [], revisits: [], alternating: [] } as WorkspaceRun : undefined,
    mixed: mixed ? { strategy: workspaceMode, shellTabs: 0, pinnedShellTabs: 0, views: [] as number[] } : undefined,
    cycles: cycles ? [] as Cycle[] : undefined,
    spares: spares ? [] as SpareTrial[] : undefined,
    sparePolicy,
    serviceErrors: { recommendations: 0, agencyAgents: 0 },
    statusHash: createHash("sha256").update(git("status", "--short")).digest("hex"),
    hideCovered: surfaces ? hide === "1" : undefined,
    restoredClickMs: undefined as number | undefined,
    pixels: undefined as Awaited<ReturnType<typeof probeGardenPixels>> | undefined,
    scroll: undefined as Awaited<ReturnType<typeof probeScrollPixels>> | undefined,
    surfaceChecks: [] as object[],
    allocationChecks: [] as object[],
    build: Object.fromEntries([...residencyBuildFiles(shell, !!staged || repoDesktop),
      ...(repoDesktop ? ["desktop/.dev-electron/current/Breadboard.exe", "desktop/package.json", "desktop/dist/main/main.js"] : []),
    ].map(file =>
      [file, createHash("sha256").update(readFileSync(join(run.paths.repoRoot, file))).digest("hex")])),
    processors: cpus().length, display: {} as object, samples: [] as object[],
    opens: [] as object[], revisits: [] as object[], switches: [] as number[],
    switchTiming: timed ? { selections: [] as number[], inputs: [] as ComposerTiming[] } : undefined,
    browserBlocks: browserBlocks ? [] as BrowserBlock[] : undefined,
    firstClicks: [] as number[], rapid: [] as { pending: boolean; inputMs: number }[], complete: false,
    idleGarden: undefined as object | undefined, reopened: [] as object[],
    focusCheck: undefined as object | undefined,
    failedReturn: undefined as object | undefined,
    backgroundChecks: [] as { role: string; changed: boolean; captured: boolean }[],
    interrupted: undefined as { phase: string; freeCommitMiB: number; reserveMb: number } | undefined,
  };
  const path = join(qa.resultsDir, "tab-residency.json");
  console.log("Resource report", path);
  const save = () => writeFileSync(path, JSON.stringify(report, null, 2));
  const sites = await localSites();
  let sampler: { close(): void; sample(): Promise<{ sampledAt: number; sampleElapsedMs: number }> } | undefined;
  try {
    await qa.start();
    const app = qa.app.application;
    if (repoDesktop) {
      // The branded Electron executable can report isPackaged even in dev.
      // Match the explicit mode in startup-options and path-resolver, and
      // verify both paths to rule out an installed app or staged desktop.
      const { dev, qa, program, path, profile, standalone } = await app.evaluate(({ app }) => ({
        dev: process.argv.includes("--breadboard-dev"),
        qa: process.argv.includes("--breadboard-qa") && process.env.BREADBOARD_QA_MODE === "1",
        standalone: process.env.BREADBOARD_DESKTOP_DASHBOARD_MODE === "standalone",
        program: app.getAppPath(), path: process.execPath, profile: app.getPath("userData"),
      }));
      assert(dev && qa && standalone, "Expected isolated standalone development mode");
      assert(!relative(join(checkout, "desktop"), program), "Expected the repository desktop");
      assert(!relative(join(checkout, "desktop/.dev-electron/current/Breadboard.exe"), path),
        "Expected the repository development executable");
      assert(!relative(run.paths.userDataDir, profile), "Expected an isolated profile for the repo desktop");
      if (scenario === "smoke") {
        const defaults = await app.evaluate(({ app }) => ({
          managed: process.argv.includes("--breadboard-memory-saver"),
          lowEnd: app.commandLine.hasSwitch("enable-low-end-device-mode"),
          fullColor: app.commandLine.hasSwitch("disable-rgba-4444-textures"),
          limit: app.commandLine.getSwitchValue("renderer-process-limit"),
          flags: app.commandLine.getSwitchValue("js-flags"),
        }));
        assert.deepEqual(defaults, { managed: true, lowEnd: true, fullColor: true, limit: "6",
          flags: "--optimize-for-size --max-old-space-size=768" },
          "Fresh profiles should launch with Memory Saver enabled");
      }
    }
    if (report.allocator) {
      const observed = await app.evaluate(({ app }, names) => {
        const read = (key: string) => app.commandLine.getSwitchValue(key).split(",")
          .map((s: string) => s.trim().split(/[<:]/)[0]!).filter((s: string) => names.includes(s));
        return { disabled: read("disable-features"), enabled: read("enable-features") };
      }, [...cacheFeatures("spans"), ...cacheFeatures("thread")]);
      assert.deepEqual(observed, { disabled: smallerCaches, enabled: [] }, "Unexpected allocator cache policy");
      Object.assign(report.allocator, observed);
    }
    if (activity || rendererSoak) assert.equal(await app.evaluate(() => process.env.BREADBOARD_CAD_HINT_ON_DEMAND),
      cadOverride, "Unexpected pointer timer policy");
    if (report.pressure) {
      report.pressure.lowEnd = await app.evaluate(({ app }) => app.commandLine.hasSwitch("enable-low-end-device-mode"));
      assert.equal(report.pressure.lowEnd, lowEnd, "Unexpected low-end device switch");
      assert.equal(await app.evaluate(({ app }) => app.commandLine.hasSwitch("disable-rgba-4444-textures")),
        lowEnd, "Unexpected CSS texture policy");
      report.pressure.rendererLimit = await app.evaluate(({ app }) => app.commandLine.getSwitchValue("renderer-process-limit"));
      assert.equal(report.pressure.rendererLimit, limit, "Unexpected renderer limit");
      report.pressure.shareSite = await app.evaluate(({ app }) => app.commandLine.hasSwitch("process-per-site"));
      assert.equal(report.pressure.shareSite, shareSite, "Unexpected site policy");
      const jsFlags = await app.evaluate(({ app }) => app.commandLine.getSwitchValue("js-flags"));
      assert.equal(jsFlags, smallHeap ? "--optimize-for-size" : "", "Unexpected JavaScript flags");
      report.pressure.smallHeap = jsFlags === "--optimize-for-size";
    }
    if (perSite !== undefined) {
      assert.equal(await app.evaluate(({ app }) => app.commandLine.hasSwitch("process-per-site")), report.perSite);
    }
    if (graphics) {
      const applied = await app.evaluate(({ app }) => app.commandLine.getSwitchValue("enable-features")
        .split(",").includes("EvictionUnlocksResources"));
      assert.equal(applied, report.unlockEvicted, "Unexpected graphics experiment switch");
      if (smallerArea !== undefined) {
        const switches = await app.evaluate(({ app }) => ["enable-features", "disable-features"].map(name =>
          app.commandLine.getSwitchValue(name).split(",").some((s: string) => s.split(/[<:]/)[0] === "SmallerInterestArea")));
        assert.deepEqual(switches, [report.smallerInterestArea, false], "Unexpected tile experiment switches");
      }
      if (optimizeSize !== undefined) {
        const flags = await app.evaluate(({ app }) => app.commandLine.getSwitchValue("js-flags"));
        assert.equal(flags, report.optimizeSize ? "--optimize-for-size" : "", "Unexpected JavaScript flags");
      }
    }
    if (staged) {
      const { packaged, program, profile } = await app.evaluate(({ app }) => ({
        packaged: app.isPackaged, program: app.getAppPath(), profile: app.getPath("userData"),
      }));
      assert(!packaged && !relative(join(staged, "desktop", shell || ""), program),
        "Expected the selected unpackaged residency stage");
      assert(!relative(run.paths.userDataDir, profile), "Staged QA must use the disposable profile");
    }
    const readDisplay = () => app.evaluate(({ app, screen }, detailed) => {
      const display = screen.getPrimaryDisplay();
      const features = app.getGPUFeatureStatus();
      return { electron: process.versions.electron, scale: display.scaleFactor, size: display.size,
        refresh: display.displayFrequency, gpu: features.gpu_compositing,
        ...(detailed ? { chromium: process.versions.chrome, webgl: features.webgl, webgl2: features.webgl2,
          rasterization: features.rasterization } : {}) };
    }, pressure !== undefined || smallerArea !== undefined || cycles || spares);
    report.startupCompositing = (await readDisplay()).gpu;
    app.context().on("response", response => {
      if (response.status() < 500) return;
      const path = new URL(response.url()).pathname;
      if (path === "/api/recommendations") report.serviceErrors.recommendations++;
      if (path === "/api/hermes/agency-agents") report.serviceErrors.agencyAgents++;
    });
    const login = await qa.dismissWelcome();
    await login.evaluate(control => {
      if (control) localStorage.setItem("breadboard:pause-hidden-glass", "0");
      else localStorage.removeItem("breadboard:pause-hidden-glass");
      if (control) localStorage.setItem("breadboard:glass-no-depth", "0");
      else localStorage.removeItem("breadboard:glass-no-depth");
    }, control);
    if (eventChoice !== undefined) {
      await login.evaluate(choice => localStorage.setItem("breadboard:qa-tab-events", choice), eventChoice);
    }
    await registerAndSignIn(login, run.bootstrap.auth, undefined, origin => qa.authenticatedHome(origin));
    const page = qa.page;
    if (repoDesktop && scenario === "smoke") {
      const saved = await page.evaluate(() => (window as Window & {
        breadboardDesktop?: { getMemorySaver(): Promise<{ enabled: boolean; active: boolean }> };
      }).breadboardDesktop?.getMemorySaver());
      assert.deepEqual(saved, { enabled: true, active: true });
    }
    const origin = new URL(page.url()).origin;
    const data = Buffer.from(pdf, "base64");
    const destinations: Destination[] = [];
    for (let i = 0; i < Math.min(9, count); i++) {
      const url = await page.evaluate(async index => {
        const response = await fetch("/api/clusters", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Reading room " + (index + 1), description: "" }),
        });
        if (response.status !== 201) throw Error("Garden seed failed with HTTP " + response.status);
        const { slug } = await response.json();
        if (!slug || typeof slug !== "string") throw Error("Missing QA Garden");
        return location.origin + "/gardens/" + encodeURIComponent(slug);
      }, i);
      destinations.push({ role: "garden", url });
    }
    for (let i = 0; i < 4 && destinations.length < count; i++) {
      destinations.push({ role: "pdf", url: await attachPdf(page, i, data) });
    }
    for (const [role, route] of [["terminal", "/terminal?fixture=1"], ["terminal", "/terminal?fixture=2"],
      ["plan", "/plan"], ["settings", "/settings"]] as const) {
      if (destinations.length < count) destinations.push({ role, url: origin + route });
    }
    while (destinations.length < count) {
      destinations.push({ role: "site", url: sites.origin + "/site/" + destinations.length });
    }
    await page.goto(destinations[0]!.url, { waitUntil: "domcontentloaded" });
    await page.getByPlaceholder("Ask anything.", { exact: true }).first().waitFor({ timeout: 60_000 });
    const first = await initialTab(page);
    const visits: Visit[] = [];
    const reader = sampler = treeSampler(await qa.mainProcessPid(), { external: true });
    let requests = 0;
    const categories: Record<string, number> | undefined =
      workspace || mixed || cycles || spares || pressure !== undefined ? {} : undefined;
    app.context().on("request", request => {
      requests++;
      if (categories) {
        const key = requestCategory(origin, request.url(), request.method());
        categories[key] = (categories[key] ?? 0) + 1;
      }
    });
    let previous: { sampledAt: number } | undefined;
    let previousRoles: Awaited<ReturnType<typeof processRoles>>["roles"] | undefined;
    let minimizedWindow: number | undefined;
    async function sample(phase: string, start?: number, attempt = 0): Promise<number> {
      if (scenario === "quiet" && phase.startsWith("minimized")) {
        assert(minimizedWindow && await app.evaluate(({ BrowserWindow }, id) =>
          BrowserWindow.fromId(id)?.isMinimized() === true, minimizedWindow), "The reading window was restored during measurement");
      }
      const before = await processRoles(app, origin, sites.origin, inspectPartitions || spares, spares);
      const { roles, rendererPids, gpuPids } = before;
      const raw = await reader.sample();
      const total = totals(raw);
      if (!(total.freeCommitMiB >= reserveMb)) {
        report.interrupted = { phase, freeCommitMiB: total.freeCommitMiB, reserveMb };
        save();
        throw Error(`Windows reserve reached during ${phase} (${total.freeCommitMiB} MiB available, ${reserveMb} MiB reserved)`);
      }
      const after = await processRoles(app, origin, sites.origin, inspectPartitions || spares, spares);
      const assignment = (group: typeof before) => group.rendererPids.map(pid =>
        group.roles.filter(member => member.pid === pid).map(member => member.role).sort());
      const changed = (inspectPartitions || spares) && JSON.stringify(assignment(before)) !== JSON.stringify(assignment(after));
      if (changed || !stableGroup(before, after, raw.processes)) {
        assert(attempt < 4, "Unable to verify stable renderer and GPU membership");
        await wait(250);
        return sample(phase, start, attempt + 1);
      }
      const subgroup = (pids: number[]) => {
        const { freeCommitMiB, ...usage } = totals({ ...raw,
          processes: raw.processes.filter((p: { pid: number }) => pids.includes(p.pid)) });
        return { ...usage, expectedProcesses: pids.length };
      };
      const membership = perSite === undefined && !pressure ? undefined : assignment(before).sort();
      const summary = { phase, elapsed: start ? raw.sampledAt - start : 0, requests,
        categories: categories && { ...categories },
        membership,
        localSiteRequests: sites.requests(), sampleMs: raw.sampleElapsedMs, total, roles: byRole(raw, roles),
        renderers: subgroup(rendererPids), gpu: subgroup(gpuPids), retries: attempt,
        rendererAndGpu: subgroup([...rendererPids, ...gpuPids]),
        cpu: previous ? cpuDelta(previous, raw, previousRoles, roles) : null };
      previous = raw;
      previousRoles = roles;
      report.samples.push(summary);
      if (repoDesktop && scenario === "smoke" && phase === "reading-start") {
        assert(before.rendererPids.length < count, "The process limit had no effect on the 26-tab workload");
      }
      save();
      if (membership) {
        const isWeb = (role: string) => role === "site" || (inspectPartitions && role === "browser-blank");
        assert(membership.every(group => !group.some(isWeb) || group.every(isWeb)),
          "A browser renderer also contained an app or unclassified page");
      }
      qa.diagnostics.assertNoFatal(phase);
      return raw.sampledAt;
    }
    // A cold launch can still be initializing Chromium at the welcome screen.
    // Record that status separately and verify compositing before measuring.
    const display = await readDisplay();
    report.display = display;
    assert.equal(display.gpu, "enabled", "Hardware compositing required before the first sample");
    if (pressure !== undefined || smallerArea !== undefined) {
      assert.equal(display.webgl, "enabled", "Hardware WebGL required for graphics comparisons");
      assert.equal(display.rasterization, "enabled", "Hardware rasterization required for graphics comparisons");
    }
    await sample("first");
    if (report.workspace) {
      await workspaceResidency(app, page, destinations, report.workspace, sample, save);
      assert.deepEqual(await readDisplay(), display);
      assert.deepEqual(report.serviceErrors, { recommendations: 0, agencyAgents: 0 });
      await qa.shutdown();
      report.complete = true;
      return;
    }
    const group = mixed && workspaceMode !== "resident";
    const verifyPinned = protectedWorkspaces(app, binding === "activity" || binding === "mounted" ? binding : "resident");
    let shellCount = 0;
    let seed: Awaited<ReturnType<typeof layoutSeed>> | undefined;
    for (const [i, dest] of destinations.entries()) {
      if (report.layout && i) {
        seed ??= await layoutSeed(app, visits[0]!, report.layout);
        await seed.ready(i, dest.role === "site");
      }
      const begin = performance.now();
      const kept = pins && ((i >= 1 && i <= 7) || i === 9 || i === 16);
      const host = group && kept && dest.role === "garden" ? visits[1] : undefined;
      if (!host) shellCount++;
      const { id, ms } = host ? { id: host.id, ms: 0 } : i === 0 ? { id: first, ms: 0 } : await present(page,
        { type: dest.role === "site" ? "browser" : "open", url: dest.url }, shellCount);
      const document = host?.document ?? await usable(app, dest);
      const tab = { ...dest, id, kept, document };
      if (mixed && kept && dest.role === "garden") {
        report.mixed!.views.push(await verifyPinned(tab, "open"));
        assert.deepEqual(await usable(app, tab), document);
      }
      report.opens.push({ role: dest.role, kept, presentation: ms, ready: Math.round(performance.now() - begin) });
      if (!host) {
        assert(!visits.some(v => v.id === id), "An existing tab was reused");
        if (kept) await keepLoaded(app, page, id);
      }
      visits.push(tab);
      save();
      if ((i + 1) % 5 === 0) await sample("opening");
    }
    await seed?.dispose();
    if (report.mixed) {
      report.mixed.shellTabs = new Set(visits.map(v => v.id)).size;
      report.mixed.pinnedShellTabs = new Set(visits.filter(v => v.kept).map(v => v.id)).size;
    }
    assert.equal(shellCount, count - (group ? 6 : 0));
    if (eventChoice !== undefined) {
      // Check the policy observed by an actual subscription in each Garden.
      // Finish before the idle, CPU and first-input measurements.
      const gardens = visits.filter(tab => tab.role === "garden").map(tab => tab.document.contents);
      assert.equal(new Set(gardens).size, 9);
      const actual = await app.evaluate(({ webContents }, ids) => Promise.all(ids.map(id =>
        webContents.fromId(id)?.executeJavaScript("window.__breadboardQaSharedTabEvents"))), gardens);
      assert.deepEqual(actual, gardens.map(() => eventChoice === "1"), "Check the QA tab event build and profile");
      report.tabEvents = { shared: eventChoice === "1", verifiedGardens: actual.length };
      save();
    }
    let selected = visits.at(-1)!.id;
    const select = async (tab: Visit) => {
      const pinnedGarden = mixed && tab.kept && tab.role === "garden";
      const started = performance.now();
      const returning = group && pinnedGarden && tab.id !== selected;
      if (returning) await verifyPinned(tab, "prepare");
      const result = group && pinnedGarden && !returning ? { ms: 0, id: tab.id } :
        await present(page, { type: "activate", id: tab.id }, shellCount);
      selected = result.id;
      if (!pinnedGarden) return result;
      report.mixed!.views.push(await verifyPinned(tab, returning ? "shown" : "select"));
      // Include binding and validation in both arms. This is a ready time,
      // separate from the shell-only timing in the ordinary soak test.
      return { id: result.id, ms: Math.round((performance.now() - started) * 10) / 10 };
    };
    // Keep the controller visible while reading. The last two web pages
    // and both Terminals remain in the same relative order in each arm.
    await select(visits[0]!);
    const verifyWorkload = async () => {
      assert.deepEqual(await readDisplay(), display, "Display or compositing changed during measurement");
      assert.deepEqual(report.serviceErrors, { recommendations: 0, agencyAgents: 0 },
        "Dashboard recommendation or agent requests failed during measurement");
    };
    await verifyWorkload();
    if (report.spares) {
      await measureSpares(app, page, visits, report.spares, sample, verifyWorkload, save, !!sparePolicy);
      await qa.shutdown();
      report.complete = true;
      return;
    }
    if (report.cycles) {
      await repeatTabCycles(app, page, visits, report.cycles, sample, verifyWorkload, save);
      await qa.shutdown();
      report.complete = true;
      return;
    }
    async function quiet(phase: string, seconds: number) {
      const start = await sample(phase + "-start");
      for (let elapsed = Math.min(60, seconds); elapsed <= seconds; elapsed += 60) {
        await wait(Math.max(0, start + elapsed * 1000 - Date.now()));
        await sample(phase, start);
      }
    }
    if (scenario === "quiet") await quiet("warmup", 300);
    if (scenario.startsWith("close-")) {
      // Measure how much *can* be recovered by actually closing fixture
      // documents. This is not a proposed change to offloading or pinning.
      // Keep exactly the same Garden visible throughout. Sample an unchanged
      // interval first to expose organic decay in GPU pools.
      await quiet("settle", 60);
      await quiet("unchanged", 30);
      let left = count;
      const order = scenario === "close-gardens" ? ["garden", "pdf"] : ["pdf", "garden"];
      for (const role of [...order, "terminal", "site", "settings", "plan"]) {
        for (const tab of visits.slice(1).filter(t => t.role === role)) {
          const active = await present(page, { type: "close", id: tab.id }, --left);
          assert.equal(active.id, first);
        }
        await quiet("closed-" + role, 30);
      }
      assert.equal(left, 1);
      await usable(app, visits[0]!);
      await qa.shutdown();
      report.complete = true;
      return;
    }
    if (scenario === "return") {
      report.focusCheck = await releaseFixtureFocus(app, page, visits[1]!);
      save();
    }
    if (scenario === "soak" || scenario === "quiet" || surfaces || graphics || mixed) {
      // Playwright focus emulation would protect every attached hidden guest.
      // Check protected guests as well when measuring the subscription policy.
      // Their keep-loaded settings remain in force without synthetic focus.
      for (const tab of visits.slice(1)) {
        const all = report.tabEvents || repoDesktop;
        if (!all && (tab.kept || tab.role === "terminal")) continue;
        const check = await releaseFixtureFocus(app, page, tab, all ? "all-background" : "idle");
        report.backgroundChecks.push({ role: tab.role, changed: check.changed, captured: check.after.captured });
      }
      save();
    }
    async function recordSurfaces(phase: string) {
      report.surfaceChecks.push({ phase, ...await inspectGardenSurfaces(app, visits) });
      save();
    }
    // Disposable workload only. Measure Chromium's response to a single
    // notification at each rest point, without consuming system headroom
    // or changing Windows pressure. The control connects identically.
    async function pressureProbe(phase: "loaded" | "switched") {
      if (!report.pressure) return;
      const start = performance.now();
      const session = await page.context().newCDPSession(page);
      const sent = notify;
      try {
        await session.send("Browser.getVersion");
        if (sent) await session.send("Memory.simulatePressureNotification", { level: "critical" });
      } finally {
        await session.detach();
      }
      report.pressure.events.push({ phase, sent, elapsedMs: Math.round(performance.now() - start) });
      save();
    }
    // Diagnostic only. Do not mix traced interactions into timing comparisons.
    // Keep the full trace in the disposable profile. Only counters and fixed
    // role names leave it. Take the Windows sample before asking for a dump.
    const traceGraphics = async (phase: string) => {
      if (!traceAllocations) return;
      const start = performance.now();
      const before = await processRoles(app, origin, sites.origin);
      const gpu = before.gpuPids[0];
      assert(gpu && before.gpuPids.length === 1);
      const tracePath = join(run.paths.tempDir, "graphics-" + phase + ".json");
      await app.evaluate(({ contentTracing }) => contentTracing.startRecording({
        included_categories: ["disabled-by-default-memory-infra"], excluded_categories: ["*"],
        memory_dump_config: { triggers: [{ mode: "detailed", periodic_interval_ms: 1200 }] },
        trace_buffer_size_in_kb: 65536,
      }));
      await wait(3300);
      await app.evaluate(({ contentTracing }, path) => contentTracing.stopRecording(path), tracePath);
      const after = await processRoles(app, origin, sites.origin);
      assert.deepEqual(after.gpuPids, before.gpuPids);
      assert(before.creation[gpu] && before.creation[gpu] === after.creation[gpu], "GPU changed while recording");
      const roles = before.roles.filter(({ pid, role }) =>
        before.creation[pid] && before.creation[pid] === after.creation[pid] &&
        after.roles.some(next => next.pid === pid && next.role === role));
      const events = JSON.parse(readFileSync(tracePath, "utf8")).traceEvents;
      console.log("Memory samples", phase, events.length, events.filter((event: {args?: {dumps?: unknown}}) =>
        event.args?.dumps).length, events.filter((event: { pid: number; args?: { dumps?: unknown } }) =>
        event.pid === gpu && event.args?.dumps).length);
      if (optimizeSize !== undefined) {
        assert.deepEqual(after.rendererPids, before.rendererPids);
        assert(before.rendererPids.every(pid => before.creation[pid] && before.creation[pid] === after.creation[pid]),
          "Renderer changed while recording");
      }
      const usage = graphicsAllocations(events, gpu, roles, optimizeSize === undefined ? undefined : before.rendererPids);
      report.allocationChecks.push({ phase, ...usage, elapsed: Math.round(performance.now() - start) });
      save();
    };
    async function warmGuests() {
      // Selecting the native controller may detach the entire guest stack.
      // Put real guests back in the cache before testing for covered frames.
      for (const index of [3, 2, 1]) {
        const tab = visits[index]!;
        await select(tab);
        assert.deepEqual(await usable(app, tab), tab.document);
        await wait(500);
      }
    }
    if (surfaces) {
      await warmGuests();
      await recordSurfaces("opened");
    }
    if (graphics || mixed) {
      await sample("loaded");
      await traceGraphics("loaded");
      await pressureProbe("loaded");
    }
    const layoutProbe = report.layout ? await inspectLayout(app, visits, sites.origin, report.layout) : undefined;
    await layoutProbe?.check("loaded");
    await quiet("reading", scenario === "soak" ? 1800 : scenario === "return" ? 660 : scenario === "quiet" ? 600 : surfaces || graphics || mixed ? 60 : 5);
    await traceGraphics("reading");
    await layoutProbe?.check("reading");
    if (surfaces) await recordSurfaces("reading");
    if (scenario === "rapid") report.idleGarden = await inspectIdleGarden(app, page, visits[1]!);
    const offset = surfaces ? 2 : 1;
    for (const tab of [...visits.slice(offset), ...visits.slice(0, offset)]) {
      const start = performance.now();
      const { ms } = await select(tab);
      const document = await usable(app, tab).catch(async error => {
        const failure = { index: report.revisits.length, role: tab.role, kept: tab.kept, presentation: ms,
          elapsed: Math.round(performance.now() - start) };
        report.failedReturn = failure;
        save();
        report.failedReturn = { ...failure, ...(await inspectFailedReturn(app, page, tab)) };
        save();
        throw error;
      });
      const ready = Math.round(performance.now() - start);
      const replaced = document.contents !== tab.document.contents || document.origin !== tab.document.origin;
      const checkSite = tab.role === "site" && (rendererSoak || (scenario === "smoke" && (staged || repoDesktop) && count === 26));
      if (tab.role === "garden") {
        assert(await focusComposer(app, { ...tab, document }), "Garden return did not accept the first click");
      } else if (checkSite) {
        assert(await clickLocalSite(app, { ...tab, document }, sites.origin), "Local site lost the first click");
      }
      report.revisits.push({ role: tab.role, kept: tab.kept, replaced, presentation: ms, ready,
        ...(tab.role === "garden" || checkSite ? { click: Math.round(performance.now() - start) } : {}) });
      save();
      assert(!(tab.kept || tab.role === "terminal") || !replaced, "A protected document reloaded");
      if (layoutProbe) {
        assert(!replaced, "A layout trial page reloaded");
        await layoutProbe.verifyReturn(tab);
      }
      if (surfaces) assert(!replaced, "Surface-only trial reloaded a document");
      tab.document = document;
    }
    await sample("revisited");
    await layoutProbe?.check("revisited");
    await traceGraphics("revisited");
    if (scenario === "return") {
      assert(report.revisits.some(row => "replaced" in row && row.replaced), "No Garden document was reloaded");
    }
    const finish = broadcasts === undefined ? undefined : await trackBroadcasts(app, visits, broadcasts === "1", !!timed);
    try {
      for (let i = 0; i < 50; i++) {
        const tab = visits[1 + (i + (surfaces ? 1 : 0)) % 2]!;
        const started = performance.now();
        report.switches.push((await select(tab)).ms);
        report.switchTiming?.selections.push(performance.now() - started);
        assert(await focusComposer(app, tab, undefined, report.switchTiming?.inputs), "First click did not focus the selected Garden");
        report.firstClicks.push(Math.round((performance.now() - started) * 10) / 10);
        await wait(125);
      }
    } finally {
      if (finish) report.broadcasts = await finish();
    }
    await sample("switched");
    if (graphics || mixed) {
      const switched = performance.now();
      await traceGraphics("switched");
      await pressureProbe("switched");
      for (const seconds of [15, 60]) {
        await wait(Math.max(0, switched + seconds * 1000 - performance.now()));
        await sample("settled-" + seconds);
        await traceGraphics("settled-" + seconds);
        if (seconds === 60) await layoutProbe?.check("settled");
      }
    }
    if (surfaces) {
      await recordSurfaces("switched");
      for (let i = 0; i < 10; i++) {
        report.rapid.push(await rapidReturn(app, page, visits[1 + i % 2]!, visits[2 - i % 2]!, count));
        save();
      }
      await warmGuests();
      await quiet("settled", 30);
      await recordSurfaces("settled");
    }
    if (scenario === "rapid") {
      for (let i = 0; i < 10; i++) {
        report.rapid.push(await rapidReturn(app, page, visits[1 + i % 2]!, visits[2 - i % 2]!, count));
        save();
      }
      await sample("rapid");
      // Separate explicit close and reopen trials from natural idle returns.
      // Only close the final empty fixture, never a document used for typing.
      let last = visits.at(-1)!;
      assert.equal(last.role, "garden");
      for (let i = 0; i < 5; i++) {
        await present(page, { type: "close", id: last.id }, count - 1);
        await wait(250);
        const start = performance.now();
        const { id, ms } = await present(page, { type: "reopen" }, count);
        const document = await usable(app, last);
        const ready = Math.round(performance.now() - start);
        assert(document.contents !== last.document.contents || document.origin !== last.document.origin);
        last = { ...last, id, document };
        assert(await focusComposer(app, last), "Reopened Garden did not accept first click");
        report.reopened.push({ presentation: ms, ready, click: Math.round(performance.now() - start) });
        save();
      }
      await sample("reopened");
    }
    const minimize = (hide: boolean) => app.evaluate(({ BrowserWindow, webContents }, { hide, windowId, tabContents }) => {
      const tab = webContents.fromId(tabContents);
      const owner = tab?.hostWebContents ?? tab;
      const visible = BrowserWindow.getAllWindows().filter((w: { isVisible(): boolean }) => w.isVisible());
      const window = windowId ? BrowserWindow.fromId(windowId) : owner?.getOwnerBrowserWindow() ??
        (visible.length === 1 ? visible[0] : undefined);
      if (!window) throw Error("No benchmark window");
      if (hide) window.minimize();
      else window.restore();
      return window.id;
    }, { hide, windowId: minimizedWindow, tabContents: visits[0]!.document.contents });
    minimizedWindow = await minimize(true);
    await wait(500);
    await quiet("minimized", scenario === "quiet" ? 300 : 5);
    await traceGraphics("minimized");
    const restoreStart = performance.now();
    await minimize(false);
    await select(visits[0]!);
    const restored = await usable(app, visits[0]!);
    if (scenario === "quiet") {
      assert(await focusComposer(app, { ...visits[0]!, document: restored }), "First click after restoring the window failed");
      report.restoredClickMs = Math.round((performance.now() - restoreStart) * 10) / 10;
    }
    await sample("restored");
    await layoutProbe?.check("restored");
    await traceGraphics("restored");
    await verifyWorkload();
    if (report.activity) {
      assert(minimizedWindow);
      const garden = visits[1]!, terminal = visits.find(tab => tab.role === "terminal")!;
      for (const phase of ["garden", "terminal", "minimized", "restored"] as const) {
        const tab = phase === "garden" ? garden : terminal;
        if (phase === "minimized") await minimize(true);
        else {
          if (phase === "restored") await minimize(false);
          await select(tab);
          assert.deepEqual(await usable(app, tab), tab.document);
          if (phase === "garden") await releaseFixtureFocus(app, page, visits[0]!, "inactive-controller");
        }
        report.activity.push(await measureActivity(app, visits, tab, phase, reader, sites.origin,
          run.paths.tempDir, reserveMb, minimizedWindow));
        save();
        await verifyWorkload();
      }
    }
    if (surfaces || scenario === "graphics-return" || rendererSoak) {
      report.pixels = await probeGardenPixels(app, page, visits.slice(1, 3), count);
      if (rendererSoak) await verifyWorkload();
    }
    if (report.browserBlocks) {
      await measureHiddenBrowser(app, page, visits, report.browserBlocks, sample, verifyWorkload, save);
    }
    if (mixed) report.pixels = await probeGardenPixels(app, page, visits.slice(1, 3), shellCount, select);
    if (scenario === "graphics-return" && smallerArea !== undefined) {
      const tab = visits.find(v => v.role === "site")!;
      await select(tab);
      assert.deepEqual(await usable(app, tab), tab.document);
      report.scroll = await probeScrollPixels(app, tab, sites.origin);
      await verifyWorkload();
    }
    if (report.pressure || smallerArea !== undefined) {
      // Check the 26 identities from the return pass after the timed interactions.
      // A soak may have restored an eligible idle page during that pass.
      const docs = visits.map(v => v.document);
      assert.equal(new Set(docs.map(d => d.contents)).size, 26);
      const verified = await app.evaluate(async ({ webContents }, docs) => {
        for (const doc of docs) {
          const guest = webContents.fromId(doc.contents);
          if (!guest || guest.isDestroyed() || guest.isCrashed() ||
              await guest.executeJavaScript("performance.timeOrigin") !== doc.origin) {
            throw Error("A document was lost after the return pass");
          }
        }
        return docs.length;
      }, docs);
      if (report.pressure) report.pressure.verifiedDocuments = verified;
      else report.tileDocuments = verified;
    }
    await qa.shutdown();
    report.complete = true;
  } finally {
    sampler?.close();
    sites.close();
    save();
    await qa.teardown();
  }
});
