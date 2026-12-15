// Read-only ComfyUI setup inspection plus the tiny durable handoff record used
// while Runtime accepts the authenticated installer job.
//
// Managed server launch and setup execution do not live here: Runtime V2 is
// their sole process owner. Explicit external endpoints are HTTP-only and are
// never spawned by the dashboard.

import { componentPath } from "../../../scripts/runtime-v2-paths.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { managedPayloadTarget } from "../../../scripts/runtime-v2-bulk-paths.mjs";
import { renameRuntimeFileSync } from "../../../scripts/runtime-v2-atomic-file.mjs";
import { sameRuntimePath } from "../../../scripts/runtime-v2-paths.mjs";
import { repositoryRoot } from "../runtime-paths.ts";
import { isRuntimeV2ServiceControlConfigured } from "../supervisor-control.ts";
import {
  parseStartupStatus,
  SETTLED_STARTUP_PHASES,
  type VoiceboxStartupStatus,
} from "../speech/startup-status.ts";
import { COMFYUI_TOOLCHAIN, COMFYUI_VENV, comfyUiPython, type ComfyUiConfig } from "./config.ts";

export type ComfyUiSetupStatus = VoiceboxStartupStatus;

// Workers replace their JSON records atomically. Read a single open file so
// a growing or accidentally oversized progress log cannot stall the dashboard.
function readStatusText(file: string): string {
  if (!fs.lstatSync(file).isFile()) throw new Error("Invalid ComfyUI status file.");
  const fd = fs.openSync(file, "r");
  try {
    const metadata = fs.fstatSync(fd);
    if (!metadata.isFile() || metadata.size > 512 * 1024) throw new Error("Invalid ComfyUI status file.");
    const bytes = Buffer.allocUnsafe(metadata.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw new Error("Incomplete ComfyUI status file.");
      offset += count;
    }
    return bytes.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** A managed ComfyUI source is installed only when Runtime's copied entry exists. */
export function cloneInstalled(config: ComfyUiConfig): boolean {
  return fs.existsSync(path.join(config.cloneRoot, "main.py"));
}

/** The interpreter exists and the authenticated installer completed verification. */
export function environmentReady(config: ComfyUiConfig): boolean {
  return (
    fs.existsSync(comfyUiPython(config)) &&
    fs.existsSync(path.join(config.envDir, ".breadboard-comfyui-ready"))
  );
}

export function readSetupStatus(config: ComfyUiConfig): ComfyUiSetupStatus | null {
  let raw: string;
  try {
    raw = readStatusText(config.statusFile);
  } catch {
    return null;
  }
  const status = parseStartupStatus(raw);
  if (status?.phase !== "queued") return status;
  // Only a dashboard submission can be rejected. Once the worker publishes
  // progress it owns this status, even if its submit response was lost.
  try {
    const submissionId: unknown = JSON.parse(raw).submissionId;
    if (typeof submissionId !== "string") return status;
    const failure = readStatusText(path.join(path.dirname(config.statusFile), "submission-error.json"));
    if (JSON.parse(failure).submissionId === submissionId) return parseStartupStatus(failure) ?? status;
  } catch { /* No matching failure was published for this request. */ }
  return status;
}

/**
 * The native profile seals one coherent Runtime V2 layout. Checking it here
 * prevents a malformed environment from turning a setup click into an
 * arbitrary dashboard filesystem write.
 */
function setupStatusAuthority(config: ComfyUiConfig): string {
  const dataRoot = process.env.BREADBOARD_DATA_DIR?.trim() || path.resolve(config.envDir, "../../../..");
  const localVenv = managedPayloadTarget(dataRoot, COMFYUI_VENV, {});
  const serviceRoot = path.dirname(localVenv);
  const validPayload = (candidate: string, relative: string, local: string) =>
    sameRuntimePath(candidate, local) || sameRuntimePath(candidate, managedPayloadTarget(dataRoot, relative));
  if (
    !sameRuntimePath(config.statusFile, path.join(serviceRoot, "startup-status.json")) ||
    !validPayload(config.envDir, COMFYUI_VENV, localVenv) ||
    !validPayload(config.cloneRoot, COMFYUI_TOOLCHAIN, managedPayloadTarget(dataRoot, COMFYUI_TOOLCHAIN, {}))
  ) {
    throw new Error("Runtime V2 supplied inconsistent managed ComfyUI setup paths.");
  }
  fs.mkdirSync(serviceRoot, { recursive: true });
  const metadata = fs.lstatSync(serviceRoot);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("The managed ComfyUI setup status directory is indirect.");
  }
  return serviceRoot;
}

function setupSourceAvailable(): boolean {
  const root = componentPath(repositoryRoot(), "comfyui");
  try {
    const rootMetadata = fs.lstatSync(root);
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) return false;
    return ["main.py", "requirements.txt", "folder_paths.py", "server.py", "comfy/ldm/models/autoencoder.py"].every((name) => {
      const metadata = fs.lstatSync(path.join(root, name));
      return metadata.isFile() && !metadata.isSymbolicLink();
    });
  } catch {
    return false;
  }
}

function writeSetupStatus(config: ComfyUiConfig, phase: "queued" | "error", message: string, submissionId: string): void {
  const serviceRoot = setupStatusAuthority(config);
  const destination = phase === "queued" ? config.statusFile : path.join(serviceRoot, "submission-error.json");
  const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error("The managed ComfyUI setup status path is indirect.");
  }
  const now = new Date().toISOString();
  const payload = `${JSON.stringify({
    phase,
    submissionId,
    message: message.slice(0, 8_000),
    startedAt: now,
    updatedAt: now,
    pid: process.pid,
    step: 0,
    totalSteps: 5,
    detail: null,
    progress: null,
  })}\n`;
  const temporary = path.join(
    serviceRoot,
    `.startup-status-${process.pid}-${randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(temporary, payload, { flag: "wx", mode: 0o600 });
    renameRuntimeFileSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Reserve the existing status channel immediately before the route submits the
 * authenticated Runtime job. This never launches work itself.
 */
export function beginSetup(config: ComfyUiConfig): { started: true; submissionId: string } | { started: false; reason: string } {
  if (!config.managed) {
    return { started: false, reason: "Breadboard is not allowed to manage this ComfyUI." };
  }
  if (!isRuntimeV2ServiceControlConfigured()) {
    return {
      started: false,
      reason: "ComfyUI setup requires the Breadboard Runtime service owner.",
    };
  }
  if (!setupSourceAvailable()) {
    return { started: false, reason: "The ComfyUI source is missing from this install." };
  }
  const status = readSetupStatus(config);
  if (status && !status.stalled && !SETTLED_STARTUP_PHASES.has(status.phase)) {
    return { started: false, reason: "Setup is already running." };
  }
  try {
    const submissionId = randomUUID();
    writeSetupStatus(config, "queued", "Waiting for Runtime to start ComfyUI setup.", submissionId);
    return { started: true, submissionId };
  } catch (error) {
    return {
      started: false,
      reason: error instanceof Error ? error.message : "Setup could not be queued.",
    };
  }
}

/** Keep the polling UI truthful when Runtime rejects the submitted job. */
export function recordSetupSubmissionFailure(config: ComfyUiConfig, submissionId: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : "Runtime rejected ComfyUI setup.";
  try {
    const current = JSON.parse(readStatusText(config.statusFile));
    if (current.phase === "queued" && current.submissionId === submissionId) {
      writeSetupStatus(config, "error", `ComfyUI setup could not start: ${detail}`, submissionId);
    }
  } catch {
    // The route still returns the authoritative Runtime error.
  }
}
