// Run from dashboard with: node --test scripts/verify-hermes-tools.mjs
// Requires the Hermes Python environment. No model or running app is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const dashboard = path.resolve(import.meta.dirname, "..");
const hermes = path.resolve(dashboard, "../hermes-agent");

// Only exercise local state. Printer preparation creates a review card with
// no attachment, device or approval. Workflow authoring only reads its catalog.
const probes = [
  ["skill_open", { slug: "runtime-agents" }],
  ["skill_lesson", { slug: "agent-loop-engineering", lesson: "Check the contract in this workspace." }],
  ["garden_list"],
  ["workspace_list"],
  ["workspace_write", { path: "qa.txt", content: "hello qa" }],
  ["workspace_patch", { path: "qa.txt", find: "hello", replace: "patched" }],
  ["workspace_read", { path: "qa.txt" }],
  ["workspace_search", { query: "patched" }],
  ["plan_list_projects"], ["plan_board"], ["plan_upcoming"],
  ["plan_create_task", { title: "Fixture task" }],
  ["plan_search_tasks", { text: "Fixture" }],
  ["plan_get_task", { ref: "$task" }],
  ["plan_update_task", { ref: "$task", title: "Revised task" }],
  ["plan_comment_task", { ref: "$task", content: "Local QA" }],
  ["plan_move_task", { ref: "$task", column: "Done" }],
  ["schedule_create", { prompt: "Read this test task.", cron: "0 9 * * 1" }],
  ["schedule_list"], ["schedule_delete", { id: "$schedule" }],
  ["hook_create", { name: "Test hook", provider: "chat_completed", instructions: "Review this test chat." }],
  ["hook_list"], ["hook_delete", { id: "$hook" }],
  ["calendar_list_calendars"], ["calendar_agenda"],
  ["calendar_create_event", { title: "Fixture event", startsAt: "2032-01-03T11:00" }],
  ["calendar_search_events", { query: "Fixture", allTime: true }],
  ["calendar_get_event", { eventId: "$event" }],
  ["calendar_update_event", { eventId: "$event", title: "Revised event" }],
  ["calendar_delete_event", { eventId: "$event" }],
  ["breadboard_usage"], ["breadboard_process_status"], ["notifications_read"],
  ["chat_search", { query: "test" }], ["chat_list"],
  ["artifact_create", { kind: "markdown", renderer: "markdown", title: "Fixture", content: "# Local test" }],
  ["artifact_update", { artifactId: "$artifact", content: "# Revised" }],
  ["artifact_append", { artifactId: "$artifact", content: "\n\nExtra paragraph." }],
  ["artifact_read", { artifactId: "$artifact" }],
  ["artifact_render", { artifactId: "$artifact" }],
  ["artifact_finalize", { artifactId: "$artifact" }],
  ["artifact_fork", { artifactId: "$artifact", content: "# Copy" }],
  ["artifact_list"], ["artifact_search", { query: "Fixture" }],
  ["worldmonitor_catalog"], ["followups", { action: "list" }], ["gadget_bindings"],
  ["map_get_selected_place"], ["map_get_viewport"], ["map_get_current_location"],
  ["workflow_create", { action: "catalog" }],
  ["bot_manage", {
    action: "create", name: "Fixture",
    personality: "You are Fixture, a test assistant. Read the user request. Keep replies focused on the local test data. Summarize the facts that were provided and keep the response brief. Check each answer against the available test data.",
  }],
  ["bot_memory", { action: "remember", bot: "fixture", text: "Sample message" }],
  ["bot_memory", { action: "recall", bot: "fixture" }],
  ["bot_manage", { action: "update", bot: "fixture", description: "Fixture bot" }],
  ["bot_manage", { action: "remove", bot: "fixture" }],
  ["research_begin", { question: "What is the distance from Paris to Rome?" }],
  ["research_record", { completedEnumerationRound: true }], ["research_status"],
  ["bambu_print_prepare"],
];

function pluginRequests(session) {
  const local = path.join(hermes, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const python = process.env.HERMES_PYTHON || (fs.existsSync(local) ? local : "python");
  // Exercise the plugin's real route selection and envelopes. In particular,
  // duplicating both "action" and "tool" in a mock request masks protocol bugs.
  const source = `
import json, os, sys
from types import SimpleNamespace
from plugins.breadboard import register, _request_payload, _tool_headers
catalog = {}
def collect(name, handler, **kwargs):
    catalog[name] = (handler.keywords["route"], handler.keywords["route_kind"])
register(SimpleNamespace(register_tool=collect))
session, probes = json.load(sys.stdin)
requests = []
for i, (name, args) in enumerate(probes):
    route, kind = catalog[name]
    body = _request_payload(route_kind=kind, tool_name=name, args=args, tool_call_id=str(i))
    requests.append([name, route, body])
print(json.dumps({
    "requests": requests,
    "callbacks": [[name, route, _request_payload(route_kind=kind, tool_name=name, args={}, tool_call_id="test")]
                  for name, (route, kind) in catalog.items()],
    "headers": _tool_headers(os.environ["BREADBOARD_HERMES_TOOL_SECRET"], session)
}))
`;
  return JSON.parse(execFileSync(python, ["-c", source], {
    cwd: hermes, windowsHide: true, encoding: "utf8",
    env: { ...process.env, BREADBOARD_HOST_PATH_EXTENDED: "1" },
    input: JSON.stringify([session, probes.map(([name, args = {}]) => [name, args])]),
  }));
}

async function loadHandlers() {
  const base = "src/app/api/hermes/tools";
  const routes = fs.readdirSync(path.join(dashboard, base), { recursive: true })
    .map(file => file.replaceAll("\\", "/"))
    .filter(file => file.endsWith("/route.ts"))
    .map(file => "/api/hermes/tools/" + path.posix.dirname(file));
  const exports = routes.map((route, i) => `export { POST as post${i} } from "./src/app${route}/route.ts";`);
  const result = await build({
    stdin: { resolveDir: dashboard, contents: `
      ${exports.join("\n")}
      export { default as db } from "./src/lib/db.ts";
      export { createConversation } from "./src/lib/conversations/store.ts";
      export { createRuntimeSession, persistCapabilityDecision } from "./src/lib/hermes/runtime-store.ts";
      export { beginRuntimeRun, finishRuntimeRun } from "./src/lib/hermes/run-store.ts";
      export { planTask } from "./src/lib/hermes/task-plan.ts";
      export { brokerCapabilities } from "./src/lib/hermes/capability-broker.ts";
      export { decisionForGrant } from "./src/lib/hermes/dispatch-core.ts";
    ` },
    bundle: true, write: false, platform: "node", format: "cjs", packages: "external",
    logOverride: { "empty-import-meta": "silent" },
    plugins: [{ name: "node-server", setup(builder) {
      builder.onResolve({ filter: /^server-only$/ }, () => ({ path: "server-only", namespace: "marker" }));
      builder.onLoad({ filter: /.*/, namespace: "marker" }, () => ({ contents: "" }));
    } }],
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", "__dirname", "__filename", result.outputFiles[0].text)(
    createRequire(import.meta.url), mod, mod.exports, dashboard, import.meta.filename,
  );
  return { api: mod.exports, handlers: new Map(routes.map((route, i) => [route, mod.exports["post" + i]])) };
}

test("Hermes requests reach the dashboard with a real, isolated session and grant", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "breadboard-tool-qa-"));
  const secret = randomUUID();
  Object.assign(process.env, {
    BREADBOARD_REPO_ROOT: path.dirname(dashboard), BREADBOARD_DATA_DIR: root,
    HERMES_ROOT: path.join(root, "runtime"), HERMES_HOME: path.join(root, "home"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"), QUARTZ_CONTENT_PATH: path.join(root, "content"),
    SKILLS_CATALOG_DB: path.join(root, "database", "skills.db"), BREADBOARD_MEM0: "off",
    HERMES_DASHBOARD_SESSION_TOKEN: secret, BREADBOARD_HERMES_TOOL_SECRET: secret,
  });
  let database;
  t.after(() => {
    database?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  t.mock.method(globalThis, "fetch", async () => { throw new Error("Remote HTTP is disabled in this fixture."); });
  const external = randomUUID();
  const { requests, callbacks, headers } = pluginRequests(external);
  const { api, handlers } = await loadHandlers();
  database = api.db;
  function post(route, body, requestHeaders = headers) {
    return handlers.get(route)(new Request("http://127.0.0.1" + route, {
      method: "POST", body: JSON.stringify(body),
      headers: requestHeaders,
    }));
  }
  const routes = new Set(callbacks.map(([, route]) => route));
  const extra = [...handlers.keys()].filter(route => !routes.has(route)).map(route => [route, route, {}]);
  for (const [name, route, body] of [...callbacks, ...extra]) {
    assert.ok(handlers.has(route), "Missing POST handler for " + route);
    const response = await post(route, body, { ...headers, "X-Agent-Session-ID": "missing-session" });
    assert.ok([401, 403, 404].includes(response.status), name + " returned " + response.status);
  }
  t.diagnostic(`${callbacks.length} tools match ${routes.size} plugin routes. All ${handlers.size} dashboard routes rejected an unknown session.`);

  const surface = "dashboard_terminal", userId = 73;
  const instruction = "Make a Markdown document, calendar event and task in the test workspace.";
  api.db.prepare("INSERT INTO users(id,username,email,password_hash) VALUES (?,?,?,?)")
    .run(userId, "fixture", "fixture@example.invalid", "unused");
  const conversation = api.createConversation({ userId, title: "Local tool QA" });
  const session = api.createRuntimeSession({
    userId, surface, conversationId: conversation.id, hermesSessionId: external,
    workspaceKey: external, activeDirectory: root, filesystemMode: "restricted",
    agentName: "bread", chatSessionId: null, clusterId: null, gardenId: null, pageSlug: null,
  });
  const grant = api.brokerCapabilities({
    plan: api.planTask({ request: instruction, authenticated: true }),
    userId, surface, workspaceRoot: root, grants: [], superAgent: true,
  });
  api.persistCapabilityDecision(session.id, api.decisionForGrant(grant, root));
  const run = api.beginRuntimeRun({ runtimeSessionId: session.id, instruction, dispatch: { clientMessageId: "qa" } });
  const refs = new Map();
  for (const [name, route, body] of requests) {
    assert.equal(grant.allowedTools[name], true, name);
    for (const [key, value] of Object.entries(body.args)) {
      if (refs.has(value)) body.args[key] = refs.get(value);
    }
    const response = await post(route, body);
    const result = await response.json();
    assert.equal(response.status, 200, name + " " + (result.code ?? result.error));
    assert.equal(result.ok, true, name);
    if (name === "plan_create_task") refs.set("$task", result.data.created.ref);
    if (name === "plan_search_tasks") assert.equal(result.data.tasks[0].ref, refs.get("$task"));
    if (name === "schedule_create") refs.set("$schedule", result.data.schedule.id);
    if (name === "schedule_list") assert.equal(result.data.schedules[0].id, refs.get("$schedule"));
    if (name === "hook_create") refs.set("$hook", result.data.hook.id);
    if (name === "hook_list") assert.equal(result.data.hooks[0].id, refs.get("$hook"));
    if (name === "schedule_delete" || name === "hook_delete") assert.equal(result.data.deleted, true);
    if (name === "calendar_create_event") refs.set("$event", result.data.event.id);
    if (name === "calendar_delete_event") assert.equal(result.data.deleted, true);
    if (name === "artifact_create") refs.set("$artifact", result.data.artifact.id);
    if (name === "artifact_read") assert.match(result.data.content, /Revised[\s\S]*Extra paragraph/);
    if (name === "workspace_read") assert.match(JSON.stringify(result.data.lines), /patched qa/);
    if (name === "skill_lesson") assert.equal(result.data.saved, true);
    if (name === "bambu_print_prepare") assert.ok(result.jobId);
  }
  api.finishRuntimeRun(run.id, "completed");
  t.diagnostic(`${requests.length} requests passed for ${new Set(requests.map(([name]) => name)).size} tools`);
});
