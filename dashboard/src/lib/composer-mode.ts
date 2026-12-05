export type ComposerMode = 'goal' | 'plan';

const LEADING_COMMANDS = /^(?:\/[a-z0-9][a-z0-9_.:-]*(?:\s+|$))+/i;

export function composerMode(value: string): ComposerMode | null {
  const commands = value.trimStart().match(LEADING_COMMANDS)?.[0].trim().toLowerCase().split(/\s+/) ?? [];
  if (commands.some(isPlanSelector)) return 'plan';
  if (commands.includes('/goal')) return 'goal';
  return null;
}

export function isPlanSelector(token: string): boolean {
  return /^\/(?:skill:)?plan(?:-mode)?$/i.test(token);
}

export function selectedPlanMode(text: string): boolean | undefined {
  if (/^\s*\/default(?:\s|$)/i.test(text)) return false;
  if (composerMode(text) === 'plan') return true;
  return undefined;
}

/** Mode controls and planning follow-ups must reach chat before specialist launchers. */
export function routesToPlanChat(text: string, messages: readonly { role: string; planMode?: boolean }[]): boolean {
  return selectedPlanMode(text) !== undefined ||
    messages.findLast(message => message.role === 'user' && typeof message.planMode === 'boolean')?.planMode === true;
}

/** Modes travel with the draft through the normal send, queue and restore paths. */
export function toggleComposerMode(value: string, mode: ComposerMode): string {
  const leading = value.match(LEADING_COMMANDS)?.[0] ?? '';
  const otherCommands = leading.trim().split(/\s+/)
    .filter((token) => token && token.toLowerCase() !== '/goal' && !isPlanSelector(token));
  const body = value.slice(leading.length);
  const commands = composerMode(value) === mode ? otherCommands : [`/${mode}`, ...otherCommands];
  return commands.length ? `${commands.join(' ')} ${body}` : body;
}
