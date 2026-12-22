// Offline: how big is one Breadboard agent call before any history?
// Measures the dashboard and tool payload before runtime-specific wrappers:
// runtime-base, the composed dashboard system prompt (stable part vs. per-turn
// part), visible tool schemas, ChatMock's unslop addition and the Claude Code
// route's system-prompt file. No model is called. Only --write-baseline
// and --dump-payload persist a result.
//
//   node --experimental-strip-types scripts/request-size/measure-request-size.mjs [--desktop] [--json] [--write-baseline] [--check]
//
// --check fails when a component grows more than 5% over the committed
// baseline (scripts/request-size/baseline.json), so bloat cannot creep back.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getEncoding } from 'js-tiktoken';
import { componentPath } from '../runtime-v2-paths.mjs';
import { visibleTools } from './tool-profiles.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'breadboard-request-size-'));
process.env.BREADBOARD_DATA_DIR = dataRoot;

const { composeHermesSystemPrompt } = await import('../../src/lib/hermes/system-prompts.ts');
const { TURN_CONTEXT_MARKER } = await import('../../src/lib/hermes/prompt-budget.ts');
const { systemPromptText } = await import('../../src/lib/system-prompts/service.ts');
const { prepareTurn } = await import('../../src/lib/hermes/dispatch-core.ts');
const { default: db } = await import('../../src/lib/db.ts');

// Mirrors the session toolsets in src/lib/agent-runtime/adapters/hermes.ts.
const TOOLSETS = ['breadboard', 'web', 'tokenjuice', 'delegation', 'clarify', 'computer_use'];

const SCENARIOS = [
  { id: 'plain-chat', request: 'What is the difference between a stepper motor and a servo?' },
  { id: 'concept', request: 'Why does a metal spoon feel colder than wood?' },
  { id: 'follow-up', request: 'I still don’t get it.' },
  { id: 'lesson', request: 'Explain sampling from first principles.' },
  { id: 'web-research', request: 'Find the latest reviews of the Framework Laptop 16 and summarize them.', requiresWebEvidence: true },
  { id: 'file-artifact', request: 'Write a one-page project brief as a Word document.' },
  { id: 'weather', request: 'What is the weather in Eindhoven tomorrow?' },
  { id: 'chat-recall', request: 'What did we decide in my earlier chat about the pneumatics budget?' },
];

// Count text and minified function definitions. Provider framing, caching,
// runtime-specific instructions and any private context are outside this fixture.
const encoder = getEncoding('o200k_base');
const tokens = text => encoder.encode(text, [], []).length;

function venvPython(dir) {
  const win = path.join(dir, '.venv', 'Scripts', 'python.exe');
  return fs.existsSync(win) ? win : path.join(dir, '.venv', 'bin', 'python');
}

function runPython(component, script, input) {
  const dir = componentPath(repo, component);
  const out = execFileSync(venvPython(dir), [path.join(here, script)], {
    cwd: dir, input: JSON.stringify(input), encoding: 'utf8', windowsHide: true,
    timeout: 180_000, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, PYTHONUTF8: '1', PYTHONPATH: dir },
  });
  return JSON.parse(out.slice(out.indexOf('{')));
}

function measure() {
  const runtimeBase = systemPromptText('runtime-base', null);
  const desktop = args.has('--desktop');
  const alwaysVisible = visibleTools(desktop);
  const tools = runPython('hermes-agent', 'hermes_tools.py', { toolsets: TOOLSETS, alwaysVisible });
  const names = new Set(tools.visibleTools.map(tool => tool.function.name));
  const missing = [...alwaysVisible, 'tool_search', 'tool_describe', 'tool_call'].filter(name => !names.has(name));
  if (missing.length) throw new Error('Missing required tool schemas: ' + missing.join(', '));
  const toolTokens = tokens(JSON.stringify(tools.visibleTools));
  const scenarios = [];
  const stablePrefixes = new Set();
  const requests = SCENARIOS.map(scenario => {
    const prepared = prepareTurn({ request: scenario.request, surface: 'dashboard_terminal', userId: 1, grants: [], workspaceRoot: dataRoot });
    const composed = composeHermesSystemPrompt({
      userId: 1, surface: 'dashboard_terminal', decision: prepared.decision, userText: scenario.request,
      requiresWebEvidence: scenario.requiresWebEvidence === true,
    });
    const marker = composed.indexOf(TURN_CONTEXT_MARKER);
    const stable = marker >= 0 ? composed.slice(0, marker) : composed;
    stablePrefixes.add(stable);
    const system = `${runtimeBase}\n\n${composed}`;
    return { scenario, prepared, composed, stable, system };
  });
  const overhead = runPython('chatmock', 'chatmock_overhead.py', {
    systems: requests.map(request => request.system), tools: tools.visibleTools,
  });
  for (const [index, { scenario, prepared, composed, stable, system }] of requests.entries()) {
    const chatmock = overhead.results[index];
    // The exact system prompt and tool list of one agent call, for the cache
    // replay probe (cache-probe.mjs). Contains no user data.
    const dump = process.argv.indexOf('--dump-payload');
    if (dump >= 0 && scenario.id === SCENARIOS[0].id) {
      fs.writeFileSync(process.argv[dump + 1], JSON.stringify({ system, tools: tools.visibleTools }));
    }
    const perCall = {
      runtimeBase: runtimeBase.length,
      dashboardStable: stable.length,
      dashboardPerTurn: composed.length - stable.length,
      toolSchemas: tools.visibleChars,
      unslop: chatmock.unslopAddedChars,
    };
    const total = Object.values(perCall).reduce((a, b) => a + b, 0);
    scenarios.push({
      id: scenario.id,
      allowedTools: prepared.decision.allowedTools.length,
      chars: perCall,
      totalChars: total,
      totalTokens: tokens(chatmock.appliedSystem) + toolTokens,
      claudeCodeSystemFileChars: chatmock.claudeCodeSystemFileChars,
      claudeCodeJsonSchemaChars: chatmock.claudeCodeSchemaChars,
      unslopFullChars: chatmock.unslopFullChars,
      unslopCompactChars: chatmock.unslopCompactChars,
    });
  }
  return {
    encoding: 'o200k_base',
    toolProfile: desktop ? 'desktop' : 'development',
    tools: {
      visibleTokens: toolTokens,
      allCount: tools.allCount, allChars: tools.allChars, visibleCount: tools.visibleCount,
      visibleChars: tools.visibleChars, deferredCount: tools.deferredCount, largestVisible: tools.largestVisible,
    },
    // >1 means the system prefix differs between kinds of turn, so switching
    // between them inside one conversation invalidates the provider cache.
    distinctStablePrefixes: stablePrefixes.size,
    scenarios,
  };
}

const args = new Set(process.argv.slice(2));
const baselinePath = path.join(here, args.has('--desktop') ? 'baseline-desktop.json' : 'baseline.json');
let failed = false;
try {
  const result = measure();
  if (args.has('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Tools (${result.toolProfile}): ${result.tools.allCount} registered, ${result.tools.deferredCount} deferred, ${result.tools.visibleCount} schemas including discovery, ${result.tools.visibleChars} chars (${result.tools.visibleTokens} tokens, ${result.encoding})`);
    console.log('Largest visible:', result.tools.largestVisible.slice(0, 8).map(t => `${t.name} ${t.chars}`).join(', '));
    console.log(`Distinct stable system prefixes across scenarios: ${result.distinctStablePrefixes}`);
    console.table(Object.fromEntries(result.scenarios.map(s => [s.id, { ...s.chars, total: s.totalChars, tokens: s.totalTokens, ccSystemFile: s.claudeCodeSystemFileChars }])));
    const s = result.scenarios[0];
    console.log(`Unslop directive: full ${s.unslopFullChars} chars, compact ${s.unslopCompactChars} chars`);
  }
  if (args.has('--write-baseline')) {
    fs.writeFileSync(baselinePath, JSON.stringify(result, null, 2) + '\n');
    console.log(`Baseline written to ${baselinePath}`);
  }
  if (args.has('--check')) {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    if ((baseline.toolProfile ?? 'development') !== result.toolProfile || baseline.encoding !== result.encoding) {
      throw new Error('The baseline must use the same tool profile and encoding');
    }
    if (result.distinctStablePrefixes > baseline.distinctStablePrefixes) {
      failed = true;
      console.error('Stable prompt now changes between ordinary requests.');
    }
    for (const scenario of result.scenarios) {
      const before = baseline.scenarios.find(s => s.id === scenario.id);
      if (!before) continue;
      if (baseline.encoding === result.encoding && scenario.totalTokens > before.totalTokens * 1.05) {
        failed = true;
        console.error(`GREW: ${scenario.id} ${scenario.totalTokens} tokens (baseline ${before.totalTokens})`);
      }
      for (const [component, chars] of Object.entries(scenario.chars)) {
        const limit = Math.ceil((before.chars[component] ?? 0) * 1.05) + 200;
        if (chars > limit) {
          failed = true;
          console.error(`GREW: ${scenario.id}.${component} ${chars} chars > ${limit} (baseline ${before.chars[component]})`);
        }
      }
    }
    if (!failed) console.log('Request size within baseline.');
  }
} finally {
  db.close();
  fs.rmSync(dataRoot, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
