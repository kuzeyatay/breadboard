// Recreate the Terminal prompt without pointing the test at a user's profile.
import { componentPath } from "../runtime-v2-paths.mjs";
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

export async function dialogueFixture() {
  const data = mkdtempSync(path.join(tmpdir(), 'bread-dialogue-'));
  process.env.BREADBOARD_DATA_DIR = data;
  const { default: db } = await import('../../src/lib/db.ts');
  try {
    const { composeHermesSystemPrompt } = await import('../../src/lib/hermes/system-prompts.ts');
    const { prepareTurn } = await import('../../src/lib/hermes/dispatch-core.ts');
    const { renderSuperAgentDirective } = await import('../../src/lib/hermes/super-agent.ts');
    const { systemPromptText } = await import('../../src/lib/system-prompts/service.ts');
    const { spacesPageContext } = await import('../../src/lib/spaces/page-context.ts');
    const request = 'What is the difference between a stepper motor and a servo?';
    const surface = 'dashboard_terminal';
    const { decision } = prepareTurn({ request, surface, userId: 1, grants: [], workspaceRoot: 'C:/sample', superAgent: true });
    const skillSlugs = ['computer-use', 'breadboard-use', 'write-abstract', 'agent-loop-engineering', 'match-style', 'polish-prose', 'copy-editing'];
    const directive = renderSuperAgentDirective({
      skills: skillSlugs.map(slug => ({ slug, name: slug, description: '' })),
      skillSlugs, moreSkillSlugs: [], unlistedSkillCount: 0, workflows: [], workflowsReachable: true,
      connections: ['spaces-page'], divisions: [], specialistCount: 0, runtimeAgents: [],
    });
    const system = systemPromptText('runtime-base', null) + '\n\n' + composeHermesSystemPrompt({
      userId: 1, surface, decision, userText: request, stableAdditional: directive + '\n\n' + spacesPageContext(1),
    });
    const cwd = componentPath(repo, 'chatmock');
    const win = path.join(cwd, '.venv', 'Scripts', 'python.exe');
    const python = existsSync(win) ? win : path.join(cwd, '.venv', 'bin', 'python');
    const scripts = path.join(repo, 'dashboard', 'scripts', 'request-size');
    const voice = execFileSync(python, [path.join(scripts, 'unslop_directives.py'), path.join(scripts, 'tone-profile-fixture.md')], {
      cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, PYTHONUTF8: '1', PYTHONPATH: cwd },
    });
    return { system, compact: JSON.parse(voice).compact };
  } finally {
    db.close();
    rmSync(data, { recursive: true, force: true });
  }
}
