import ts from "typescript";

// The lifecycle takes a stable reference before awaiting startup or shutdown.
// Resolve the declaration of each receiver so an unrelated variable named
// "runtime" in another scope cannot satisfy the ownership contract.
function runtimeCalls(source) {
  const name = "app-lifecycle.ts";
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const options = { noResolve: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = candidate => candidate === name ? file : undefined;
  const program = ts.createProgram([name], options, host);
  const checker = program.getTypeChecker();
  const calls = { starts: 0, status: 0, stops: 0 };
  const direct = node => node && ts.isPropertyAccessExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ThisKeyword && node.name.text === "runtime";
  function owned(node) {
    if (direct(node)) return true;
    if (!ts.isIdentifier(node)) return false;
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    return declaration && ts.isVariableDeclaration(declaration) &&
      ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
      direct(declaration.initializer);
  }
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        owned(node.expression.expression)) {
      const method = node.expression.name.text;
      if (method === "status" || method === "snapshot") calls.status++;
      if (ts.isAwaitExpression(node.parent)) {
        if (method === "start") calls.starts++;
        if (method === "stop") calls.stops++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return calls;
}

function occurrences(source, pattern) {
  return [...source.matchAll(pattern)].length;
}

function requireSource(value, label) {
  if (typeof value !== "string") {
    throw new TypeError(`Runtime V2 ${label} source is invalid.`);
  }
  return value;
}

/**
 * Proves that Electron has activated its deliberately narrow RuntimeProcess
 * adapter and no longer constructs or calls the legacy service-tree owners.
 * This is source evidence only; real Electron process-tree receipts remain a
 * separate mandatory gate.
 */
export function validateElectronRuntimeOwner(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Runtime V2 Electron-owner validation input is invalid.");
  }
  const lifecycle = requireSource(input.appLifecycleSource, "AppLifecycle");
  const adapter = requireSource(input.runtimeProcessSource, "RuntimeProcess");
  const errors = [];

  const forbiddenLifecyclePatterns = [
    ["legacy ServiceManager import", /from\s+["']\.\/service-manager["']/u],
    ["legacy service definitions import", /from\s+["']\.\/service-definitions["']/u],
    ["legacy supervisor control-plane import", /from\s+["']\.\/supervisor-control-plane["']/u],
    ["legacy service adoption import", /from\s+["']\.\/service-adoption["']/u],
    ["Electron port allocation import", /from\s+["']\.\/ports["']/u],
    ["direct Recall process cleanup import", /from\s+["']\.\/recall["']/u],
    ["direct Learn process cleanup import", /from\s+["']\.\/learn-worker-cleanup["']/u],
    ["legacy service manager member", /\bthis\.services\b/u],
    ["legacy control-plane member", /\bthis\.controlPlane\b/u],
    ["legacy service-definition construction", /\bbuildServiceDefinitions\s*\(/u],
    ["legacy service URL authority", /\bserviceUrls\s*\(/u],
    ["direct Recall shutdown", /\bstopRecallEngine\s*\(/u],
    ["direct Learn shutdown", /\bstopDetachedLearnWorker(?:Now)?\s*\(/u],
    ["Electron-owned Hermes service configuration", /\bwriteHermesRuntimeConfig\s*\(/u],
    ["Electron-owned CLIProxy preparation", /\bprepareCliproxy\s*\(/u],
    // repairWhisperXFfmpeg is not listed: it is idempotent first-run filesystem
    // preparation (hard-links PyAV's FFmpeg DLLs for torchcodec) that the Rust
    // runtime does not perform, deliberately restored alongside the CLIProxy
    // and Quartz asset preparation in 6b23df03d7. It owns no process.
    ["Electron-owned Quartz service provisioning", /\b(?:needsQuartzProvisioning|provisionQuartzWorkspace)\s*\(/u],
  ];
  for (const [label, pattern] of forbiddenLifecyclePatterns) {
    if (pattern.test(lifecycle)) errors.push(`AppLifecycle retains ${label}.`);
  }

  if (!/from\s+["']\.\/runtime-process["']/u.test(lifecycle)) {
    errors.push("AppLifecycle does not import RuntimeProcess.");
  }
  // A RuntimeProcess owns one OS process exactly once, so a runtime-root retry
  // (d5ea9b5a05) stops the previous owner and constructs a replacement through
  // createRuntimeProcess(). Every construction must still land in the single
  // `this.runtime` slot; a second live owner is what this rule forbids.
  const runtimeConstructions = occurrences(lifecycle, /\bnew\s+RuntimeProcess\s*\(/gu);
  const ownedConstructions =
    occurrences(lifecycle, /\b(?:this\.)?runtime\s*=\s*new\s+RuntimeProcess\s*\(/gu) +
    (/\bcreateRuntimeProcess\s*\(\s*\)\s*:\s*RuntimeProcess\s*\{[^}]*\breturn\s+new\s+RuntimeProcess\s*\(/u.test(
      lifecycle,
    ) && /\bthis\.runtime\s*=\s*this\.createRuntimeProcess\s*\(\s*\)/u.test(lifecycle)
      ? 1
      : 0);
  if (runtimeConstructions === 0 || runtimeConstructions !== ownedConstructions) {
    errors.push("AppLifecycle must construct RuntimeProcess only into its single runtime owner slot.");
  }
  const calls = runtimeCalls(lifecycle);
  if (calls.starts !== 1) {
    errors.push("AppLifecycle must await exactly one RuntimeProcess start.");
  }
  if (!/showDashboard\s*\(\s*[^)]*dashboardUrl/u.test(lifecycle)) {
    errors.push("AppLifecycle does not open the Runtime V2 dashboard URL.");
  }
  if (!calls.status) {
    errors.push("AppLifecycle does not project Runtime V2 service status into the existing UI.");
  }
  if (!calls.stops) {
    errors.push("AppLifecycle does not await Runtime V2 shutdown.");
  }
  if (!/\bthis\.[A-Za-z0-9_]*runtime[A-Za-z0-9_]*\.terminateNow\s*\(/iu.test(lifecycle)) {
    errors.push("AppLifecycle fatal handlers do not terminate the fixed Runtime V2 root.");
  }
  if (
    !/IPC_CHANNELS\.retryService/u.test(lifecycle) ||
    !/\bawait\s+[A-Za-z0-9_.]+\.retryService\s*\(\s*serviceId\s*\)/u.test(lifecycle)
  ) {
    errors.push("AppLifecycle does not route startup retry through Runtime V2 lifecycle authority.");
  }

  const adapterRequirements = [
    ["fixed executable name", /RUNTIME_EXECUTABLE_NAME\s*=\s*["']breadboard-runtime\.exe["']/u],
    ["fixed executable resolution", /path\.join\(this\.#binDir,\s*RUNTIME_EXECUTABLE_NAME\)/u],
    ["argument-free runtime launch", /spawnRuntime\(this\.#executable,\s*\[\]/u],
    ["shell-disabled runtime launch", /shell:\s*false/u],
    ["non-detached runtime launch", /detached:\s*false/u],
    ["bounded graceful stop", /\basync\s+#stopOnce\s*\(/u],
    ["fatal fixed-root termination", /\bterminateNow\s*\(\s*\)\s*:\s*void/u],
    [
      "typed exact-service retry",
      /\basync\s+retryService\s*\(\s*serviceId\s*:\s*string\s*\)\s*:\s*Promise<RuntimeServiceRetryResult>/u,
    ],
    [
      "lifecycle-only service retry endpoint",
      /\/v1\/lifecycle\/services\/\$\{serviceId\}\/retry/u,
    ],
  ];
  for (const [label, pattern] of adapterRequirements) {
    if (!pattern.test(adapter)) errors.push(`RuntimeProcess is missing ${label}.`);
  }

  return Object.freeze({
    ok: errors.length === 0,
    errors: Object.freeze(errors),
    counts: Object.freeze({
      runtimeConstructions: occurrences(lifecycle, /\bnew\s+RuntimeProcess\s*\(/gu),
      runtimeStarts: calls.starts,
      forbiddenLegacyOwners: forbiddenLifecyclePatterns.filter(([, pattern]) =>
        pattern.test(lifecycle),
      ).length,
    }),
  });
}
