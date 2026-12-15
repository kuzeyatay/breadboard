// Windows-only verification of the guarded accounting path. Use a release
// build with guard-bench. All launches are children of this test, without
// touching desktop profiles, registered services or recorder settings.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertWindowsCommitHeadroom } from "../../../desktop/scripts/commit-preflight.mjs";

const here = fileURLToPath(import.meta.url);
const build = fileURLToPath(new URL("../../target/runtime-cpu-qa/", import.meta.url));
const supervisor = join(build, "release", "runtime-supervisor.exe");
const MiB = 2 ** 20;
const cycles = 3;
const leafMiB = 24;
const stop = child => {
  if (child.exitCode === null && child.signalCode === null) child.kill();
};

async function descendant(role) {
  const child = spawn(process.execPath, [here, role], { windowsHide: true, stdio: "ignore" });
  const timer = setTimeout(() => stop(child), 7000);
  try {
    assert.deepEqual(await once(child, "close"), [0, null]);
  } finally {
    clearTimeout(timer);
    stop(child);
  }
}

// The root sits alone on both sides of each pulse. Hold simultaneous
// allocations in two children and one grandchild for several emissions.
async function target(role) {
  if (role === "leaf" || role === "branch") {
    const bytes = Buffer.alloc(leafMiB * MiB, 0x5a);
    if (role === "branch") await descendant("leaf");
    else await wait(1000);
    assert.equal(bytes.at(-1), 0x5a);
    return;
  }
  assert.equal(role, "root");
  await wait(750);
  for (let i = 0; i < cycles; i++) {
    await Promise.all([descendant("branch"), descendant("leaf")]);
    await wait(750);
  }
}

export function inspectPulses(rows) {
  const phases = [];
  for (const row of rows) {
    if (!row.accountingComplete) continue;
    const type = row.processCount === 1 ? "one" : row.processCount >= 4 ? "tree" : null;
    if (!type) continue;
    if (phases.at(-1)?.type !== type) phases.push({ type, values: [] });
    phases.at(-1).values.push(row.jobCommitBytes);
  }
  assert.deepEqual(phases.map(p => p.type), ["one", "tree", "one", "tree", "one", "tree", "one"],
    "A simultaneous allocation or the return to a single process was missed");
  const risesMiB = [], restsMiB = [];
  for (const [index, phase] of phases.entries()) {
    if (phase.type === "one") {
      restsMiB.push(Math.round(Math.min(...phase.values) / MiB));
    } else {
      const increase = Math.max(...phase.values) - Math.min(...phases[index - 1].values);
      assert(increase >= 3 * leafMiB * MiB, "Missing a descendant allocation");
      risesMiB.push(Math.round(increase / MiB));
    }
  }
  return { risesMiB, restsMiB, incomplete: rows.filter(r => !r.accountingComplete).length };
}

async function trial(fast, reserveMb) {
  const cap = 512 * MiB;
  const child = spawn(supervisor, [
    "--hard-limit-bytes", String(cap), "--expected-commit-bytes", String(256 * MiB),
    "--system-commit-reserve-bytes", String(reserveMb * MiB), "--cwd", build,
    ...(fast ? ["--fast-commit-probe"] : []),
    "--", process.execPath, here, "root",
  ], { windowsHide: true });
  const closed = once(child, "close");
  const timer = setTimeout(() => stop(child), 25000);
  const rows = [];
  let diagnostics = "", terminal, started = 0;
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  try {
    const lines = createInterface({ input: child.stdout });
    child.stdin.write('{"type":"activate","protocolVersion":1}\n');
    for await (const line of lines) {
      const e = JSON.parse(line);
      if (e.type === "started") started++;
      else if (e.type === "exit") terminal = e;
      else {
        assert.equal(e.type, "memory", "Unexpected supervisor event " + e.type);
        assert(e.systemCommitBytes > 0 && e.systemCommitLimitBytes - e.systemCommitBytes >=
          (reserveMb + 512) * MiB, "Windows reserve reached during the fixture");
        assert(e.configuredHardLimitBytes === cap && e.effectiveHardLimitBytes <= cap);
        rows.push(e);
      }
    }
    assert.deepEqual(await closed, [0, null]);
    assert.equal(started, 1);
    assert(terminal?.code === 0 && terminal.targetExitCode === 0 && !terminal.resourceExhausted &&
      terminal.treeExitConfirmed && terminal.peakJobCommitAccountingComplete &&
      terminal.systemCommitGuard?.preResumeFreeCommitBytes > 0);
    const profile = JSON.parse(diagnostics);
    const polls = profile.job.count;
    assert.equal(polls, profile.full.count + profile.fast.count);
    assert.equal(polls, profile.wait.count);
    assert.equal(profile.telemetry.count, rows.length);
    if (!fast) assert.equal(profile.fast.count, 0);
    assert(terminal.peakJobCommitBytes >= Math.max(...rows.map(e => e.peakJobCommitBytes)));
    return { fast, polls, full: profile.full.count, shortcut: profile.fast.count, samples: rows.length,
      peakMiB: Math.round(terminal.peakJobCommitBytes / MiB), ...inspectPulses(rows) };
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    stop(child);
  }
}

async function main() {
  assert.equal(process.platform, "win32");
  if (process.argv.length > 2) return target(process.argv[2]);
  const { reserveMb } = assertWindowsCommitHeadroom({ operation: "Supervisor descendant checks", estimateMb: 1024 });
  const hash = () => createHash("sha256").update(readFileSync(supervisor)).digest("hex");
  const executable = hash();
  const results = [];
  for (const fast of [false, true, true, false]) {
    const row = await trial(fast, reserveMb);
    console.log(JSON.stringify(row));
    results.push(row);
  }
  assert.equal(hash(), executable);
  const file = join(build, "guard-churn-" + Date.now() + ".json");
  writeFileSync(file, JSON.stringify({ executable, cycles, leafMiB, results }, null, 2) + "\n", { flag: "wx" });
  console.log(file);
}

if (process.argv[1] === here) await main();
