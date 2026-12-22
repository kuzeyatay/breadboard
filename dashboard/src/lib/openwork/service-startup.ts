import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

export function waitForOpenworkListener(
  child: ChildProcess,
  service: "opencode" | "openwork",
  port: number,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
): Promise<string> {
  const origin = `http://127.0.0.1:${port}`;
  const banner = new RegExp(`${service} server listening on http://(?:127\\.0\\.0\\.1|localhost):${port}(?=$|[\\s/"'])`, "i");
  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const timer = setTimeout(() => {
      fail(new Error(`${label} did not start within ${Math.round(timeoutMs / 1000)}s. ${output.trim().slice(-300)}`));
    }, timeoutMs);

    const onAbort = () => fail(signal?.reason ?? new Error("OpenWork startup was stopped."));

    function fail(error: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch (cause) {
          reject(new Error(`${error.message} The child could not be stopped.`, { cause }));
          return;
        }
      }
      reject(error);
    }

    function check(line: string) {
      if (settled || !banner.test(line)) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(origin);
    }

    function read(stream: Readable | null) {
      let remainder = "";
      stream?.setEncoding("utf8");
      stream?.on("data", (chunk: string) => {
        if (settled) return;
        output = (output + chunk).slice(-8_000);
        const lines = (remainder + chunk).split(/\r?\n/u);
        remainder = (lines.pop() ?? "").slice(-8_000);
        for (const line of lines) check(line);
      });
      stream?.once("end", () => check(remainder));
    }

    read(child.stdout);
    read(child.stderr);
    child.on("error", fail);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      fail(new Error(`${label} exited before readiness (${code ?? signal}). ${output.trim().slice(-300)}`));
    if (child.exitCode !== null || child.signalCode !== null) onExit(child.exitCode, child.signalCode);
    else child.once("exit", onExit);
  });
}
