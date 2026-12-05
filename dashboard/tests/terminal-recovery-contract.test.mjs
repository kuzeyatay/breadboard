import test from "node:test";
import assert from "node:assert/strict";
import {authorizeTerminalCommand, runAuthorizedTerminalCommand} from "../src/lib/hermes/terminal-execution.ts";
import {validateTerminalCommandRequest} from "../scripts/runtime-v2-terminal-command-worker.mjs";

test("terminal authorization and worker agree on the UTF-8 command bound", () => {
  const command = "Write-Output '" + "界".repeat(700) + "'";
  assert.ok(command.length < 2000 && Buffer.byteLength(command) > 2000);
  const authorization = authorizeTerminalCommand(command, {approvedCommand: command});
  assert.equal(authorization.allowed, false);
  assert.match(authorization.reason, /Save the script.*invoke its file/);
  assert.throws(() => validateTerminalCommandRequest({command, workspaceRoot: process.cwd(), maxRuntimeMs: 1000}), /invalid/);
});

test("Terminal submits a window preference only for an explicit opt-out", async () => {
  for (const headless of [undefined, true, false]) {
    let payload;
    const stop = new Error("Captured the submission");
    await assert.rejects(runAuthorizedTerminalCommand("pwd", {
      runtimeSessionId: 9900,
      runtimeAuthority: { userId: 1, gardenId: null, conversationId: "conv_window_test" },
      headless,
      runtimeControl: { async submit(_authority, submission) {
        payload = submission.requestPayload;
        throw stop;
      } },
    }), stop);
    validateTerminalCommandRequest(payload);
    assert.equal(payload.headless, headless === false ? false : undefined);
  }
});

test("resource denial carries measured headroom and never retries a possibly started command", async () => {
  for (const started of [false, true]) {
    let submissions = 0;
    const command = "pwd";
    const authority = {userId: 1, gardenId: null, conversationId: "conv_resource_test"};
    const result = await runAuthorizedTerminalCommand(command, {
      runtimeSessionId: started ? 9902 : 9901,
      runtimeAuthority: authority,
      runtimeControl: {async submit() {
        submissions++;
        return {jobId: `resource-${started}`, jobType: "terminal-command", workerKind: "terminal-command-node", resourceClass: "document-processing", state: "resource_exhausted", ...authority,
          startedAt: started ? Date.now() : null, resourceExhaustion: {resource: "windows_commit", retryable: false, requiredHeadroomMb: 4608, availableHeadroomMb: 4200}};
      }},
    });
    assert.equal(submissions, 1);
    assert.equal(result.exitCode, -1);
    assert.deepEqual(result.resourceFailure, {retryable: false, executionStarted: started, requiredHeadroomMb: 4608, availableHeadroomMb: 4200});
    assert.match(result.stderr, /Do not repeat commands while memory is unchanged/);
    assert.match(result.stderr, started ? /stopped the Terminal/ : /prevented.*starting/);
  }
});

test("a delegated subagent's command does not cancel the parent's running command", async () => {
  process.env.BREADBOARD_TERMINAL_SLICE_MS = "1000";
  const authority = {userId: 1, gardenId: null, conversationId: "conv_subagent_slot_test"};
  const jobs = new Map();
  const cancelled = [];
  let next = 0;
  const job = (jobId, state) => ({jobId, jobType: "terminal-command", workerKind: "terminal-command-node",
    resourceClass: "document-processing", state, ...authority, startedAt: Date.now()});
  const runtimeControl = {
    async submit() { const id = `slot-${++next}`; jobs.set(id, "running"); return job(id, "running"); },
    async inspect(_a, id) { return job(id, jobs.get(id)); },
    async readOutput() { throw new Error("not ready"); },
    async cancel(_a, id) { cancelled.push(id); jobs.set(id, "cancelled"); return job(id, "cancelled"); },
  };
  const run = (agentKey) => runAuthorizedTerminalCommand("pwd", {runtimeSessionId: 9910, runtimeAuthority: authority, runtimeControl, agentKey});
  try {
    const parent = await run(undefined);
    assert.equal(parent.running, true);
    await run("subagent-a");
    await run("subagent-b");
    assert.deepEqual(cancelled, [], "subagents keep separate slots from the parent and each other");
    await run(undefined);
    assert.deepEqual(cancelled, ["slot-1"], "the same agent's next command still replaces its own");
  } finally {
    delete process.env.BREADBOARD_TERMINAL_SLICE_MS;
    for (const [id, state] of jobs) if (state === "running") jobs.set(id, "cancelled");
  }
});
