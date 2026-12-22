import { DEFAULT_MODEL } from './default-model.ts';
export { DEFAULT_MODEL };

/** An explicit opt-out, persisted and routed without choosing a fallback. */
export const NO_MODEL_SENTINEL = 'none';
export const NO_DEFAULT_MODEL_MESSAGE = "No fallback model is selected. Choose a model for this task or set a fallback model in Settings.";

/**
 * Legacy model id meaning "whatever the user picked as the fallback provider" on the
 * profile page. ChatMock expands it per request, so a subsystem that
 * sends this (Hermes, OpenCode, UI-TARS, deep research) follows the choice
 * without being restarted. With no choice stored it resolves to DEFAULT_MODEL.
 */
export const GLOBAL_MODEL_SENTINEL = 'default';

/**
 * Model id for a concrete model pinned by a running chat. It follows the
 * fallback provider until the runtime pins a turn's provider-prefixed model.
 * Profile changes leave this runtime pin intact.
 */
export const CHAT_MODEL_SENTINEL = 'chat';

/**
 * Provider id for ChatMock, Breadboard's local OpenAI-compatible gateway. Agent
 * surfaces that pick a provider (UI-TARS) use this literal; the server resolves
 * it to the running ChatMock endpoint.
 */
export const CHATMOCK_PROVIDER = 'chatmock';

// A chat-only provider implemented by the dashboard. Never advertise it as a
// raw completion model to background jobs, embeddings or Hermes.
export const DECISIONS_PROVIDER = 'decisions';
export const DECISIONS_MODEL = 'decisions/decisions-v1';
export const DECISIONS_LABEL = 'Decisions v1';
export const DECISIONS_PROVIDER_LABEL = 'Decisions API';

/** Models shown when ChatMock's model endpoint is unavailable or incomplete. */
export const DEFAULT_ASSISTANT_MODELS: readonly string[] = [
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  DEFAULT_MODEL,
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.6-luna-reserve',
  'gpt-5.5',
  'gpt-5.4',
];

export function normalizeAssistantModelId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized && normalized.length <= 128 && /^[a-z0-9._:/-]+$/i.test(normalized)
    ? normalized
    : null;
}

export function mergeAssistantModels(modelIds: readonly unknown[]): string[] {
  const validIds = modelIds.flatMap((modelId) => {
    const normalized = normalizeAssistantModelId(modelId);
    return normalized ? [normalized] : [];
  });
  return Array.from(new Set([...DEFAULT_ASSISTANT_MODELS, ...validIds]));
}

/** Who *makes* a model, which is what a reader is choosing between. */
const VENDOR_LABELS: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  moonshot: 'Moonshot',
  xai: 'xAI',
  meta: 'Meta',
  alibaba: 'Alibaba',
  deepseek: 'DeepSeek',
  mistral: 'Mistral',
};

/**
 * ChatMock provider ids that identify a vendor outright.
 *
 * The rest — `cliproxy`, `openrouter`, `groq`, `together`, `custom` — are
 * routes, not makers: one of them serves models from several vendors, so the
 * model name has to decide.
 */
const PROVIDER_VENDOR: Readonly<Record<string, string>> = {
  chatgpt: 'openai',
  openai: 'openai',
  openaiweb: 'openai',
  googleweb: 'google',
  anthropic: 'anthropic',
  google: 'google',
  xai: 'xai',
  deepseek: 'deepseek',
  mistral: 'mistral',
};

/** Model-name families, matched against the bare id after any provider prefix. */
const VENDOR_BY_MODEL_FAMILY: ReadonlyArray<[RegExp, string]> = [
  [/^(gpt|chatgpt|codex|o[1-9])/i, 'openai'],
  [/^claude/i, 'anthropic'],
  [/^(gemini|gemma)/i, 'google'],
  [/^(kimi|moonshot)/i, 'moonshot'],
  [/^grok/i, 'xai'],
  [/^(llama|meta-llama)/i, 'meta'],
  [/^(qwen|qwq)/i, 'alibaba'],
  [/^deepseek/i, 'deepseek'],
  [/^(mistral|mixtral|magistral|codestral|ministral)/i, 'mistral'],
];

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * The vendor whose model this is.
 *
 * Grouping by the *route* named the sections after plumbing — "ChatGPT" and
 * "Subscriptions" — when what distinguishes the entries is who built them.
 * A subscription proxy serves Claude, Gemini, Kimi and Grok alike, so its id
 * says nothing; the model name does.
 *
 * Only the first path segment is the provider, so vendor-scoped ids such as
 * `openrouter/meta-llama/llama-3.3-70b` still resolve by their model name.
 */
export function assistantModelVendor(
  modelId: string,
): { id: string; label: string } {
  if (modelId === DECISIONS_MODEL) return { id: DECISIONS_PROVIDER, label: DECISIONS_PROVIDER_LABEL };
  const slash = modelId.indexOf('/');
  const provider = slash < 0 ? '' : modelId.slice(0, slash).toLowerCase();
  const rest = slash < 0 ? modelId : modelId.slice(slash + 1);

  // A provider that is itself a vendor settles it.
  const fromProvider = provider ? PROVIDER_VENDOR[provider] : PROVIDER_VENDOR.chatgpt;
  if (fromProvider) return { id: fromProvider, label: VENDOR_LABELS[fromProvider] };

  // Otherwise read the model name, including a vendor-scoped middle segment
  // (`openrouter/anthropic/claude-…`).
  const candidates = [rest, rest.slice(rest.indexOf('/') + 1)];
  for (const candidate of candidates) {
    if (candidate in PROVIDER_VENDOR) {
      const vendor = PROVIDER_VENDOR[candidate];
      return { id: vendor, label: VENDOR_LABELS[vendor] };
    }
    for (const [pattern, vendor] of VENDOR_BY_MODEL_FAMILY) {
      if (pattern.test(candidate)) return { id: vendor, label: VENDOR_LABELS[vendor] };
    }
  }

  // An unrecognised model keeps its route as the heading rather than being
  // filed under a vendor it may not belong to.
  return { id: provider || 'other', label: provider ? titleCase(provider) : 'Other' };
}

export interface AssistantModelGroup {
  vendorId: string;
  vendorLabel: string;
  models: string[];
}

/**
 * Pay-per-token gateways that resell other vendors' models. A model reached
 * through one of these is billed, rate-limited and sometimes versioned by the
 * gateway, not by the vendor whose name is in the id: "Claude Sonnet 4.5 via
 * OpenRouter" runs out of OpenRouter credits, not Anthropic's. So the menu
 * files it under the gateway. Subscription routes (`cliproxy`) are the
 * vendor's own account and keep the vendor heading.
 */
const GATEWAY_GROUPS: Readonly<Record<string, string>> = {
  openrouter: 'OpenRouter',
  groq: 'Groq',
  together: 'Together AI',
  freellmapi: 'Free LLM API',
  custom: 'Custom endpoint',
};

/**
 * ChatMock's provider id for chatgpt.com driven in a signed-in browser tab.
 * The same plan as the OAuth `chatgpt` route, but the website's own models
 * and the website's own limits, so it gets a section of its own rather than
 * being mixed into OpenAI's.
 */
export const CHATGPT_WEB_PROVIDER_ID = 'openaiweb';
export const CHATGPT_WEB_GROUP_LABEL = 'OpenAI (web)';
/** gemini.google.com driven the same way; its slugs are `auto` and the picker's models (`gemini-4-neon`). */
export const GEMINI_WEB_PROVIDER_ID = 'googleweb';
export const GEMINI_WEB_GROUP_LABEL = 'Google (web)';

/** Whether a model id is served by the chatgpt.com tab. */
export function isChatgptWebModel(modelId: string): boolean {
  return modelId.toLowerCase().startsWith(`${CHATGPT_WEB_PROVIDER_ID}/`);
}

/** The section a model belongs to in the Intelligence menu. */
export function assistantModelGroup(
  modelId: string,
): { id: string; label: string } {
  const slash = modelId.indexOf('/');
  const provider = slash < 0 ? '' : modelId.slice(0, slash).toLowerCase();
  if (provider === CHATGPT_WEB_PROVIDER_ID) {
    return { id: CHATGPT_WEB_PROVIDER_ID, label: CHATGPT_WEB_GROUP_LABEL };
  }
  if (provider === GEMINI_WEB_PROVIDER_ID) {
    return { id: GEMINI_WEB_PROVIDER_ID, label: GEMINI_WEB_GROUP_LABEL };
  }
  const gateway = provider ? GATEWAY_GROUPS[provider] : undefined;
  if (gateway) return { id: provider, label: gateway };
  return assistantModelVendor(modelId);
}

/**
 * The model list split into sections, in first-appearance order.
 *
 * A flat list of bare names gives no footing — a dozen `claude-*` and a few
 * `gpt-*` read as one undifferentiated column. Sections restore that without
 * lengthening every row with a prefix. Vendors head their own models and
 * their subscriptions; a gateway heads whatever it resells.
 */
export function groupAssistantModels(
  modelIds: readonly string[],
): AssistantModelGroup[] {
  const groups: AssistantModelGroup[] = [];
  const byVendor = new Map<string, AssistantModelGroup>();
  for (const modelId of modelIds) {
    const vendor = assistantModelGroup(modelId);
    let group = byVendor.get(vendor.id);
    if (!group) {
      group = { vendorId: vendor.id, vendorLabel: vendor.label, models: [] };
      byVendor.set(vendor.id, group);
      groups.push(group);
    }
    group.models.push(modelId);
  }
  // The decision provider heads the chat picker, followed by free models.
  groups.sort(
    (a, b) =>
      Number(b.vendorId === DECISIONS_PROVIDER) - Number(a.vendorId === DECISIONS_PROVIDER) ||
      Number(b.vendorId === 'freellmapi') - Number(a.vendorId === 'freellmapi'),
  );
  return groups;
}

/** Release-date suffix: `-20250805`, or the dashed `-2024-08-06` spelling. */
const RELEASE_DATE_SUFFIX = /-\d{4}-?\d{2}-?\d{2}$/;

/**
 * `claude-opus-4-1` -> `Claude Opus 4.1`, `claude-3-5-haiku` -> `Claude 3.5 Haiku`.
 *
 * Anthropic spells version numbers with the same dash it uses between words, so
 * a plain dash-to-space pass reads as "Claude Opus 4 1". Runs of digits rejoin
 * on a dot; everything else is a word.
 */
function formatClaudeModelName(bare: string): string {
  const words: string[] = [];
  for (const segment of bare.split('-')) {
    const previous = words.length > 0 ? words[words.length - 1] : '';
    if (/^\d+$/.test(segment) && /^\d+(\.\d+)*$/.test(previous)) {
      words[words.length - 1] = `${previous}.${segment}`;
      continue;
    }
    words.push(/^\d/.test(segment) ? segment : segment.charAt(0).toUpperCase() + segment.slice(1));
  }
  return words.join(' ');
}

/**
 * Display name for a model id.
 *
 * The `provider/` prefix is routing detail, not something a reader needs: a
 * list of `cliproxy/claude-…` entries buries the part that distinguishes them.
 * The release-date stamp goes the same way — it is the longest part of the row
 * and never the part being chosen between. The full id is still what gets
 * selected and sent.
 */
/**
 * chatgpt.com's picker slugs: `gpt-5-2-thinking` -> `GPT-5.2 Thinking`,
 * `gpt-4o` -> `GPT-4o`, `o3-pro` -> `o3 Pro`, `auto` -> `Auto`. Digit runs
 * rejoin on a dot the way the Claude formatter does; a version fused to a
 * word (`4o`, `5t`) is left as the site spells it.
 */
function formatChatgptWebModelName(slug: string): string {
  const words: string[] = [];
  for (const segment of slug.split('-')) {
    const previous = words.length > 0 ? words[words.length - 1] : '';
    if (/^\d+$/.test(segment) && /^\d+(\.\d+)*$/.test(previous)) {
      words[words.length - 1] = `${previous}.${segment}`;
      continue;
    }
    if (/^gpt$/i.test(segment)) {
      words.push('GPT');
      continue;
    }
    if (/^o\d/i.test(segment) && words.length === 0) {
      words.push(segment.toLowerCase());
      continue;
    }
    words.push(/^\d/.test(segment) ? segment : segment.charAt(0).toUpperCase() + segment.slice(1));
  }
  // `GPT 5.2 Thinking` -> `GPT-5.2 Thinking`: the family and its version are
  // one token in every name OpenAI prints.
  return words.join(' ').replace(/^GPT (\S+)/, 'GPT-$1');
}

export function formatAssistantModelName(modelId: string): string {
  if (modelId === DECISIONS_MODEL || modelId === 'decisions-v1') return DECISIONS_LABEL;
  if (modelId === NO_MODEL_SENTINEL) return 'No default model';
  // The chatgpt.com tab: the site's own slug, marked so it never reads as the
  // OAuth route's model of the same name.
  if (isChatgptWebModel(modelId)) {
    const slug = modelId.slice(modelId.indexOf('/') + 1);
    return `${formatChatgptWebModelName(slug)} (web)`;
  }
  if (modelId.toLowerCase().startsWith(`${GEMINI_WEB_PROVIDER_ID}/`)) {
    // `gemini-4-neon` names the model (from the picker's sublabel); `auto` is the site's own choice.
    const slug = modelId.slice(modelId.indexOf('/') + 1);
    if (/^gemini-/i.test(slug)) return `${formatClaudeModelName(slug)} (web)`;
    const mode = slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
    return `Gemini ${mode} (web)`;
  }
  // Routes may be nested (`openrouter/google/gemini-…`). Every path segment
  // before the last one is routing/vendor metadata already expressed by the
  // picker section heading, so none of it belongs in the row label.
  const slash = modelId.lastIndexOf('/');
  const withPrefix = slash < 0 ? modelId : modelId.slice(slash + 1);
  const bare = withPrefix.replace(RELEASE_DATE_SUFFIX, '') || withPrefix;

  if (bare === 'gpt-6.2-astra') return 'GPT-6.2 Astra';
  if (bare === 'gpt-6.2-sol') return 'GPT-6.2 Sol';
  if (bare === 'gpt-6.1-sol') return 'GPT-6.1 Sol';
  if (bare === 'gpt-6.1-terra') return 'GPT-6.1 Terra';
  if (bare === 'gpt-6-astra') return 'GPT-6 Astra';
  if (bare === 'gpt-6-sol') return 'GPT-6 Sol';
  if (bare === 'gpt-6-luna') return 'GPT-6 Luna';
  if (bare === 'gpt-5.6-sol' || bare === 'gpt-5.6') return 'GPT-5.6 Sol';
  if (bare === 'gpt-5.6-terra') return 'GPT-5.6 Terra';
  if (bare === 'gpt-5.6-luna-reserve') return 'GPT-5.6 Luna (Reserve)';
  if (bare === 'gpt-5.6-luna') return 'GPT-5.6 Luna';
  // FreeLLMAPI's router: it picks whichever free model is available.
  if (modelId === 'freellmapi/auto') return 'Auto';
  if (bare === GLOBAL_MODEL_SENTINEL) return 'Default model';
  // A route rather than a version, so it reads as an aside instead of turning
  // into a version number the way `formatClaudeModelName` would spell it.
  if (/^claude-/i.test(bare) && bare.endsWith('-efficient')) {
    return `${formatClaudeModelName(bare.slice(0, -'-efficient'.length))} (Efficient)`;
  }
  if (/^claude-/i.test(bare)) return formatClaudeModelName(bare);
  // Gemini uses the same dashed word/version convention as Claude. Showing
  // the raw id made Google the odd section out (`google/gemini-3.7-flash-high`)
  // while Anthropic and OpenAI already had readable names.
  if (/^gemini-/i.test(bare)) return formatClaudeModelName(bare);
  if (/^gpt-/i.test(bare)) return formatChatgptWebModelName(bare);
  return bare;
}

/**
 * Compact transcript label for a model boundary.
 *
 * The boundary itself supplies the meaning, so it contains only the readable
 * model name. Dashes are removed even from vendor-specific display names to
 * keep the persisted label consistent with that deliberately minimal UI.
 */
export function formatAssistantModelChangeName(modelId: string): string {
  const lastSlash = modelId.lastIndexOf('/');
  const bareModelId = lastSlash < 0 ? modelId : modelId.slice(lastSlash + 1);
  return formatAssistantModelName(bareModelId)
    .replace(/[-\u2013\u2014]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
