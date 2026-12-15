// Windows only. Compare forced-stop latency in the isolated guard-bench
// executable. No desktop, service registration or user profile is involved.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { assertWindowsCommitHeadroom } from "../../../desktop/scripts/commit-preflight.mjs";

assert.equal(process.platform, "win32");
const root = fileURLToPath(new URL("../../target/runtime-cpu-qa/", import.meta.url));
const executable = join(root, "release", "runtime-supervisor.exe");
assert.ok(existsSync(executable), "Build the isolated guard-bench release fixture first");
const system = process.env.SystemRoot;
const sleeper = join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const { reserveMb, estimateMb } = assertWindowsCommitHeadroom({
  operation: "Isolated supervisor stop trials", estimateMb: 768,
});
const requiredBytes = (reserveMb + estimateMb) * 2 ** 20;
const rounded = value => Math.round(value * 1000) / 1000;
const coarseTimer = process.argv.includes("--coarse-timer");

async function trial(fast, delayMs) {
  const child = spawn(executable, [
    "--hard-limit-bytes", "536870912", "--expected-commit-bytes", "134217728",
    "--system-commit-reserve-bytes", String(reserveMb * 2 ** 20), "--cwd", system,
    ...(fast ? ["--fast-commit-probe"] : []),
    "--", sleeper, "-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 20",
  ], { windowsHide: true });
  const closed = once(child, "close");
  const timeout = setTimeout(() => child.kill(), 6000);
  let diagnostics = "", samples = 0, sent, phase, receipt, terminal;
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostics += chunk; });
  const lines = createInterface({ input: child.stdout });
  try {
    child.stdin.write('{"type":"activate","protocolVersion":1}\n');
    for await (const line of lines) {
      const observed = performance.now();
      const event = JSON.parse(line);
      if (event.type === "memory") {
        assert.ok(event.systemCommitBytes > 0 &&
          event.systemCommitLimitBytes - event.systemCommitBytes >= requiredBytes,
          "Insufficient Windows commit headroom during guard trials");
        samples++;
        if (sent === undefined) {
          assert.ok(event.accountingComplete && event.processCount === 1);
          if (samples === 3) {
            // Use receipt of the third telemetry record as a common phase
            // reference. Keep actual delays so timer jitter stays visible.
            if (delayMs && coarseTimer) {
              await new Promise(resolve => setTimeout(resolve, delayMs));
            } else {
              // Windows can round setTimeout to 15.6 ms. Spend at most
              // 33 ms in this isolated driver before starting the timer.
              while (performance.now() - observed < delayMs) { /* precise offset */ }
            }
            sent = performance.now();
            phase = sent - observed;
            child.stdin.write('{"type":"stop","force":true}\n');
          }
        }
      } else if (event.type === "exit") {
        receipt = observed - sent;
        terminal = event;
      } else {
        assert.equal(event.type, "started");
      }
    }
    const [code] = await closed;
    const closedMs = performance.now() - sent;
    assert.ok(terminal?.code === code && terminal.stopOutcome === "forced" &&
      terminal.treeExitConfirmed && terminal.peakJobCommitAccountingComplete &&
      terminal.systemCommitGuard && !terminal.resourceExhausted && receipt >= 0);
    const profile = JSON.parse(diagnostics);
    const polls = profile.job.count, shortcuts = profile.fast.count;
    assert.ok(polls === profile.wait.count && polls === profile.full.count + shortcuts &&
      profile.telemetry.count === samples && (fast || shortcuts === 0));
    return { fast, delayMs, phaseMs: rounded(phase), receiptMs: rounded(receipt),
      closedMs: rounded(closedMs), polls, shortcuts };
  } finally {
    clearTimeout(timeout);
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

function summarize(rows, key) {
  const values = rows.map(row => row[key]).sort((a, b) => a - b);
  return {
    p50: rounded((values[values.length / 2 - 1] + values[values.length / 2]) / 2),
    p95: values[Math.ceil(values.length * 0.95) - 1], max: values.at(-1),
  };
}

const rows = [];
// Span the 25 ms target and a slower Windows timer quantum. Rotate the
// starting phase and give each phase two pairs in each execution order.
for (let round = 0; round < 4; round++) {
  for (let i = 0; i < 12; i++) {
    const phase = (i * 5 + round * 2) % 12;
    const first = (phase + round) % 2 === 1;
    for (const fast of [first, !first]) rows.push(await trial(fast, phase * 3));
  }
}
assert.ok(rows.some(row => row.shortcuts > 0), "No candidate took the fast path");
const summary = [false, true].map(fast => {
  const selected = rows.filter(row => row.fast === fast);
  return { fast, count: selected.length, receiptMs: summarize(selected, "receiptMs"),
    closedMs: summarize(selected, "closedMs") };
});
const file = join(root, "guard-stop-" + Date.now() + ".json");
writeFileSync(file, JSON.stringify({ coarseTimer, summary, rows }), { flag: "wx" });
console.log(file, JSON.stringify(summary));
