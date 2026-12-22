// The OpenScience server, supervised as one long-lived service.
//
// A run needs a server: the CLI's `run` subcommand can do a turn on its own,
// but its JSON projection only reports tool calls that *succeeded*, has no way
// to answer a permission prompt, and blocks forever on a question because it
// asks the terminal. The server exposes the whole event stream, takes
// permission responses over HTTP, and is the only way to grant the workspace
// the trust its own shell needs. So Breadboard starts one and drives it, the
// same way the OpenWork agent drives its engine.
//
// It is started lazily on the first run and then reused. Boot is slow — the
// binary loads ~290 skills, opens its storage and initialises the LSP layer —
// so this is the difference between a 20-second and a 2-second second run.

import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { canReuseService, ServiceLifecycle, waitForServiceReady, type ServiceStartup } from "../service-lifecycle.ts";
import path from "node:path";
import {
  currentProject,
  grantTrust,
  health,
  trustStatus,
  type Connection,
} from "./client.ts";
import { readConfig } from "./config.ts";
import { resolveLauncher } from "./runtime.ts";
import { configRoot, dataRoot, plainOpensciencePath, workspaceRoot } from "./state-paths.ts";
import { ensureWorkspace } from "./setup.ts";

export interface OpenscienceService {
  baseUrl: string;
  projectId: string;
  workspacePath: string;
  /** Models the running server's config declares. */
  models: string[];
  startedAt: number;
}

interface ServiceState extends OpenscienceService {
  child: ChildProcess;
  configFingerprint: string;
}

const runtimeGlobal = globalThis as typeof globalThis & {
  __breadboardOpenscienceService?: ServiceState | null;
  __breadboardOpenscienceLifecycle?: ServiceLifecycle<OpenscienceService>;
};

const lifecycle = runtimeGlobal.__breadboardOpenscienceLifecycle ??= new ServiceLifecycle<OpenscienceService>();

const READY_TIMEOUT_MS = 180_000;
const READY_POLL_MS = 500;

/** Leave space for the pinned CLI's atomic session record, PID and UUID. */
const SESSION_TEMP_SUFFIX_LENGTH =
  "/storage/session/".length + 44 + 1 + 30 + ".json.4294967295.".length + 36 + ".tmp".length;

export function openscienceCliDataDirectory(directory: string): string {
  if (process.platform !== "win32" || directory.length + SESSION_TEMP_SUFFIX_LENGTH < 260) return directory;
  // The CLI rejects extended-length paths. Windows' short name addresses
  // the existing directory, including profiles and sessions written earlier.
  try {
    const koffi = createRequire(import.meta.url)("koffi") as typeof import("koffi");
    const getShortPath = koffi.load("kernel32.dll").func("__stdcall", "GetShortPathNameW", "uint32", ["str16", "void *", "uint32"]);
    const buffer = Buffer.alloc(32_768 * 2);
    const length: number = getShortPath(path.toNamespacedPath(directory), buffer, buffer.length / 2);
    if (length > 0 && length < buffer.length / 2) {
      const alias = plainOpensciencePath(buffer.toString("utf16le", 0, length * 2));
      if (alias.length < directory.length) return alias;
    }
  } catch {
    // A volume or host without short-name support can still fit shorter records.
  }
  return directory;
}

function preparedConfiguration(): { fingerprint: string; models: string[] } {
  const config = readConfig();
  const provider = (config?.provider as Record<string, unknown> | undefined)?.chatmock;
  const models = (provider as Record<string, unknown> | undefined)?.models;
  if (!config || !models || typeof models !== "object" || !Object.keys(models).length) {
    throw new Error("The trusted OpenScience service profile has not been prepared.");
  }
  return {
    fingerprint: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
    models: Object.keys(models),
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

export function currentService(): OpenscienceService | null {
  const state = runtimeGlobal.__breadboardOpenscienceService;
  if (!state) return null;
  // The process handle and the credentials stay inside this module; a caller
  // only ever sees the service's public shape.
  return {
    baseUrl: state.baseUrl,
    projectId: state.projectId,
    workspacePath: state.workspacePath,
    models: state.models,
    startedAt: state.startedAt,
  };
}

export function stopService(): Promise<void> {
  const state = runtimeGlobal.__breadboardOpenscienceService;
  runtimeGlobal.__breadboardOpenscienceService = null;
  return lifecycle.stop(() => lifecycle.retire([state?.child]));
}

/**
 * Make sure the workspace may execute its own code.
 *
 * A project starts untrusted, and an untrusted project cannot create a process
 * at all — so the agent writes its script and then reports that it was not
 * allowed to run it. The root granted is the one the server itself reports for
 * the workspace, and the server refuses any other, so this cannot widen beyond
 * the directory Breadboard made for it.
 */
async function ensureTrust(connection: Connection, signal: AbortSignal): Promise<string> {
  const project = await currentProject(connection, signal);
  if (typeof project?.id !== "string" || !project.id.trim()) {
    throw new Error("OpenScience returned no workspace project ID.");
  }
  const status = await trustStatus(connection, project.id, signal);
  if (status?.canExecuteProjectCode === true) return project.id;
  if (status?.canExecuteProjectCode !== false || typeof status.root !== "string" || !status.root.trim()) {
    throw new Error("OpenScience returned an invalid workspace trust status.");
  }
  const granted = await grantTrust(connection, project.id, status.root, signal);
  if (granted?.canExecuteProjectCode !== true) {
    throw new Error("The OpenScience workspace could not be granted execution rights.");
  }
  return project.id;
}

async function start(configuration: { fingerprint: string; models: string[] }, startup: ServiceStartup): Promise<OpenscienceService> {
  const launcher = resolveLauncher();
  if (!launcher) {
    throw new Error(
      "OpenScience is not installed yet. Open its settings and install it once.",
    );
  }

  const workspace = ensureWorkspace();
  fs.mkdirSync(configRoot(), { recursive: true });
  fs.mkdirSync(dataRoot(), { recursive: true });

  const port = await freePort();
  startup.signal.throwIfAborted();
  const child = spawn(launcher.command, [...launcher.baseArgs, "serve", "--port", String(port)], {
    cwd: workspace,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      OPENSCIENCE_CONFIG_DIR: configRoot(),
      OPENSCIENCE_DATA_DIR: openscienceCliDataDirectory(dataRoot()),
      OPENSCIENCE_DISABLE_AUTOUPDATE: "1",
      NO_COLOR: "1",
    },
  });

  startup.own(child);
  let log = "";
  const collect = (chunk: string) => {
    log = `${log}${chunk}`.slice(-4_000);
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  child.on("error", error => collect(error.message));
  child.on("exit", () => {
    if (runtimeGlobal.__breadboardOpenscienceService?.child === child) {
      runtimeGlobal.__breadboardOpenscienceService = null;
    }
  });

  const connection: Connection = { baseUrl: `http://127.0.0.1:${port}` };
  await once(child, "spawn");
  await waitForServiceReady(child, startup.signal, READY_TIMEOUT_MS, READY_POLL_MS,
    "The OpenScience server", () => log, signal => health(connection, signal));
  const projectId = await ensureTrust(connection, startup.signal);
  startup.signal.throwIfAborted();
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error("OpenScience exited while preparing workspace trust.");
  }
  const state: ServiceState = {
    baseUrl: connection.baseUrl,
    projectId,
    workspacePath: workspace,
    models: configuration.models,
    startedAt: Date.now(),
    child,
    configFingerprint: configuration.fingerprint,
  };
  runtimeGlobal.__breadboardOpenscienceService = state;
  return currentService() as OpenscienceService;
}

/**
 * The running service, started if there is none and restarted when the config
 * it booted with no longer matches what this run needs.
 */
export async function ensureService(): Promise<OpenscienceService> {
  return lifecycle.ensure(preparedConfiguration().fingerprint, async startup => {
    const configuration = preparedConfiguration();
    const existing = runtimeGlobal.__breadboardOpenscienceService;
    if (existing) {
      const usable = existing.configFingerprint === configuration.fingerprint &&
        await canReuseService(existing.child, startup.signal, existing.baseUrl);
      startup.signal.throwIfAborted();
      if (usable && runtimeGlobal.__breadboardOpenscienceService === existing) return currentService() as OpenscienceService;
      runtimeGlobal.__breadboardOpenscienceService = null;
      await lifecycle.retire([existing.child]);
      startup.signal.throwIfAborted();
    }
    return start(configuration, startup);
  });
}

/** Where a run's files land, before a service has been started. */
export function serviceWorkspace(): string {
  return currentService()?.workspacePath ?? workspaceRoot();
}
