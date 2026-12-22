import { PROMPT_GESTURE_INSTRUCTIONS } from "./../system-prompts/feature-defaults.ts";
import { renderPromptTemplate } from "./../system-prompts/template.ts";
import type { GestureControl } from '../speech/clap/preferences.ts';
/** Direct shortcuts remain available; free-form instructions run through the agent. */
export const CLAP_PAGES = {
  calendar: { label: 'Calendar', href: '/plan?view=calendar' },
  plan: { label: 'Plan', href: '/plan' },
  dashboard: { label: 'Terminal', href: '/terminal' },
  profile: { label: 'Settings', href: '/settings' },
  timer: { label: 'Work timer', href: '/pomodoro' },
  workflows: { label: 'Workflows', href: '/workflows' },
  knowledge: { label: 'Knowledge', href: '/knowledge' },
} as const;

export type ClapAction =
  | { kind: 'dictation' }
  | { kind: 'workflow'; workflowId: string; name: string }
  | { kind: 'voice' }
  | { kind: 'page'; page: keyof typeof CLAP_PAGES }
  | { kind: 'music'; operation: 'random' | 'play' | 'pause' | 'resume' | 'next' | 'previous'; query?: string; trackUri?: string }
  | { kind: 'assistant'; prompt: string };

export interface ClapActionSettings { prompt: string; action: ClapAction }
export const DEFAULT_CLAP_ACTION: ClapActionSettings = {
  prompt: 'Start dictation', action: { kind: 'dictation' },
};
// Verified Spotify single release: https://open.spotify.com/track/4EsRpVBBKiqOZ67DJj0QHF
export const DEFAULT_SNAP_ACTION: ClapActionSettings = {
  prompt: 'Play Snap by manifest on Spotify',
  action: { kind: 'music', operation: 'play', query: 'Snap by manifest', trackUri: 'spotify:track:4EsRpVBBKiqOZ67DJj0QHF' },
};
export const MAX_CLAP_PROMPT = 1_000;

/** Resolve standalone shortcuts; leave compound or unfamiliar tasks intact for the agent. */
export function actionForGesturePrompt(prompt: string): ClapAction {
  const task = prompt.trim();
  const normalized = task.toLowerCase().replace(/[.!]+$/, '').replace(/^please\s+/, '');
  if (/^(?:open|start|launch)(?: the| my)? voice(?: assistant| mode)?$/.test(normalized)) return { kind: 'voice' };
  if (/^(?:start|open)(?: the)? dictation$/.test(normalized)) return { kind: 'dictation' };
  for (const [page, { label }] of Object.entries(CLAP_PAGES)) {
    // The page's older name still opens it: "open dashboard" is the Terminal.
    if ([label.toLowerCase(), page].some((name) => [`open ${name}`, `open my ${name}`, `open the ${name}`].includes(normalized)))
      return { kind: 'page', page: page as keyof typeof CLAP_PAGES };
  }
  if (/^play snap by manifest(?: on spotify)?$/.test(normalized)) return { ...DEFAULT_SNAP_ACTION.action };
  if (/^play a random (?:song|track)(?: on spotify)?$/.test(normalized)) return { kind: 'music', operation: 'random' };
  const transport = /^(pause|resume|next|previous)(?: spotify| song| track| music)?$/.exec(normalized);
  if (transport) return { kind: 'music', operation: transport[1] as 'pause' | 'resume' | 'next' | 'previous' };
  const music = /^(?:please\s+)?play\s+(?:(?:the\s+)?(?:song|track)\s+)?(.+?)(?:\s+on spotify)?[.!]*$/i.exec(task);
  if (music && music[1].length <= 200 && /(?:\b(?:song|track|by)\b|on spotify[.!]*$)/i.test(task) && !/\b(?:and|then)\b|[;\n]/i.test(task))
    return { kind: 'music', operation: 'play', query: music[1] };
  return { kind: 'assistant', prompt: task };
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

export function parseClapAction(value: unknown): ClapAction | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const keys = Object.keys(row);
  if (row.kind === 'dictation' && keys.length === 1) return { kind: 'dictation' };
  if (row.kind === 'workflow' && keys.length === 3 && typeof row.workflowId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(row.workflowId) && text(row.name, 200)) return { kind: 'workflow', workflowId: row.workflowId, name: row.name.trim() };
  if (row.kind === 'voice' && keys.length === 1) return { kind: 'voice' };
  if (row.kind === 'page' && keys.length === 2 && typeof row.page === 'string' && Object.hasOwn(CLAP_PAGES, row.page)) {
    return { kind: 'page', page: row.page as keyof typeof CLAP_PAGES };
  }
  if (row.kind === 'assistant' && keys.length === 2 && text(row.prompt, MAX_CLAP_PROMPT)) {
    return { kind: 'assistant', prompt: row.prompt.trim() };
  }
  if (row.kind !== 'music' || !keys.every(key => ['kind', 'operation', 'query', 'trackUri'].includes(key))) return null;
  if (!['random', 'play', 'pause', 'resume', 'next', 'previous'].includes(String(row.operation))) return null;
  if (row.operation === 'play' && !text(row.query, 200)) return null;
  if (row.query !== undefined && (!['random', 'play'].includes(String(row.operation)) || !text(row.query, 200))) return null;
  if (row.trackUri !== undefined && (row.operation !== 'play' || typeof row.trackUri !== 'string' || !/^spotify:track:[A-Za-z0-9]{22}$/.test(row.trackUri))) return null;
  return { kind: 'music', operation: row.operation as Extract<ClapAction, { kind: 'music' }>['operation'], ...(row.query ? { query: String(row.query).trim() } : {}), ...(typeof row.trackUri === 'string' ? { trackUri: row.trackUri } : {}) };
}

export function parseClapSettings(value: unknown): ClapActionSettings | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const action = parseClapAction(row.action);
  return action && text(row.prompt, MAX_CLAP_PROMPT) ? { prompt: row.prompt.trim(), action } : null;
}

export function describeClapAction(action: ClapAction): string {
  if (action.kind === 'dictation') return 'Open a new tab and start dictation. Your draft is never submitted automatically.';
  if (action.kind === 'workflow') return `Review and run “${action.name}”. Confirmation is required.`;
  if (action.kind === 'voice') return 'Open the voice assistant in a new tab and say hello.';
  if (action.kind === 'page') return `Open ${CLAP_PAGES[action.page].label}.`;
  if (action.kind === 'assistant') return `Ask the AI agent: ${action.prompt}`;
  if (action.operation === 'random') return action.query
    ? `Play a random Spotify song matching “${action.query}”.`
    : 'Play a random song from your Spotify Liked Songs.';
  if (action.operation === 'play') return action.trackUri ? `Play “${action.query}” on Spotify.` : `Play the best Spotify match for “${action.query}”.`;
  return { pause: 'Pause Spotify.', resume: 'Resume Spotify.', next: 'Play the next Spotify song.', previous: 'Play the previous Spotify song.' }[action.operation];
}

export function clapInterpretationMessages(prompt: string, control: GestureControl = 'clap', systemPrompt = PROMPT_GESTURE_INSTRUCTIONS): Array<{ role: 'system' | 'user'; content: string }> {
  return [
    { role: 'system', content: renderPromptTemplate(systemPrompt, { "gesture": String(control === 'snap' ? 'finger-snap' : 'clap') }) },
    { role: 'user', content: prompt },
  ];
}

export function parseClapInterpretation(raw: string): { action: ClapAction } | { clarification: string } | null {
  try {
    const value = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 1) return null;
    const action = parseClapAction(value.action);
    if (action?.kind === 'assistant') return { action };
    return text(value.clarification, 400) ? { clarification: value.clarification.trim() } : null;
  } catch { return null; }
}
