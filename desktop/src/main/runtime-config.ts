import * as crypto from "node:crypto";
import * as path from "node:path";
import { readSettingsJson } from "./settings-json";
import { atomicWriteFile } from "./atomic-file";
export { atomicWriteFile } from "./atomic-file";

/**
 * Typed desktop runtime configuration.
 *
 * Persisted per-install secrets live in `<configDir>/desktop-config.json`
 * (created on first launch, atomic writes, never logged). Per-launch values
 * (ports) are resolved at startup and are not persisted.
 */
export interface PersistentDesktopConfig {
  /** Schema version for the config file + data layout. */
  version: 2;
  /** NextAuth JWT/session secret (per-install random). */
  nextAuthSecret: string;
  /** Loopback Hermes dashboard/WebSocket credential (per-install random). */
  hermesSessionToken: string;
  /** Shared secret between Hermes's Breadboard plugin and the dashboard. */
  hermesToolSecret: string;
  /** Secret for signing short-lived Hermes capability tokens. */
  hermesCapabilitySecret: string;
  /**
   * GBrain was removed; always "disabled". The field and its secret stay in the
   * file because the native runtime still validates both when it reads the
   * desktop config, and "disabled" is what keeps it from minting GBrain URLs.
   */
  gbrainMode: "disabled";
  gbrainAdapterSecret: string;
  /** Local Runtime V2 ownership, explicitly configured external server, or off. */
  comfyUiMode: "disabled" | "managed" | "external";
  /** Server-only base URL used only when comfyUiMode is external. */
  comfyUiExternalUrl: string | null;
  /** UI-TARS browser-operator runtime mode. Additive; default optional. */
  uiTarsMode: "disabled" | "optional" | "required";
  /** Per-install secret for the loopback UI-TARS adapter (never logged). */
  uiTarsAdapterSecret: string;
  /** Parametric CAD service mode. Additive; default optional. */
  cadMode: "disabled" | "optional";
  /** Per-install secret for the loopback CAD service (never logged). */
  cadServiceSecret: string;
  /**
   * ColPali page-retrieval service mode. Additive; default optional.
   *
   * `optional` still does nothing on a machine that never ran
   * `npm run setup:colpali` — there is no interpreter to launch, and document
   * attachments keep being inlined whole.
   */
  colpaliMode: "disabled" | "optional";
  /** Per-install secret for the loopback ColPali service (never logged). */
  colpaliServiceSecret: string;
  /**
   * Local text-humanization service mode. Additive; default local.
   *
   * `local` still does nothing on a machine that never ran
   * `npm run setup:humanizer` — there is no interpreter to launch, and no
   * checkpoint to load even if there were. There is deliberately no remote
   * value: the feature is local rewriting or it is unavailable.
   */
  humanizerMode: "disabled" | "local";
  /** Which device the humanizer asks for. `cuda` fails loudly when absent. */
  humanizerDevice: "auto" | "cuda" | "cpu";
  /** Per-install secret for the loopback humanizer service (never logged). */
  humanizerServiceSecret: string;
  /**
   * Subscription-OAuth proxy (CLIProxyAPI) mode. Additive; default optional.
   *
   * No secret fields here on purpose: the proxy's loopback bearer and
   * management key are file-backed under its home directory, because ChatMock
   * persists the bearer in `providers.json` when a catalog is synced and a
   * freshly minted one would invalidate that stored copy. See
   * `desktop/src/main/cliproxy.ts`.
   */
  cliproxyMode: "disabled" | "optional" | "required";
  /** Optional capabilities. */
  scriberrEnabled: boolean;
  scriberrBaseUrl: string | null;
  /** Private credentials for Breadboard's local Scriberr service. */
  scriberrUsername: string;
  scriberrPassword: string;
  /** Recorded migration source, if a dev checkout was imported. */
  migratedFrom: string | null;
  migrationVersion: number;
}

export interface LaunchPorts {
  dashboard: number;
  chatmock: number;
  /** Internal Hermes loopback port. Never published to the renderer. */
  hermes: number;
  /** Host port where the optional Postiz web/API container is published. */
  postiz: number;
  /** Electron-owned authenticated lifecycle/governor control plane. */
  supervisorControl?: number;
  quartz: number;
  /** Quartz's hot-reload websocket listener (`build --serve --wsPort`). It is
   * opened unconditionally by the Quartz CLI, so it must be allocated too or
   * startup fails with EADDRINUSE when anything else holds the default 3001. */
  quartzWs: number;
  /** UI-TARS adapter loopback port. Optional: only allocated when UI-TARS is enabled. */
  uiTars?: number;
  /** CAD service loopback port. Only allocated when the CAD service is enabled. */
  cad?: number;
  colpali?: number;
  /** Humanizer service loopback port. Only allocated when it is enabled. */
  humanizer?: number;
  /** Subscription proxy loopback port. Only allocated when it is enabled. */
  cliproxy?: number;
  /** Voicebox local speech service. Optional so older test/runtime configs remain valid. */
  voicebox?: number;
  /**
   * Loopback port of the Recall capture engine. Not allocated dynamically: the
   * engine is started by the dashboard rather than the supervisor, and 3030 is
   * the port its own tooling (CLI, MCP server) defaults to, so overriding it
   * would silently break those.
   */
  recall?: number;
}

/**
 * Secrets minted fresh on every launch and never written to disk.
 *
 * Runtime V2 mints service capabilities inside the native authority. The only
 * legacy launch secret retained here authorizes the dashboard to reach that
 * control plane; Electron does not mint service-specific process capabilities.
 */
export interface LaunchSecrets {
  /** Authorizes the dashboard server to acquire service/job leases. */
  supervisorControlToken?: string;
}

export function mintLaunchSecrets(): LaunchSecrets {
  return {
    supervisorControlToken: randomSecret(),
  };
}

export interface DesktopRuntimeConfig {
  persistent: PersistentDesktopConfig;
  ports: LaunchPorts;
  /**
   * Optional so older/simpler callers (and tests that only inspect ports)
   * remain valid. When it is absent the coordinator receives no token, and
   * fails closed: its control endpoints refuse every request.
   */
  launchSecrets?: LaunchSecrets;
}

const CONFIG_FILE = "desktop-config.json";
// Runtime V2 reads at most 64 KiB of plain UTF-8 from this file.
const MAX_DESKTOP_CONFIG_BYTES = 64 * 1024;

function randomSecret(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function defaultPersistentConfig(): PersistentDesktopConfig {
  return {
    version: 2,
    nextAuthSecret: randomSecret(),
    hermesSessionToken: randomSecret(),
    hermesToolSecret: randomSecret(),
    hermesCapabilitySecret: randomSecret(),
    gbrainMode: "disabled",
    gbrainAdapterSecret: randomSecret(24),
    comfyUiMode: "managed",
    comfyUiExternalUrl: null,
    uiTarsMode: "optional",
    uiTarsAdapterSecret: randomSecret(24),
    cadMode: "optional",
    cadServiceSecret: randomSecret(24),
    colpaliMode: "optional",
    colpaliServiceSecret: randomSecret(24),
    humanizerMode: "local",
    humanizerDevice: "auto",
    humanizerServiceSecret: randomSecret(24),
    cliproxyMode: "optional",
    scriberrEnabled: true,
    scriberrBaseUrl: null,
    scriberrUsername: "breadboard",
    scriberrPassword: randomSecret(24),
    migratedFrom: null,
    migrationVersion: 0,
  };
}

export function validatePersistentConfig(
  value: unknown,
): PersistentDesktopConfig {
  if (typeof value !== "object" || value === null) {
    throw new Error("desktop-config.json is not an object");
  }
  const record = value as Record<string, unknown>;
  if (record["version"] !== 1 && record["version"] !== 2) {
    throw new Error("desktop-config.json: unsupported settings version");
  }
  const legacyPrefix = ["open", "harness"].join("");
  // The native reader accepts 32–1024 printable ASCII bytes. Preserve an
  // existing credential on validation failure so the owner can repair it.
  const nativeSecret = (key: string, value: unknown): string => {
    if (typeof value !== "string" || value.length < 32 || value.length > 1024 || /[^!-~]/u.test(value)) {
      throw new Error(`desktop-config.json: "${key}" must contain 32 to 1024 printable ASCII characters without spaces.`);
    }
    return value;
  };
  const backfillSecret = (key: string, legacyKey?: string): string => {
    const current = record[key];
    if (current !== undefined && current !== null && current !== "") return nativeSecret(key, current);
    const legacy = legacyKey ? record[legacyKey] : undefined;
    return legacy === undefined || legacy === null || legacy === "" ? randomSecret() : nativeSecret(key, legacy);
  };
  const rawComfyUiMode = record["comfyUiMode"];
  let comfyUiMode: PersistentDesktopConfig["comfyUiMode"];
  if (rawComfyUiMode === undefined) comfyUiMode = "managed";
  else if (
    rawComfyUiMode === "disabled" ||
    rawComfyUiMode === "managed" ||
    rawComfyUiMode === "external"
  ) {
    comfyUiMode = rawComfyUiMode;
  } else {
    throw new Error('desktop-config.json: invalid "comfyUiMode"');
  }
  const comfyUiExternalUrl = normalizeExternalComfyUiUrl(
    record["comfyUiExternalUrl"],
  );
  if (comfyUiMode === "external" && comfyUiExternalUrl === null) {
    throw new Error(
      'desktop-config.json: "comfyUiExternalUrl" is required in external mode',
    );
  }
  const scriberrEnabled = record["scriberrEnabled"] === true;
  const scriberrBaseUrl = typeof record["scriberrBaseUrl"] === "string" && record["scriberrBaseUrl"] ? record["scriberrBaseUrl"] : null;
  const localScriberr = scriberrEnabled && scriberrBaseUrl === null;
  const username = record["scriberrUsername"];
  if (localScriberr && username !== undefined && username !== null && username !== "" &&
      (typeof username !== "string" || Buffer.byteLength(username) < 3 || Buffer.byteLength(username) > 256 || /\p{Cc}/u.test(username))) {
    throw new Error('desktop-config.json: "scriberrUsername" must contain 3 to 256 bytes without control characters.');
  }
  return {
    version: 2,
    nextAuthSecret: nativeSecret("nextAuthSecret", record["nextAuthSecret"]),
    // Backfill high-entropy secrets for installations created before Hermes
    // became a managed runtime. loadOrCreatePersistentConfig persists the
    // normalized object below.
    hermesSessionToken: backfillSecret("hermesSessionToken"),
    hermesToolSecret: backfillSecret("hermesToolSecret", `${legacyPrefix}ToolSecret`),
    hermesCapabilitySecret: backfillSecret("hermesCapabilitySecret", `${legacyPrefix}CapabilitySecret`),
    // GBrain was removed: every config, whatever it said, is rewritten off.
    gbrainMode: "disabled",
    gbrainAdapterSecret: backfillSecret("gbrainAdapterSecret"),
    comfyUiMode,
    comfyUiExternalUrl,
    // UI-TARS fields backfilled for configs written before they existed.
    uiTarsMode:
      record["uiTarsMode"] === "disabled" || record["uiTarsMode"] === "required"
        ? (record["uiTarsMode"] as "disabled" | "required")
        : "optional",
    uiTarsAdapterSecret:
      typeof record["uiTarsAdapterSecret"] === "string" &&
      record["uiTarsAdapterSecret"].length > 0
        ? (record["uiTarsAdapterSecret"] as string)
        : randomSecret(24),
    // CAD fields backfilled for configs written before the service existed.
    cadMode: record["cadMode"] === "disabled" ? "disabled" : "optional",
    cadServiceSecret:
      typeof record["cadServiceSecret"] === "string" &&
      record["cadServiceSecret"].length > 0
        ? (record["cadServiceSecret"] as string)
        : randomSecret(24),
    // ColPali fields backfilled for configs written before the service existed.
    colpaliMode: record["colpaliMode"] === "disabled" ? "disabled" : "optional",
    colpaliServiceSecret:
      typeof record["colpaliServiceSecret"] === "string" &&
      record["colpaliServiceSecret"].length > 0
        ? (record["colpaliServiceSecret"] as string)
        : randomSecret(24),
    // Humanizer fields backfilled for configs written before the service
    // existed. An install that explicitly turned it off keeps it off.
    humanizerMode:
      record["humanizerMode"] === "disabled" ? "disabled" : "local",
    humanizerDevice:
      record["humanizerDevice"] === "cuda" ||
      record["humanizerDevice"] === "cpu"
        ? (record["humanizerDevice"] as "cuda" | "cpu")
        : "auto",
    humanizerServiceSecret:
      typeof record["humanizerServiceSecret"] === "string" &&
      record["humanizerServiceSecret"].length > 0
        ? (record["humanizerServiceSecret"] as string)
        : randomSecret(24),
    // Backfilled for configs written before the subscription proxy was
    // supervised. Existing installs gain it as `optional`, which is what makes
    // already-connected subscriptions start working without any user action.
    cliproxyMode:
      record["cliproxyMode"] === "disabled" ||
      record["cliproxyMode"] === "required"
        ? (record["cliproxyMode"] as "disabled" | "required")
        : "optional",
    scriberrEnabled,
    scriberrBaseUrl,
    // Backfill a stable, private account for installations created before the
    // native Scriberr sidecar existed. The dashboard registers it only when
    // the dedicated local database contains no users yet.
    scriberrUsername:
      typeof username === "string" && Buffer.byteLength(username) >= 3
        ? username
        : "breadboard",
    scriberrPassword: localScriberr ? backfillSecret("scriberrPassword") :
      typeof record["scriberrPassword"] === "string" &&
      record["scriberrPassword"].length >= 24
        ? (record["scriberrPassword"] as string)
        : randomSecret(24),
    migratedFrom:
      typeof record["migratedFrom"] === "string" &&
      record["migratedFrom"].length > 0
        ? (record["migratedFrom"] as string)
        : null,
    migrationVersion:
      typeof record["migrationVersion"] === "number"
        ? (record["migrationVersion"] as number)
        : 0,
  };
}

export function loadOrCreatePersistentConfig(
  configDir: string,
): PersistentDesktopConfig {
  const file = path.join(configDir, CONFIG_FILE);
  let document: ReturnType<typeof readSettingsJson>;
  try {
    document = readSettingsJson(file, MAX_DESKTOP_CONFIG_BYTES * 2 + 2);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const created = defaultPersistentConfig();
    savePersistentConfig(configDir, created);
    return created;
  }
  const normalized = validatePersistentConfig(document.value);
  if (document.hasByteOrderMark || document.byteLength > MAX_DESKTOP_CONFIG_BYTES ||
      JSON.stringify(document.value) !== JSON.stringify(normalized)) {
    savePersistentConfig(configDir, normalized);
  }
  return normalized;
}

export function savePersistentConfig(
  configDir: string,
  config: PersistentDesktopConfig,
): void {
  let text = JSON.stringify(config, null, 2);
  if (Buffer.byteLength(text) > MAX_DESKTOP_CONFIG_BYTES) text = JSON.stringify(config);
  if (Buffer.byteLength(text) > MAX_DESKTOP_CONFIG_BYTES) throw new Error("desktop-config.json exceeds the native runtime size limit.");
  atomicWriteFile(path.join(configDir, CONFIG_FILE), text);
}

/** Persisted values safe to include in logs/diagnostics — no secrets. */
export function redactedPersistentConfigSummary(
  persistent: PersistentDesktopConfig,
): Record<string, unknown> {
  return {
    version: persistent.version,
    agentRuntime: "hermes",
    gbrainMode: persistent.gbrainMode,
    comfyUiMode: persistent.comfyUiMode,
    uiTarsMode: persistent.uiTarsMode,
    cadMode: persistent.cadMode,
    colpaliMode: persistent.colpaliMode,
    humanizerMode: persistent.humanizerMode,
    humanizerDevice: persistent.humanizerDevice,
    cliproxyMode: persistent.cliproxyMode,
    scriberrEnabled: persistent.scriberrEnabled,
    migratedFrom: persistent.migratedFrom,
    migrationVersion: persistent.migrationVersion,
  };
}

/** Legacy full-config summary retained for non-lifecycle callers during cutover. */
export function redactedConfigSummary(
  config: DesktopRuntimeConfig,
): Record<string, unknown> {
  return {
    ...redactedPersistentConfigSummary(config.persistent),
    // Hermes's port is deliberately omitted: diagnostics are renderer-visible.
    ports: {
      dashboard: config.ports.dashboard,
      chatmock: config.ports.chatmock,
      postiz: config.ports.postiz,
      quartz: config.ports.quartz,
      quartzWs: config.ports.quartzWs,
      ...(config.ports.uiTars ? { uiTars: config.ports.uiTars } : {}),
      ...(config.ports.cad ? { cad: config.ports.cad } : {}),
      ...(config.ports.cliproxy ? { cliproxy: config.ports.cliproxy } : {}),
    },
  };
}

function normalizeExternalComfyUiUrl(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (
    typeof value !== "string" ||
    value.length > 2_048 ||
    /[\s\p{Cc}@?#]/u.test(value)
  ) {
    throw new Error('desktop-config.json: invalid "comfyUiExternalUrl"');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('desktop-config.json: invalid "comfyUiExternalUrl"');
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname
  ) {
    throw new Error('desktop-config.json: invalid "comfyUiExternalUrl"');
  }
  const normalized = parsed.href.replace(/\/+$/u, "");
  if (Buffer.byteLength(normalized) > 2_048) {
    throw new Error('desktop-config.json: invalid "comfyUiExternalUrl"');
  }
  return normalized;
}

/**
 * Redact any known secret values from a log line.
 *
 * `extra` carries the per-launch secrets, which by design are not part of the
 * persisted config but must be redacted exactly as hard.
 */
export function redactSecrets(
  line: string,
  config: PersistentDesktopConfig,
  extra: readonly string[] = [],
): string {
  let out = line;
  for (const secret of [
    ...extra,
    config.nextAuthSecret,
    config.hermesSessionToken,
    config.hermesToolSecret,
    config.hermesCapabilitySecret,
    config.gbrainAdapterSecret,
    config.uiTarsAdapterSecret,
    config.cadServiceSecret,
    config.humanizerServiceSecret,
    config.scriberrPassword,
  ]) {
    if (secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  return out;
}
