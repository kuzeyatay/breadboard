import * as path from "node:path";
import { readBoundedFile } from "./settings-json";
import type { RuntimeLaunchMode } from "./runtime-process";

export const SERVICE_MANIFEST_RELATIVE_PATH = path.join(
  "runtime-v2",
  "manifests",
  "services.json",
);

/**
 * Runtime V2 readiness timeouts are bounded to seven days by the manifest
 * validator. The native controller waits for critical services in sequence.
 */
export const MAX_SERVICE_READINESS_TIMEOUT_MS = 7 * 24 * 60 * 60_000;
export const RUNTIME_STARTUP_GRACE_MS = 30_000;
// MAX_MANIFEST_ENTRIES in runtime-protocol.
const MAX_MANIFEST_SERVICES = 256;
export const MAX_RUNTIME_STARTUP_TIMEOUT_MS =
  MAX_MANIFEST_SERVICES * MAX_SERVICE_READINESS_TIMEOUT_MS + RUNTIME_STARTUP_GRACE_MS;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function serviceId(service: Record<string, unknown>, index: number): string {
  const id = service["id"];
  return typeof id === "string" && id.length > 0 ? id : `services[${index}]`;
}

function supportsMode(service: Record<string, unknown>, mode: RuntimeLaunchMode): boolean {
  const profiles = service["launchProfiles"];
  if (!Array.isArray(profiles)) return false;
  return profiles.some(
    (profile) =>
      isRecord(profile) &&
      Array.isArray(profile["modes"]) &&
      profile["modes"].includes(mode),
  );
}

/**
 * Derive Electron's one Runtime V2 startup deadline from the same manifest the
 * native owner will enforce. bootstrap_wait_services includes required eager
 * services and their dependencies. bootstrap waits once per eager member.
 */
export function runtimeInitialStartupTimeoutMs(
  runtimeRoot: string,
  mode: RuntimeLaunchMode,
): number {
  const manifestPath = path.join(runtimeRoot, SERVICE_MANIFEST_RELATIVE_PATH);
  let value: unknown;
  try {
    // The native service-manifest parser enforces MAX_REQUEST_BODY_BYTES.
    const bytes = readBoundedFile(manifestPath, 256 * 1024);
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)) as unknown;
  } catch (error) {
    const reason = error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot derive Runtime V2 startup deadline from ${manifestPath}: ${reason}`);
  }

  if (!isRecord(value) || !Array.isArray(value["services"])) {
    throw new Error("Runtime V2 service manifest cannot derive an initial startup deadline.");
  }

  if (value["services"].length > MAX_MANIFEST_SERVICES) {
    throw new Error("Runtime V2 service manifest exceeds the supported service count.");
  }
  const services = new Map<string, Record<string, unknown>>();
  const pending: string[] = [];
  for (const [index, candidate] of value["services"].entries()) {
    if (!isRecord(candidate)) {
      throw new Error(`Runtime V2 services[${index}] is invalid.`);
    }
    const id = serviceId(candidate, index);
    services.set(id, candidate);
    if (candidate["requirement"] === "required" && candidate["startupPolicy"] === "eager") pending.push(id);
  }
  if (pending.length === 0) throw new Error(`Runtime V2 has no required eager service for ${mode} startup.`);

  const visited = new Set<string>();
  let total = RUNTIME_STARTUP_GRACE_MS;
  while (pending.length) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const candidate = services.get(id);
    if (!candidate) throw new Error(`Runtime V2 startup dependency ${id} is missing.`);
    const dependencies: unknown = candidate["dependencies"] ?? [];
    if (!Array.isArray(dependencies) || !dependencies.every(d => typeof d === "string")) {
      throw new Error(`Runtime V2 service ${id} has invalid startup dependencies.`);
    }
    for (const dependency of dependencies) pending.push(dependency);
    if (candidate["startupPolicy"] !== "eager") continue;
    if (!supportsMode(candidate, mode)) {
      throw new Error(`Required eager Runtime V2 service ${id} has no ${mode} launch profile.`);
    }

    const readiness = candidate["readiness"];
    const timeout = isRecord(readiness) ? readiness["startupTimeoutMs"] : undefined;
    if (
      !Number.isSafeInteger(timeout) ||
      (timeout as number) < 1 ||
      (timeout as number) > MAX_SERVICE_READINESS_TIMEOUT_MS
    ) {
      throw new Error(`Required eager Runtime V2 service ${id} has an invalid startup deadline.`);
    }
    total += timeout as number;
  }

  return total;
}
