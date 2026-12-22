// Recreate the Terminal prompt without pointing the test at a user's profile.
import { componentPath } from "../runtime-v2-paths.mjs";
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));

export async function dialogueFixture({withTools=false,desktop=false}={}) {
  const data = mkdtempSync(path.join(tmpdir(), 'bread-dialogue-'));
  process.env.BREADBOARD_DATA_DIR = data;
  const { default: db } = await import('../../src/lib/db.ts');
  try {
    const { composeHermesSystemPrompt } = await import('../../src/lib/hermes/system-prompts.ts');
    const { prepareTurn } = await import('../../src/lib/hermes/dispatch-core.ts');
    const { renderSuperAgentDirective } = await import('../../src/lib/hermes/super-agent.ts');
    const { RUNTIME_AGENT_PROFILES } = await import('../../src/lib/hermes/capability-combinations.ts');
    const { systemPromptText } = await import('../../src/lib/system-prompts/service.ts');
    const { spacesPageContext } = await import('../../src/lib/spaces/page-context.ts');
    const request = 'What is the difference between a stepper motor and a servo?';
    const surface = 'dashboard_terminal';
    const { decision } = prepareTurn({ request, surface, userId: 1, grants: [], workspaceRoot: 'C:/sample', superAgent: true });
    const skillSlugs = ['computer-use', 'breadboard-use', 'write-abstract', 'agent-loop-engineering', 'match-style', 'polish-prose', 'copy-editing'];
    const directive = renderSuperAgentDirective({
      skills: skillSlugs.map(slug => ({ slug, name: slug, description: '' })),
      skillSlugs, moreSkillSlugs: [], unlistedSkillCount: 0, workflows: [], workflowsReachable: true,
      connections: ['spaces-page'], divisions: [], specialistCount: 0,
      runtimeAgents: withTools ? RUNTIME_AGENT_PROFILES.filter(agent => agent.surfaces.includes(surface))
        .map(agent=>({id:agent.id,name:agent.name,command:agent.command,launchable:agent.launchableByModel})) : [],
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
    if (!withTools) return { system, compact: JSON.parse(voice).compact };
    // Generate the same registered schema list as the request-size check.
    // Never open a saved dispatch or read catalogues from a user's profile.
    const payload = path.join(data,'tool-fixture.json');
    execFileSync(process.execPath,['--import',new URL('../learn-worker-import-hook.mjs',import.meta.url).href,
      '--experimental-strip-types',path.join(scripts,'measure-request-size.mjs'),...(desktop?['--desktop']:[]),'--dump-payload',payload], {
      windowsHide:true,stdio:'ignore',timeout:240000,
    });
    const { tools } = JSON.parse(readFileSync(payload,'utf8'));
    if (!tools?.some(t=>t.function?.name==='memory_query')) throw new Error('Registered readback tool is missing');
    return { system, compact: JSON.parse(voice).compact, tools };
  } finally {
    db.close();
    rmSync(data, { recursive: true, force: true });
  }
}
