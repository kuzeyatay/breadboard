// CLIProxy's public Antigravity catalog can move ahead of the quota report's
// internal names. These public models currently consume the same tiered quota
// window returned by fetchAvailableModels under the older internal key.
const ANTIGRAVITY_QUOTA_MODEL_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "gemini-3.7-flash-high": ["gemini-3.7-flash-tiered"],
  // Live fetchAvailableModels (2026-11-09) lists no "-high" or "-n" entry;
  // the bucket Google spends for 3.8 flash is "gemini-3.8-flash-tiered".
  "gemini-3.8-flash-high": ["gemini-3.8-flash-tiered", "gemini-3.7-flash-tiered"],
};

export interface GoogleUsageLimitWindow {
  used_percent: number;
  resets_in_seconds?: number;
}

export interface GoogleUsageLimitAccount {
  account: string;
  limit: GoogleUsageLimitWindow;
}

export interface GoogleUsageLimitsPayload {
  provider: "google";
  available: boolean;
  captured_at: string;
  model: string;
  accounts: GoogleUsageLimitAccount[];
  error?: string;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The upstream model id behind a public `cliproxy/<model>` id. */
export function antigravityModelId(modelId: string): string | null {
  const normalized = modelId.trim();
  if (!normalized.toLowerCase().startsWith("cliproxy/")) return null;
  const bare = normalized.slice(normalized.indexOf("/") + 1).trim();
  return /^(?:gemini|gemma)[a-z0-9._-]*$/i.test(bare) ? bare : null;
}

/**
 * Read one model's quota entry without depending on the rest of Google's
 * internal model-catalog shape. Antigravity reports a fraction remaining, so
 * the progress bar uses its complement as the percentage consumed.
 */
export function googleLimitWindowFromModels(
  payload: unknown,
  model: string,
  capturedAt: Date,
): GoogleUsageLimitWindow | null {
  if (!payload || typeof payload !== "object") return null;
  const models = (payload as { models?: unknown }).models;
  if (!models || typeof models !== "object" || Array.isArray(models)) return null;

  const normalizedModel = model.toLowerCase();
  const candidates = [
    normalizedModel,
    ...(ANTIGRAVITY_QUOTA_MODEL_ALIASES[normalizedModel] ?? []),
  ];
  const modelsByName = new Map(
    Object.entries(models as Record<string, unknown>).map(([name, value]) => [
      name.toLowerCase(),
      value,
    ]),
  );
  // The public name, the name Google serves it as, and the internal quota
  // key can all be listed. Only the first one used to be read: an untouched
  // bucket under the public name pinned the ring at 100% while the served
  // model's quota drained. Report the lowest remaining among them.
  let quotaInfo: object | null = null;
  let remaining: number | null = null;
  for (const candidate of new Set(candidates)) {
    const entry = modelsByName.get(candidate);
    const info = entry && typeof entry === "object" ? (entry as { quotaInfo?: unknown }).quotaInfo : null;
    if (!info || typeof info !== "object") continue;
    const fraction = finiteNumber((info as { remainingFraction?: unknown }).remainingFraction);
    if (fraction === null || (remaining !== null && fraction >= remaining)) continue;
    quotaInfo = info;
    remaining = fraction;
  }
  if (!quotaInfo || remaining === null) return null;

  const clampedRemaining = Math.min(1, Math.max(0, remaining));
  const limit: GoogleUsageLimitWindow = {
    used_percent: (1 - clampedRemaining) * 100,
  };
  const resetTime = text((quotaInfo as { resetTime?: unknown }).resetTime);
  const resetMs = resetTime ? Date.parse(resetTime) : Number.NaN;
  if (Number.isFinite(resetMs)) {
    limit.resets_in_seconds = Math.max(
      0,
      Math.floor((resetMs - capturedAt.getTime()) / 1000),
    );
  }
  return limit;
}

/** Fetch Google-reported model quota for every connected Antigravity account. */
export async function readGoogleUsageLimits(
  publicModelId: string,
  capturedAt = new Date(),
): Promise<GoogleUsageLimitsPayload> {
  const model = antigravityModelId(publicModelId);
  if (!model) {
    return {
      provider: "google",
      available: false,
      captured_at: capturedAt.toISOString(),
      model: publicModelId,
      accounts: [],
      error: "This Google model is not served by the connected subscription.",
    };
  }

  // This used to read the quota with the proxy's Antigravity OAuth token,
  // calling Google's internal endpoint from Breadboard. The Antigravity terms
  // (6a) forbid using its credentials in third-party software, and Gemini now
  // runs through the official CLI (chatmock antigravity_cli), which reports no
  // quota. So there is nothing compliant to read.
  return {
    provider: "google",
    available: false,
    captured_at: capturedAt.toISOString(),
    model,
    accounts: [],
    error: "Gemini runs through the Antigravity CLI, which does not report quota.",
  };
}
