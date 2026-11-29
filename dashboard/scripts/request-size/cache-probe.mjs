// Does the provider's prompt cache actually hit on a Breadboard agent loop?
// Replays one scripted tool loop through ChatMock: the real system prompt and
// tool list (from measure-request-size.mjs --dump-payload), then a history
// that grows by one scripted tool call + result per step. The model's own
// reply is discarded, so every run sends byte-identical requests and two runs
// (before / after a change) are directly comparable.
//
//   node scripts/request-size/cache-probe.mjs --payload <file> --base-url http://127.0.0.1:<port>/v1 --model <id> [--steps 4] [--json]
//
// Reads usage from each response: prompt tokens, cache reads, cache writes.
// A healthy route reads back (nearly) the whole previous request from cache on
// every step after the first. Spends real quota: about steps x request size.
import fs from 'node:fs';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const payloadFile = flag('--payload');
const baseUrl = flag('--base-url');
const model = flag('--model');
const steps = Number(flag('--steps', '4'));
if (!payloadFile || !baseUrl || !model) {
  console.error('Usage: cache-probe.mjs --payload <file> --base-url <ChatMock /v1 URL> --model <id> [--steps 4] [--json]');
  process.exit(1);
}
const { system, tools } = JSON.parse(fs.readFileSync(payloadFile, 'utf8'));

// A fresh id per run: the first step must be a cold write, so a hit on later
// steps proves caching within this conversation, not a leftover from the last.
const run = crypto.randomUUID();
const session = `cache-probe-${run}`;
const messages = [
  { role: 'system', content: system },
  { role: 'user', content: `Probe ${run}. List my gardens, then read the first page of each and tell me what they cover.` },
];
// ~6k chars per result, like an ordinary page read.
const toolResult = step => JSON.stringify({
  ok: true, step,
  pages: Array.from({ length: 30 }, (_, i) => ({ slug: `page-${step}-${i}`, title: `Probe page ${step}.${i}`,
    excerpt: 'Hydraulic and pneumatic actuation notes: cylinder sizing, valve selection, pressure budget and duty cycle. '.repeat(2) })),
});

const rows = [];
for (let step = 1; step <= steps; step++) {
  const started = Date.now();
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer local',
      'X-Session-Id': session, 'X-Breadboard-Turn-Id': `${session}-t1`, 'X-Breadboard-Call-Index': String(step),
      'X-Breadboard-Origin': 'cache-probe',
    },
    body: JSON.stringify({ model, messages, tools, tool_choice: 'auto', stream: false, reasoning_effort: 'low' }),
    signal: AbortSignal.timeout(600_000),
  });
  if (!response.ok) {
    console.error(`Step ${step}: HTTP ${response.status} ${(await response.text()).slice(0, 400)}`);
    process.exit(1);
  }
  const usage = (await response.json()).usage ?? {};
  const details = usage.prompt_tokens_details ?? {};
  const prompt = usage.prompt_tokens ?? 0;
  const cached = details.cached_tokens ?? 0;
  const write = details.cache_write_tokens ?? null;
  rows.push({
    step, prompt, cached, cacheWrite: write, uncached: prompt - cached - (write ?? 0), output: usage.completion_tokens ?? 0,
    hit: prompt ? `${Math.round((100 * cached) / prompt)}%` : '-',
    // Share of the previous step's request that came back from cache: the
    // number that says whether history is cached, not just the system prompt.
    ofPrevious: rows.length ? `${Math.round((100 * cached) / rows.at(-1).prompt)}%` : '-',
    seconds: Math.round((Date.now() - started) / 100) / 10,
  });
  const id = `call_probe_${step}`;
  messages.push(
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'garden_list', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: id, content: toolResult(step) },
  );
}

const later = rows.slice(1);
const summary = {
  model, steps,
  promptTotal: rows.reduce((sum, row) => sum + row.prompt, 0),
  cachedTotal: rows.reduce((sum, row) => sum + row.cached, 0),
  // Steps 2..n only: step 1 is cold by construction.
  warmHitRate: later.length
    ? Math.round((100 * later.reduce((s, r) => s + r.cached, 0)) / later.reduce((s, r) => s + r.prompt, 0)) : 0,
};
if (argv.includes('--json')) console.log(JSON.stringify({ summary, rows }, null, 2));
else {
  console.table(rows);
  console.log(`${model}: warm cache hit ${summary.warmHitRate}% (steps 2-${steps}), ${summary.promptTotal} prompt tokens sent, ${summary.cachedTotal} read from cache`);
}
