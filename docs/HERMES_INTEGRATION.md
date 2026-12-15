# Hermes integration

Hermes backs Breadboard's Terminal, Garden chat, and Quartz page assistant. The
browser-facing contract is the `/api/hermes/*` route tree; the implementation is
under `dashboard/src/lib/hermes`, and the provider adapter lives under
`dashboard/src/lib/agent-runtime`.

## Ownership and trust

Breadboard is the control plane and durable system of record. It owns:

- authenticated users, conversations, messages, memory, gardens, and artifacts;
- runtime-session mappings and event journals;
- capability decisions, filesystem grants, approvals, expiry, and revocation;
- connection credentials, skill review state, proposals, and audit records;
- validation and execution of terminal, Garden, artifact, MCP, and GBrain tools.

Hermes receives a bounded system prompt, selected model/reasoning settings, and
the first-party `breadboard` toolset plus `web`, `tokenjuice`, `delegation`,
and `clarify`.
Its native memory and coding context are disabled in the embedded profile. A
lost Hermes live session can be reconstructed from Breadboard's canonical
transcript.

`delegation` exposes Hermes's own `delegate_task`: children inherit the
session's toolsets (never more), run under their own task id, and authorize
every Breadboard tool call under the root session. The plugin resolves a child
task id to the root through `tools.delegate_tool.resolve_root_task_id` and
sends the child id in `X-Agent-Subagent-ID` for audit only; the per-turn
capability decision governs the child's calls exactly as it governs the
parent's. `[persona: <slug>]` at the start of a delegated goal hires an
agency-agents specialist; the Hermes process needs `AGENCY_AGENTS_PATH` for the
slug to resolve, which both launchers set.

`clarify` lets the model ask the user a question mid-turn and wait. The
gateway's `clarify.request` becomes the normalized `clarify.requested` event
(`clarify.expire` → `clarify.expired`); surfaces show it as a card with the
choices as buttons and a text field, and a message typed into the composer
while the question is open is sent as the answer rather than queued. Answers
go through `POST /api/hermes/clarifications/:requestId` → runtime
`resolveClarification` → `clarify.respond`, and are stored in the transcript
as a course correction on the response in progress. A reconnect recovers the
open question from `session.turn_result` (`waiting_for_clarification`). Turns
with no one watching — delivery channels and hooks, `interactive: false` on
`startRun` — are answered by the adapter itself with a standing "choose and
continue" instruction so nothing blocks on the tool's one-hour timeout.

Both launchers also turn on Hermes's tool-loop hard stop
(`tool_loop_guardrails.hard_stop_enabled`): a tool call repeated unchanged
after five identical failures, or one tool failing eight times in a turn,
ends the turn with a message instead of running out the iteration budget.

## Request flow

1. The dashboard authorizes the Breadboard conversation and active Garden.
2. A server-owned capability decision selects knowledge, technical-read, or
   scoped-implementation permissions. The decision lasts for the turn and is
   revoked on completion, cancellation, failure, or replacement by a new turn.
   Active turns have no fixed wall-clock permission cutoff.
3. `HermesRuntimeAdapter` creates/restores a Hermes session through the
   authenticated loopback gateway.
4. Hermes streams JSON-RPC events; Breadboard normalizes and journals them before
   SSE delivery to the authorized browser.
5. Tool calls return to `/api/hermes/tools/*`, where the full scope is checked
   again. A model-provided path, command, connection, or Garden id never grants
   authority.

Normalized events include assistant deltas/completion, reasoning status, tool
start/completion, permission requests, verification updates, session status,
errors, cancellation, and artifact lifecycle events.

## API inventory

The main route groups are:

```text
/api/hermes/health
/api/hermes/agents
/api/hermes/models
/api/hermes/commands
/api/hermes/capabilities
/api/hermes/mcp
/api/hermes/prompts
/api/hermes/skills
/api/hermes/artifacts
/api/hermes/sessions
/api/hermes/sessions/[sessionId]/messages|events|steer|abort
/api/hermes/permissions/[requestId]
/api/hermes/tools/agent-loop|artifacts|capabilities|garden|mcp|memory|patent-disclosure|premortem|terminal|watch
```

Quartz uses `/api/quartz-ai/*` as its public/authenticated proxy and never calls
Hermes directly.

## Workspaces and capabilities

Per-session workspaces live below `HERMES_ROOT`. Hermes itself uses a separate
`HERMES_HOME`. Real host paths are reachable only through Breadboard's canonical
filesystem grants and validated terminal broker.

Knowledge mode cannot mutate repositories or execute commands. Technical-read
mode permits bounded source inspection. Scoped implementation permits only the
approved roots, path patterns, commands, tools, skills, and duration. Completion,
cancellation, failure, or expiry revokes the decision.

## Skills

Reviewed first-party skills are checked in under `hermes-skills/prebuilt`.
Downloaded skills move through quarantine and explicit review before entering
approved or coding-conditional stores. Skill metadata cannot widen an active
capability decision.

Server-side prompt fragments live under `hermes-config/system`. They are composed
with the surface context and current capability decision by Breadboard; they are
not runtime credentials or browser assets.

## Agent loop engineering

The cloned [Agent Loop Engineering Kit](https://github.com/AlekseiUL/agent-loop-engineering-kit)
lives at `vendor/agent-loop-engineering-kit/` (pinned at `d8c814e`) and is reachable
through the reviewed `agent-loop-engineering` skill and the `agent_loop_run`
tool on Terminal and Garden Chat. The kit turns a repeated agent task into a
bounded loop contract — risk class, trigger, inputs, state, allowed tools,
forbidden actions, verification, stop conditions, human gates, receipt — and
then validates, scores and dry-runs that contract.

The kit designs and checks loops; it never executes one. `agent-loop-service.ts`
exposes only `init`, `validate`, `score`/`evaluate`, `dry-run`,
`render-receipt` and `privacy-scan`. Upstream `smoke` is unreachable because it
shells out to `bash scripts/smoke.sh` and `pytest` in the working directory.
Every positional path and every `--out` value is resolved inside the session's
own workspace, with absolute paths, drive letters, `..` and symlinked ancestors
rejected, so a model cannot point `validate` or `privacy-scan` at the user's
home directory and read the result back into chat.

Breadboard schedules nothing from this capability. The validated spec and its
activation conditions are handed to the user, who sets up any recurrence
deliberately through Breadboard's own scheduler.

Runtime: `vendor/agent-loop-engineering-kit/.venv` (Python 3.11+, PyYAML, jsonschema),
overridable with `BREADBOARD_AGENT_LOOP_ROOT` and `BREADBOARD_AGENT_LOOP_PYTHON`.

## Patent disclosure guidance

The cloned [Patent Disclosure Skill](https://github.com/handsomestWei/patent-disclosure-skill)
lives at `vendor/patent-disclosure-skill/`, pinned to commit `ecd62fd`. Terminal and
Garden Chat can select the reviewed `patent-disclosure-skill` wrapper and open
its text guidance through the read-only `patent_disclosure_guide` tool. Strong
patent drafting, patent-reading, figure-planning and office-action-response
requests select the wrapper automatically; `/patent-disclosure-skill` selects
it explicitly.

The packaged closure contains only tracked text under `prompts/`, `references/`,
`docs/` and `examples/`, plus the upstream root guidance and notices. Python,
shell, CAD, browser automation, installers, generated images and mutable output
directories are excluded and cannot be reached through the tool. Breadboard's
workspace, Office, artifact, image and web capabilities remain the execution
surface. See [PATENT_DISCLOSURE_INTEGRATION.md](./PATENT_DISCLOSURE_INTEGRATION.md)
for the full capability and security contract.

## Configuration and startup

Copy `.env.example` and `dashboard/.env.example` for standalone development.
The important variables are documented in [HERMES_RUNTIME.md](./HERMES_RUNTIME.md).
Normally `npm run dev` generates local secrets, starts Hermes after ChatMock, and
shares the exact same values with the dashboard process.

The Electron build packages the pinned `hermes-agent` checkout, `hermes-config`,
and `hermes-skills`; it does not package or provision the retired runtime clone.

## Tool results: limitations and waiting

Every Breadboard tool result can carry two shared signals. Use them instead of
burying a limitation in a field only the model might notice.

- `tell_the_user` (a sentence or a list), `degraded` (a sentence or
  `{detail}`), `unavailable` (a sentence or `{detail}`): part of the job did
  not happen. The Breadboard plugin hoists these to the top of the result, the
  runtime prompt tells the agent to say them in one plain sentence, and
  `lib/hermes/tool-notices.ts` appends any the final answer left out
  (`withToolNotices`, applied in `emitStableAnswer`). Arrays of codes, `null`
  and `false` are ignored.
- `pending: { detail, retryAfterSeconds }`: nothing was done yet because a
  dependency is still downloading or starting, and asking again is safe. The
  plugin's `_call_breadboard` waits and calls again inside the same tool call
  (budget `BREADBOARD_PENDING_WAIT_SECONDS`, default 600; Stop interrupts it),
  so the agent's turn stays active instead of ending with "it is downloading".
  Past the budget the last result returns with a `tell_the_user` notice.
  Paths outside the plugin wait themselves (for example
  `humanizerCheckWhenReady`).

A hard failure the agent recovered from needs only the one line about what it
used instead; one it could not get past is always said.
