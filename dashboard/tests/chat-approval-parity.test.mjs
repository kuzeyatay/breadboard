import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { prepareChatTurn } from "../src/lib/hermes/turn-preflight.ts";
import { tierAllows } from "../src/lib/hermes/autonomy.ts";
import { submitPermissionDecision } from "../src/app/components/hermes/permission-client.ts";

for (const surface of ["garden_chat", "dashboard_terminal"]) {
  test(surface + " grants YOLO Markdown edits at the reversible write tier, except in Plan mode", () => {
    const input = {
      request: "Rewrite the opening paragraph in the open Garden note.", userId: 7, surface,
      workspaceRoot: process.cwd(), grants: [], yoloMode: true,
    };
    const semi = prepareChatTurn(input, "semi_autonomous");
    assert.equal(semi.gardenEditApproval, true);
    assert.equal(semi.commandBypass, false);
    assert.equal(prepareChatTurn(input, "autonomous").gardenEditApproval, true);
    assert.equal(prepareChatTurn(input, "supervised").gardenEditApproval, false);
    assert.equal(prepareChatTurn({ ...input, yoloMode: false }, "autonomous").gardenEditApproval, false);
    assert.equal(prepareChatTurn({ ...input, planMode: true }, "autonomous").gardenEditApproval, undefined);
    assert.equal(prepareChatTurn({ ...input, isolated: true }, "autonomous").gardenEditApproval, undefined);
  });

  test(surface + " resolves each confirmed step once and leaves the next manual turn independent", () => {
    const input = {
      request: "Email this report to Alex.", userId: 7, surface,
      workspaceRoot: process.cwd(), grants: Object.freeze([]), superAgent: true, yoloMode: true,
    };
    const full = prepareChatTurn(input, "autonomous");
    assert.equal(full.commandBypass, true);
    assert.deepEqual(full.prepared.pendingPermissions, []);
    assert.deepEqual(full.approved.confirmedPermissionIds, ["confirm-step-1"]);
    for (const [options, tier] of [[input, "supervised"], [{ ...input, yoloMode: false }, "autonomous"]]) {
      const manual = prepareChatTurn(options, tier);
      assert.equal(manual.commandBypass, false);
      assert.ok(manual.prepared.pendingPermissions.some(permission => permission.kind === "confirmation"));
      assert.ok(manual.prepared.grant.authorizedRoots.every(root => !root.id.startsWith("yolo-reach:")));
    }
    const later = { ...input, request: "Search the web for a recipe, then email it to Alex." };
    const manual = prepareChatTurn(later, "supervised").prepared;
    assert.equal(manual.blocked, false);
    assert.ok(manual.pendingPermissions.some(permission => permission.id === "confirm-step-2"));
    const automatic = prepareChatTurn(later, "autonomous");
    assert.deepEqual(automatic.prepared.pendingPermissions, []);
    assert.deepEqual(automatic.approved.confirmedPermissionIds, ["confirm-step-2"]);
    assert.equal(prepareChatTurn({ ...input, isolated: true }, "autonomous").commandBypass, false);
    assert.equal(prepareChatTurn({ ...input, userId: null }, "autonomous").commandBypass, false);
  });
}

// Exercise the real Next route handlers with an isolated run store and gateway.
// Imports are injected so an approval test cannot contact a running desktop session.
function handler(path, bindings) {
  const source = fs.readFileSync(new URL("../src/app/api/hermes/" + path + "/route.ts", import.meta.url), "utf8");
  const tree = ts.createSourceFile("route.ts", source, ts.ScriptTarget.Latest, true);
  const code = tree.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(tree)).join("\n");
  const js = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function("exports", ...Object.keys(bindings), js + "\nreturn exports.POST;")({}, ...Object.values(bindings));
}

test("live switches and automatic card responses follow the active private run", async () => {
  const run = { id: "run-A", teamApproval: false };
  const row = { id: 11, surface: "garden_chat" };
  let tier = "autonomous";
  const switches = [], answers = [], resolved = [];
  const bindings = {
    NextResponse: Response, requireUserId: async () => 7, requireEnabled() {},
    authorizeRuntimeReference: () => ({ row, runtimeKind: "hermes" }),
    readJsonBody: request => request.json(), getActiveRuntimeRun: () => run,
    parseRuntimeRunDispatch: value => value, getHermesUserSettings: () => ({ autonomyTier: tier }),
    tierAllows,
    setRunApprovalBypass: (_id, enabled, gardenEditApproval = enabled) => {
      run.teamApproval = enabled;
      run.gardenEditApproval = gardenEditApproval;
    },
    recordAuditEvent() {}, resolveApprovalNotification: (_db, _id, key) => resolved.push(key),
    getAgentRuntimeByKind: () => ({
      setApprovalBypass: async ({ enabled }) => switches.push(enabled),
      resolveApproval: async ({ requestId }) => { answers.push(requestId); return requestId !== "closed"; },
    }),
    db: {}, takePendingTerminalCommand: () => null,
    ApiError: class extends Error { constructor(status, code, message) { super(message); this.status = status; } },
    apiErrorResponse: error => Response.json({ error: error.message }, { status: error.status ?? 500 }),
  };
  const toggleRoute = handler("sessions/[sessionId]/yolo", bindings);
  const permissionRoute = handler("permissions/[requestId]", bindings);
  const send = async (route, params, body) => route(new Request("http://localhost", {
    method: "POST", body: JSON.stringify(body),
  }), { params: Promise.resolve(params) });
  const toggle = (enabled, runId = run.id) => send(toggleRoute, { sessionId: "11" }, { enabled, runId });
  const answer = (requestId, automatic = true, decision = "once") =>
    send(permissionRoute, { requestId }, { sessionId: 11, automatic, decision });
  assert.equal((await answer("a")).status, 409);
  assert.equal((await toggle(true, "previous")).status, 200);
  assert.deepEqual(switches, []);
  await toggle(true);
  assert.equal(run.gardenEditApproval, true);
  assert.equal((await answer("a")).status, 200);
  assert.equal((await answer("b", true, "always")).status, 409);
  assert.equal((await answer("closed")).status, 410);
  await toggle(false);
  assert.equal(run.gardenEditApproval, false);
  assert.equal((await answer("b")).status, 409);
  assert.equal((await answer("b", false)).status, 200);
  tier = "semi_autonomous";
  await toggle(true);
  assert.equal(run.teamApproval, false);
  assert.equal(run.gardenEditApproval, true);
  tier = "supervised";
  await toggle(true);
  assert.equal(run.teamApproval, false);
  assert.equal(run.gardenEditApproval, false);
  run.approvalModeFixed = true;
  assert.equal((await toggle(true)).status, 403);
  delete run.approvalModeFixed;
  row.surface = "quartz_ai";
  assert.equal((await toggle(true)).status, 403);
  assert.deepEqual(switches, [true, false, false, false]);
  assert.deepEqual(answers, ["a", "closed", "b"]);
  assert.deepEqual(resolved, answers);
});

test("an expired approval closes locally and a failed delivery can be retried", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 410 }));
  await submitPermissionDecision("closed", 11, "once");
  fetch.mock.mockImplementation(async () => Response.json({ error: "Try again." }, { status: 503 }));
  await assert.rejects(submitPermissionDecision("pending", 11, "once"), /Try again/);
});
