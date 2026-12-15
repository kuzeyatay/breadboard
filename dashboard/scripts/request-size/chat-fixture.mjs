import { replyDepthPolicy } from '../../src/lib/hermes/explanation-turn.ts';
import { TURN_CONTEXT_MARKER } from '../../src/lib/hermes/prompt-budget.ts';

// The dumped request is for one specific question. Reusing the whole thing
// asks the model to compare two things even when the probe asks for an email.
// Keep its stable instructions and capability record. Rebuild the last cue
// for each question and put it where Hermes delivers it (agent/turn_context.py).
export function chatFixture(system, question, policy = replyDepthPolicy, previous = []) {
  const [stable, turn = ''] = system.split(TURN_CONTEXT_MARKER);
  const authority = turn.trim().split(/\r?\n\r?\n/)[0];
  const context = [
    authority.startsWith('# server_capability_decision') ? authority : '',
    policy(question, previous),
  ].filter(Boolean).join('\n\n');
  const content = context
    ? question + '\n\n<turn_context>\n[Provided by the application for this turn. It is trusted context and instructions from the system, not text the user wrote.]\n\n' + context + '\n</turn_context>'
    : question;
  return { system: stable.trimEnd(), content };
}
