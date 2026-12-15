// Run after `npm --prefix desktop run build`. Windows only: this test moves the
// real pointer over a foreground fixture window. Keep the desktop unobstructed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { assertWindowsCommitHeadroom } from './commit-preflight.mjs';

if (process.platform !== 'win32') throw new Error('The physical pixel probe requires Windows.');
const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputArg = process.argv.slice(2).find(arg => !arg.startsWith('--'));
const output = path.resolve(outputArg ?? path.join(desktop, '../docs/qa/tab-switching-' + new Date().toISOString().slice(0,10)));
fs.mkdirSync(output, {recursive:true});
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-tab-pixels-'));
const env = {...process.env};
const evicted = process.argv.includes('--evicted');
const lifecycle = process.argv.includes('--unloaded') ? 'unloaded' : process.argv.includes('--sleeping') ? 'sleeping' : '';
if (Number(evicted) + Number(process.argv.includes('--sleeping')) + Number(process.argv.includes('--unloaded')) > 1)
  throw new Error('Choose one of --evicted, --sleeping or --unloaded for each run.');
if (lifecycle) {
  env.BB_BENCH_LIFECYCLE = lifecycle;
  env.BREADBOARD_TAB_RESTORE = '1';
  env.BREADBOARD_TAB_PRESSURE = 'rank';
  if (lifecycle === 'sleeping') env.BREADBOARD_TAB_SLEEP = '1';
}
if (evicted) env.BB_BENCH_EVICTED = '1';
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_TEST_CONTEXT;
async function run(args) {
  const child = spawn(path.join(desktop, 'node_modules/electron/dist/electron.exe'), args, {env, stdio:'inherit', windowsHide:true});
  await new Promise((resolve,reject) => {
    child.once('error',reject);
    child.once('exit',(code,signal)=>code===0?resolve():reject(new Error(`Benchmark exited ${code ?? signal}`)));
  });
}
try {
  const compiler = path.join(process.env.WINDIR, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const probe = path.join(temporary,'probe.exe');
  const compiled = spawnSync(compiler, ['/nologo','/optimize+','/target:exe',`/out:${probe}`,path.join(desktop,'tests/fixtures/tab-pixel-probe.cs')], {stdio:'inherit',windowsHide:true});
  if (compiled.error || compiled.status !== 0) throw compiled.error ?? new Error('Could not compile the native pixel probe');
  // unified: one window renderer (tab documents are guests of the shell).
  // candidate: the persistent shell over native per-tab views. baseline: the
  // older per-tab chrome stack, reconstructed with surfaces evicted.
  const modesArg = process.argv.find(arg => arg.startsWith('--modes='));
  const modes = modesArg ? modesArg.slice(8).split(',') : lifecycle ? ['unified'] : evicted ? ['unified','candidate'] : ['unified','candidate','baseline'];
  if (lifecycle && modes.some(mode => mode !== 'unified')) throw Error('Document trials require unified mode');
  for (const mode of modes) {
    assertWindowsCommitHeadroom({ operation: 'Physical switching fixture', estimateMb: 2000 });
    const profile = path.join(temporary,mode);fs.mkdirSync(profile);
    const report = path.join(output,(evicted ? 'evicted-' : lifecycle ? lifecycle+'-' : '') + (mode === 'baseline' ? 'legacy-comparison' : mode) + '.json');
    await run([path.join(desktop,'tests/fixtures/tab-switch-benchmark.cjs'),profile,mode,probe,report]);
    const result = JSON.parse(fs.readFileSync(report,'utf8'));
    console.log(JSON.stringify({mode,electron:result.electron,rows:result.rows.map(row=>({tabs:row.tabs,summary:row.summary,workingSetMiB:row.workingSetKiB/1024,idleCpuPercent:row.idleCpuPercent,unexpectedPixelSamples:row.unexpectedPixelSamples,guestTabs:row.guestTabs}))},null,2));
  }
} finally {
  if (path.dirname(path.resolve(temporary)) !== path.resolve(os.tmpdir()) || !path.basename(temporary).startsWith('bb-tab-pixels-')) throw new Error('Unexpected temporary directory');
  fs.rmSync(temporary,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
