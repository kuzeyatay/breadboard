import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";

export interface Lifetime {
  cpuSeconds: number;
  launched: number;
  live: number;
  jobFaults: number;
}
export interface SessionSample {
  sampledAt: number;
  commitTotalMb: number;
  commitLimitMb: number;
  physicalAvailableMb: number;
  physicalTotalMb: number;
  session: Lifetime;
  processes: Array<{
    pid: number; started: string; role: string; pageFaults: number; cpuSeconds: number; privateWorkingSetBytes: number;
    service: string | null;
    privateBytes: number; handles: number; gpuSharedBytes: number | null; gpuDedicatedBytes: number | null;
  }>;
}

/** Start before Electron in a dedicated test worker. All subsequent child
 * processes count towards CPU, so run other observers in the existing parent. */
export async function sessionSampler(repoRoot: string) {
  const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File",
    join(repoRoot, "qa/memory/windows-sampler.ps1"), "-SessionDriverId", String(process.pid)],
    { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = new Promise<number | null>(resolve => child.once("close", resolve));
  let failure: Error | undefined;
  child.on("error", error => { failure = error; });
  child.stdin.on("error", error => { failure = error; });
  async function read<T>(request: string): Promise<T> {
    if (failure) throw failure;
    child.stdin.write(request + "\n");
    const line = await lines.next();
    if (line.done) throw failure ?? Error("Windows session sampler exited");
    const result = JSON.parse(line.value);
    if (result.error) throw Error(result.error);
    return result;
  }
  const totals = () => read<Lifetime>("session-totals");
  const sample = async () => {
    // A very short-lived child can be in the job while absent from WMI.
    // Keep counting lifetime CPU and retry the entire observation. Missing
    // data on a stable child and excessive gaps still fail the run.
    for (let attempt = 0; ; attempt++) {
      try {
        return await read<SessionSample>("sample-session");
      } catch (error) {
        if (attempt >= 2 || !(error instanceof Error) ||
            !error.message.startsWith("Missing working set for session process ")) throw error;
        await wait(100);
      }
    }
  };
  try {
    const start = await totals();
    if (start.live !== 0 || start.launched !== 0) throw Error("Session job did not start empty");
  } catch (error) {
    child.stdin.end();
    throw error;
  }
  return {
    sample, totals,
    async drained() {
      const end = Date.now() + 30_000;
      do {
        const value = await totals();
        if (value.live === 0) return value;
        await wait(100);
      } while (Date.now() < end);
      throw Error("Session descendants survived shutdown");
    },
    async close() {
      child.stdin.end();
      if (await exit !== 0) throw failure ?? Error("Session sampler failed");
    },
  };
}
