// What did each user turn cost the provider? Reads ChatMock's usage ledger
// (one row per upstream call) and groups calls by turn: the Hermes turn id
// when the row has one (X-Breadboard-Turn-Id), otherwise calls of one session
// separated by less than --gap seconds. No prompts are stored in the ledger,
// so this never reads conversation content.
//
//   node scripts/request-size/turn-report.mjs [--ledger <file>] [--since <ISO>] [--json] [--gap 90]
//
// "effective" approximates what a subscription window is charged: uncached
// input + 0.1 x cache reads + 1.25 x cache writes + output. Compare it before
// and after a change on the same scripted turns.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const defaultLedger = [
  process.env.CHATMOCK_USAGE_LEDGER_FILE,
  process.env.APPDATA && path.join(process.env.APPDATA, 'breadboard-desktop', 'Data', 'runtime', 'codex', 'usage_ledger.jsonl'),
  path.join(os.homedir(), '.chatgpt-local', 'usage_ledger.jsonl'),
].find(candidate => candidate && fs.existsSync(candidate));
const ledger = flag('--ledger', defaultLedger);
const since = flag('--since', '');
const gapMs = Number(flag('--gap', '90')) * 1000;
if (!ledger || !fs.existsSync(ledger)) {
  console.error('No usage ledger found; pass --ledger <file>.');
  process.exit(1);
}

export function effectiveTokens(tokens) {
  if (!tokens) return 0;
  const cached = tokens.cached ?? 0;
  const write = tokens.cacheWrite ?? 0;
  const uncached = Math.max(0, (tokens.input ?? 0) - cached - write);
  return Math.round(uncached + 0.1 * cached + 1.25 * write + (tokens.output ?? 0));
}

const files = [ledger.replace(/\.jsonl$/, '.1.jsonl'), ledger].filter(file => fs.existsSync(file));
const rows = files.flatMap(file => fs.readFileSync(file, 'utf8').split('\n'))
  .filter(Boolean)
  .map(line => { try { return JSON.parse(line); } catch { return null; } })
  .filter(row => row && (!since || row.at >= since))
  .sort((a, b) => a.at.localeCompare(b.at));

const turns = [];
const open = new Map();
for (const row of rows) {
  const origin = row.origin ?? {};
  const at = Date.parse(row.startedAt ?? row.at);
  let key = origin.turn ? `turn:${origin.turn}` : null;
  if (!key) {
    const lane = `${origin.session ?? ''}|${origin.source ?? 'unknown'}`;
    const current = open.get(lane);
    key = current && at - current.last < gapMs ? current.key : `${lane}|${row.at}`;
    open.set(lane, { key, last: Date.parse(row.at) });
  }
  let turn = turns.find(t => t.key === key);
  if (!turn) {
    turn = { key, start: row.at, source: origin.source, session: origin.session ?? null, models: new Set(), calls: 0,
      input: 0, cached: 0, cacheWrite: 0, output: 0, effective: 0, failed: 0 };
    turns.push(turn);
  }
  const tokens = row.tokens ?? {};
  turn.calls += 1;
  turn.models.add(row.model);
  turn.input += tokens.input ?? 0;
  turn.cached += tokens.cached ?? 0;
  turn.cacheWrite += tokens.cacheWrite ?? 0;
  turn.output += tokens.output ?? 0;
  turn.effective += effectiveTokens(row.tokens);
  if (row.outcome !== 'succeeded') turn.failed += 1;
}

const report = turns.map(t => ({
  start: t.start, source: t.source, models: [...t.models].join(','), calls: t.calls, failed: t.failed,
  input: t.input, cached: t.cached, cacheWrite: t.cacheWrite, output: t.output,
  cacheHit: t.input ? `${Math.round((100 * t.cached) / t.input)}%` : '-', effective: t.effective,
}));
const totals = report.reduce((sum, t) => ({
  turns: sum.turns + 1, calls: sum.calls + t.calls, input: sum.input + t.input, cached: sum.cached + t.cached,
  output: sum.output + t.output, effective: sum.effective + t.effective,
}), { turns: 0, calls: 0, input: 0, cached: 0, output: 0, effective: 0 });

if (argv.includes('--json')) {
  console.log(JSON.stringify({ ledger, turns: report, totals }, null, 2));
} else {
  console.log(`Ledger: ${ledger} (${rows.length} calls)`);
  console.table(report.slice(-40));
  const per = n => (totals.turns ? Math.round(n / totals.turns) : 0);
  console.log(`Turns ${totals.turns}: ${per(totals.calls * 10) / 10} calls/turn, ${per(totals.input)} input/turn, ` +
    `cache hit ${totals.input ? Math.round((100 * totals.cached) / totals.input) : 0}%, ${per(totals.effective)} effective/turn`);
}
