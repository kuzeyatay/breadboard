import {
  CHAT_MODEL_SENTINEL,
  DEFAULT_ASSISTANT_MODELS,
  DEFAULT_MODEL,
  formatAssistantModelName,
  GLOBAL_MODEL_SENTINEL,
  normalizeAssistantModelId,
} from "../../ai-models.ts";
import { systemPromptText } from "../../system-prompts/service.ts";
import { boundPromptContext, HERMES_SYSTEM_PROMPT_LIMIT } from "../../hermes/prompt-budget.ts";
import { hermesPromptText } from "../hermes-prompt.ts";
import { hermesToolAccess } from "../hermes-tool-access.ts";
import { readHermesConfig } from "../../hermes/config.ts";
import { loadChatmockModelCatalog } from "../../chatmock-model-catalog.ts";
import type { NormalizedAgentEvent } from "../../hermes/events.ts";
import {
  hermesModelIdentityPrompt,
  modelProviderFromId,
  type HermesModelIdentity,
} from "../../hermes/model-identity.ts";
import { resolveWorkspace } from "../../hermes/workspace.ts";
import { prepareStoredWorkspace } from "../../storage/workspace-access.ts";
import type {
  AgentRuntime,
  CreateRuntimeSessionInput,
  ResolveRuntimeApprovalInput,
  ResolveRuntimeClarificationInput,
  RestoreRuntimeSessionInput,
  RuntimeSession,
  RuntimeSessionReference,
  StartRuntimeRunInput,
} from "../contracts.ts";
import type { AgentRuntimeConfig } from "../config.ts";
import { getMcpConnectionBySlug } from "../../hermes/mcp-connections.ts";
import { beginMcpAuthentication } from "../../hermes/mcp-oauth.ts";
import {
  createHermesEventNormalizationState,
  normalizeHermesEvent,
  type RawHermesEvent,
} from "../hermes-events.ts";
import {
  HermesRpcClient,
  HermesRpcErrorResponse,
} from "../hermes-wire.ts";
import {
  acquireServiceLease,
  releaseSupervisorLease,
  type SupervisorLease,
} from "../../supervisor-control.ts";
import {
  addProxyMcpConnection,
  proxyMcpDiscovery,
  setProxyMcpConnectionConnected,
} from "../mcp-proxy.ts";

const BREADBOARD_TOOLSET = "breadboard";
const WEB_TOOLSET = "web";
// Recovers text the compression stage elided from an oversized tool result.
// Compression happens to any tool's output, so the way back has to be on
// whenever any tool is.
const TOKENJUICE_TOOLSET = "tokenjuice";
// `delegate_task`: Hermes-native fan-out into child agents that inherit this
// session's toolsets (breadboard + web + tokenjuice; the child list is
// intersected with the parent's, so a child can never gain a Hermes toolset
// the session lacks). The Chief-of-Staff and ARIS prompts already instruct the
// model to call it, and `subagent.*` events are already normalized — the tool
// itself was the missing piece. Children authorize their Breadboard tool
// calls under the root session (the plugin resolves child task ids through
// delegate_tool.resolve_root_task_id), so the per-turn capability decision
// still governs every call they make.
const DELEGATION_TOOLSET = "delegation";
// Hermes's cross-platform cua-driver tool. It is present from session creation
// because Hermes toolsets are immutable; turn guidance decides when the model
// may reach for it, and Super Agent treats it as a last resort.
const COMPUTER_USE_TOOLSET = "computer_use";
// `clarify`: the model asks the user a question mid-turn and waits. Surfaces
// render it as a card (choices + typed answer) and relay the answer through
// `clarify.respond`; headless turns (Telegram, WhatsApp, email, hooks) are
// answered by the adapter itself so nothing blocks on a person who is not
// there. Hermes strips it from delegated children.
const CLARIFY_TOOLSET = "clarify";
// What a headless turn hears back when the model asks a question no one can
// answer. Phrased as an instruction so the model continues instead of asking
// again.
const HEADLESS_CLARIFY_ANSWER =
  "No one can answer this tool prompt right now. Continue with reasonable assumptions only for optional preferences. If required source information is missing or unreadable, answer the supported parts and ask the user for that exact information in your final reply; do not guess it.";
const BREADBOARD_AGENT = "breadboard";
const CHATMOCK_PROVIDER = "chatmock";
const TURN_RESULT_POLL_MS = 1_000;
const RUNNING_HEARTBEAT_MS = 10_000;
const TURN_RECOVERY_TIMEOUT_MS = 30_000;

interface HermesSessionCreateResult {
  session_id: string;
  stored_session_id: string;
}

/** The id Hermes knows a Breadboard turn by: its own, unless it was folded into another. */
function runtimeTurnIdFor(session: HermesSessionState, turnId: string): string {
  return session.turnAlias?.turnId === turnId ? session.turnAlias.runtimeTurnId : turnId;
}

/** Re-stamps frames of a turn that absorbed a Breadboard prompt with that prompt's id. */
function withAliasedTurn(session: HermesSessionState, raw: RawHermesEvent): RawHermesEvent {
  const alias = session.turnAlias;
  if (!alias || !isRecord(raw.payload) || raw.payload.turn_id !== alias.runtimeTurnId) return raw;
  return { ...raw, payload: { ...raw.payload, turn_id: alias.turnId } };
}

/** Waits between asking Hermes again for a steer it momentarily rejected. */
const STEER_RETRY_DELAYS_MS = [150, 250, 400, 600];
/** How often a held steer asks again while its run is still working. */
const STEER_HOLD_INTERVAL_MS = 200;
/** A held steer is given back to the follow-up queue after this long. */
const STEER_HOLD_LIMIT_MS = 30 * 60_000;
/** Hermes answers 4010 when the session has no agent that can take a steer. */
const HERMES_STEER_UNSUPPORTED_CODE = 4010;

interface HermesSessionState extends RuntimeSession {
  liveSessionId: string;
  model?: string;
  reasoningEffort?: string;
  /**
   * Whether the current turn has a person who can answer a `clarify`
   * question. Set per run; false for delivery-channel and hook turns.
   */
  interactive?: boolean;
  /**
   * The model the user actually picked, which is not always the one named on
   * the wire: provider-prefixed ids travel as the `default` sentinel. Kept
   * apart from `modelIdentity`, which holds the model that ended up serving.
   */
  selectedModel?: string;
  modelIdentity?: HermesModelIdentity;
  activeTurnId?: string;
  activeTurnText?: string;
  /** Exact turn acknowledged by prompt.submit and therefore safe to recover. */
  submittedTurnId?: string;
  /**
   * Counts accepted steers. Every open event stream compares it with the count
   * it last saw and seals its streamed draft when a steer has landed since.
   */
  redirectGeneration?: number;
  /**
   * Set when Hermes was still running another turn as this prompt arrived and
   * folded the prompt into that turn instead of starting a new one. Hermes
   * keeps stamping the old turn's id on everything; `turnId` is the id
   * Breadboard gave the run that now owns the answer.
   */
  turnAlias?: { runtimeTurnId: string; turnId: string };
  serviceLease?: SupervisorLease | null;
  serviceLeaseAcquisition?: Promise<SupervisorLease | null>;
  /** A prepared artifact context may never start a model turn or event stream. */
  preparationLeaseTimer?: ReturnType<typeof setTimeout>;
  /**
   * Live streamSession generators sharing `serviceLease`. The browser pump,
   * rebinds and recovery can overlap on one session; only the last one out
   * may release, or Hermes idles out under a still-running turn.
   */
  leaseHolders?: number;
  /** Keeps the on-demand subscription proxy alive, owned by correlated turn. */
  subscriptionLeases?: Map<string, SupervisorLease>;
  /** Keeps the runtime and model proxy alive after the visible reply finishes. */
  maintenanceTurnId?: string;
  maintenanceComplete?: Promise<void>;
  finishMaintenance?: () => void;
  startGeneration?: number;
}

interface HermesTurnResult {
  maintenance_running?: boolean;
  state?:
    | "running"
    | "waiting_for_permission"
    | "waiting_for_clarification"
    | "completed"
    | "failed"
    | "aborted"
    | "unknown";
  turn_id?: string;
  approval?: unknown;
  /** The pending `clarify.request` payload, request_id included. */
  clarify?: unknown;
  payload?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clarifyRequestId(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const id = value.request_id ?? value.id;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

function approvalFingerprint(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of ["request_id", "id", "pattern_key"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return `${key}:${candidate.trim()}`;
    }
  }
  const command = typeof value.command === "string" ? value.command : "";
  const description =
    typeof value.description === "string" ? value.description : "";
  return command || description
    ? `content:${command}\u0000${description}`
    : undefined;
}


function imageBase64(dataUrl: string): string {
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

/**
 * Hermes runtime adapter. Sessions contain Breadboard's capability-checked
 * plugin plus Hermes's read-only web tools. Filesystem, terminal, mutation,
 * and user-data authority remain behind Breadboard's internal routes.
 */

function isModelSentinel(value: string): boolean {
  return value === GLOBAL_MODEL_SENTINEL || value === CHAT_MODEL_SENTINEL;
}

export class HermesRuntimeAdapter implements AgentRuntime {
  readonly kind = "hermes" as const;
  private readonly client: HermesRpcClient;
  private readonly sessions = new Map<string, HermesSessionState>();
  private readonly config: AgentRuntimeConfig["hermes"];

  constructor(config: AgentRuntimeConfig["hermes"]) {
    this.config = config;
    this.client = new HermesRpcClient(config);
    this.client.subscribe((event) => this.answerHeadlessClarify(event));
    this.client.subscribe((event) => this.trackMaintenance(event));
  }

  private trackMaintenance(event: RawHermesEvent): void {
    if (event.type !== "session.maintenance" || !isRecord(event.payload)) return;
    const session = [...this.sessions.values()].find((item) => item.liveSessionId === event.session_id);
    if (!session) return;
    const turnId = typeof event.payload.turn_id === "string" ? event.payload.turn_id : "uncorrelated";
    if (event.payload.running === true) {
      if (session.maintenanceTurnId === turnId) return;
      session.finishMaintenance?.();
      session.maintenanceTurnId = turnId;
      session.maintenanceComplete = new Promise<void>((resolve) => { session.finishMaintenance = resolve; });
      void this.recoverMaintenanceCompletion(session, turnId);
    } else if (session.maintenanceTurnId === turnId) {
      session.maintenanceTurnId = undefined;
      session.finishMaintenance?.();
      session.finishMaintenance = undefined;
      session.maintenanceComplete = undefined;
      void this.releaseModelServiceLease(session, turnId).catch(() => undefined);
      if (!session.leaseHolders) {
        void this.releaseSessionLease(session).catch(() => undefined);
      }
    }
  }

  private async recoverMaintenanceCompletion(session: HermesSessionState, turnId: string): Promise<void> {
    // The completion frame can be lost on disconnect after the visible stream
    // closes. Recover the gate so neither leases nor the next send get stuck.
    let failures = 0;
    while (session.maintenanceTurnId === turnId) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        session.maintenanceComplete,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, 10_000); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (session.maintenanceTurnId !== turnId) return;
      try {
        const result = await this.client.request<HermesTurnResult>("session.turn_result", {
          session_id: session.liveSessionId, turn_id: turnId,
        });
        failures = 0;
        if (result.maintenance_running !== false && result.state !== "unknown") continue;
      } catch {
        if (++failures < 3) continue;
      }
      this.trackMaintenance({ type: "session.maintenance", session_id: session.liveSessionId,
        payload: { running: false, turn_id: turnId } });
    }
  }

  /**
   * The model this turn will actually run on — and, when the choice travelled
   * as the `chat` sentinel, the step that makes the sentinel say so.
   *
   * A provider-prefixed id cannot be named to Hermes (see
   * hermes/model-selection.ts), so it is sent as `chat` and ChatMock expands
   * the sentinel from its stored chat model. That indirection is only truthful
   * while the stored model *is* the chosen one, and nothing kept the two in
   * step: the picker wrote it once, at click time, so any later drift —
   * another surface, another ChatMock home, a value stored before this choice —
   * left the sentinel pointing somewhere else. A chat showing "Claude Opus 5"
   * then ran on the stored `gpt-5.6-sol`, i.e. on ChatGPT, and died with
   * ChatGPT's error.
   *
   * So the choice is asserted here, immediately before prompt.submit, instead
   * of assumed. ChatMock replies with what `chat` now resolves to: the chosen
   * model, or the stand-in quota failover has put in its place — and the
   * stand-in is what genuinely answers, so it is the honest identity to hand
   * Hermes.
   *
   * `chat`, not `default`: the background model that Learn, councils and
   * Thought Topology run on is chosen on the profile page, and a chat turn
   * must not overwrite it. A legacy `default` on the wire is still read.
   */
  private async resolveModelIdentity(
    wireModel: string | undefined,
    selectedModel?: string,
  ): Promise<HermesModelIdentity> {
    const normalizedWire = normalizeAssistantModelId(wireModel);
    const normalizedSelection = normalizeAssistantModelId(selectedModel);
    const chosen =
      normalizedSelection && !isModelSentinel(normalizedSelection)
        ? normalizedSelection
        : null;
    let model =
      chosen ??
      (normalizedWire && !isModelSentinel(normalizedWire)
        ? normalizedWire
        : DEFAULT_MODEL);

    if (normalizedWire === CHAT_MODEL_SENTINEL) {
      // With no concrete choice to assert — or when asserting it failed — read
      // what the sentinel resolves to, so the identity is still whatever will
      // actually answer rather than a claim about a model that will not.
      const serving =
        (chosen ? await this.pinChatModel(chosen) : null) ??
        (await this.chatServingModel());
      if (serving) model = serving;
    } else if (normalizedWire === GLOBAL_MODEL_SENTINEL) {
      // A turn that explicitly asked for the background model runs on
      // whatever the profile page chose; report that, never rewrite it.
      const serving = await this.servingModel();
      if (serving) model = serving;
    }

    return { model, provider: modelProviderFromId(model) };
  }

  /** Point ChatMock's `chat` at `model`; answers what it now resolves to. */
  private pinChatModel(model: string): Promise<string | null> {
    return this.chatmockServingModel(
      "/settings/chat-model",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
      },
      "chatModel",
    );
  }

  /** What ChatMock's `chat` resolves to right now. */
  private chatServingModel(): Promise<string | null> {
    return this.chatmockServingModel("/settings/chat-model", undefined, "chatModel");
  }

  /** What ChatMock's `default` resolves to right now. */
  private servingModel(): Promise<string | null> {
    return this.chatmockServingModel("/settings/model-health");
  }

  /**
   * Read the model ChatMock's `default` stands for from one of its settings
   * endpoints. Both name it, under the key each uses for it.
   */
  private async chatmockServingModel(
    endpoint: string,
    init?: RequestInit,
    key: "chatModel" | "servingModel" = "servingModel",
  ): Promise<string | null> {
    try {
      const response = await fetch(`${this.config.chatmockBaseUrl}${endpoint}`, {
        ...init,
        headers: { Accept: "application/json", ...(init?.headers ?? {}) },
        cache: "no-store",
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) return null;
      const payload = await response.json() as {
        chatModel?: unknown;
        servingModel?: unknown;
        defaultModel?: unknown;
      };
      const serving = normalizeAssistantModelId(
        key === "chatModel"
          ? payload.chatModel
          : payload.servingModel ?? payload.defaultModel,
      );
      return serving && !isModelSentinel(serving) ? serving : null;
    } catch {
      // ChatMock's local state is advisory here: a failed probe must not stop
      // the user's actual model request.
      return null;
    }
  }

  private systemPrompt(
    identity: HermesModelIdentity,
    additional?: string,
    userId?: number | null,
  ): string {
    const required = [
      systemPromptText("runtime-base", userId),
      hermesModelIdentityPrompt(identity),
    ].filter(Boolean).join("\n\n");
    // Defense in depth for every caller, including ones that append context
    // after composeHermesSystemPrompt. The current user text is never clipped.
    const context = boundPromptContext(additional?.trim() ?? "",
      HERMES_SYSTEM_PROMPT_LIMIT - required.length - 2);
    return [required, context].filter(Boolean).join("\n\n");
  }

  get enabled(): boolean {
    return Boolean(this.config.baseUrl && this.config.sessionToken);
  }

  dispose(): void {
    this.client.close();
    for (const session of this.sessions.values()) {
      session.startGeneration = (session.startGeneration ?? 0) + 1;
      session.maintenanceTurnId = undefined;
      session.finishMaintenance?.();
      void this.releaseSessionLease(session);
      for (const lease of session.subscriptionLeases?.values() ?? []) {
        void releaseSupervisorLease(lease);
      }
    }
    this.sessions.clear();
  }

  private async ensureSessionLease(session?: HermesSessionState): Promise<SupervisorLease | null> {
    if (!session) return acquireServiceLease("hermes", "garden-chat");
    if (session?.serviceLease) return session.serviceLease;
    // Dispatch and the event pump start together. Share the in-flight acquire,
    // otherwise each reserves a slot and the later assignment loses a lease.
    session.serviceLeaseAcquisition ??= acquireServiceLease("hermes", "garden-chat")
      .then((lease) => (session.serviceLease = lease))
      .finally(() => { session.serviceLeaseAcquisition = undefined; });
    return session.serviceLeaseAcquisition;
  }

  private async releaseSessionLease(session: HermesSessionState): Promise<void> {
    this.clearPreparationLeaseTimer(session);
    if (session.serviceLeaseAcquisition) await session.serviceLeaseAcquisition.catch(() => undefined);
    const lease = session.serviceLease;
    // Detach before awaiting so a new holder cannot borrow the released lease,
    // and this cleanup cannot erase a replacement acquired in the meantime.
    session.serviceLease = null;
    await releaseSupervisorLease(lease);
  }

  private clearPreparationLeaseTimer(session: HermesSessionState): void {
    if (session.preparationLeaseTimer) clearTimeout(session.preparationLeaseTimer);
    session.preparationLeaseTimer = undefined;
  }

  private boundPreparationLease(session: HermesSessionState): void {
    // Match the normal stream's pre-dispatch allowance. First-turn specialist
    // artifacts need a durable context, but do not run a Hermes turn, so no
    // stream finally block exists to release their initial service lease.
    session.preparationLeaseTimer = setTimeout(() => {
      session.preparationLeaseTimer = undefined;
      if (!session.leaseHolders && !session.activeTurnId && !session.maintenanceTurnId) {
        void this.releaseSessionLease(session).catch(() => undefined);
      }
    }, 120_000);
    session.preparationLeaseTimer.unref?.();
  }

  private async ensureModelServiceLease(
    session: HermesSessionState,
    identity: HermesModelIdentity,
    turnId?: string,
  ): Promise<void> {
    if (identity.provider !== "cliproxy") return;
    const leaseKey = turnId ?? "uncorrelated";
    if (session.subscriptionLeases?.has(leaseKey)) return;
    const lease = await acquireServiceLease(
      "cliproxy",
      "subscription-model-turn",
    );
    if (!lease) return;
    (session.subscriptionLeases ??= new Map()).set(leaseKey, lease);
  }

  private async releaseModelServiceLease(
    session: HermesSessionState,
    turnId?: string,
  ): Promise<void> {
    const leases = session.subscriptionLeases;
    if (!leases) return;
    const leaseKey = turnId ?? "uncorrelated";
    const lease = leases.get(leaseKey);
    if (!lease) return;
    leases.delete(leaseKey);
    await releaseSupervisorLease(lease);
    if (leases.size === 0) session.subscriptionLeases = undefined;
  }

  async health() {
    if (!this.enabled) return { healthy: false, version: "unknown" };
    try {
      const response = await fetch(`${this.config.baseUrl}/api/status`, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.config.sessionToken}`,
        },
        signal: AbortSignal.timeout(
          Math.min(this.config.requestTimeoutMs, 5_000),
        ),
        cache: "no-store",
      });
      if (!response.ok) return { healthy: false, version: "unknown" };
      const body = await response.json() as Record<string, unknown>;
      return {
        healthy: true,
        version:
          typeof body.version === "string" ? body.version : "unknown",
      };
    } catch {
      return { healthy: false, version: "unknown" };
    }
  }

  async listAgents() {
    return [{
      name: BREADBOARD_AGENT,
      mode: "primary",
      description: "Hermes with Breadboard-owned tools and permissions.",
    }];
  }

  async listModels() {
    try {
      const models = await loadChatmockModelCatalog(this.config.chatmockBaseUrl);
      if (models.length) return models.map((model) => ({
        id: model.id,
        name: model.name || formatAssistantModelName(model.id),
        providerId: CHATMOCK_PROVIDER,
        variants: Object.fromEntries(model.reasoning_efforts.map((effort) => [effort, { reasoningEffort: effort }])),
      }));
    } catch {
      // A gateway outage must leave the built-in choices available.
    }
    return DEFAULT_ASSISTANT_MODELS.map((id) => ({
      id,
      name: formatAssistantModelName(id),
      providerId: CHATMOCK_PROVIDER,
    }));
  }

  async listCapabilities(_directory?: string, userId?: number) {
    const builtIn = [
      "web_search",
      "web_extract",
      "attachment_image",
      "terminal_execute_command",
      "browser_terminal",
      "breadboard_use",
      "open_app",
      "computer_use",
      "garden_list",
      "garden_search",
      "garden_grep",
      "garden_get_page",
      "garden_get_page_context",
      "garden_get_source_excerpt",
      "garden_get_source_figure",
      "garden_get_graph_neighbors",
      "garden_get_learning_spine",
      "garden_get_content_inventory",
      "garden_get_recent_events",
      "garden_run_proposal_validation",
      "garden_list_files",
      "garden_save_note",
      "garden_save_file",
      "garden_decide_proposals",
      "garden_create_folder",
      "garden_move_page",
      "garden_rename_folder",
      "garden_delete_folder",
      "garden_create_note_proposal",
      "garden_propose_page_revision",
      "garden_propose_visualization",
      "artifact_create",
      "artifact_import",
      "artifact_read",
      "artifact_update",
      "artifact_append",
      "artifact_render",
      "artifact_finalize",
      "artifact_list",
      "artifact_search",
      "artifact_fork",
      "artifact_image_generate",
      "interactive_visualizer_create",
      "interactive_visualizer_plan",
      "interactive_visualizer_generate",
      "interactive_visualizer_revise",
      "interactive_visualizer_rollback",
      "interactive_visualizer_cancel",
      "manim_create",
      "to_markdown",
      "video_render",
      "speech_synthesize",
      "premortem_run",
      "factcheck_run",
      "patent_disclosure_guide",
      "watch_run",
      "agent_loop_run",
      "multisim",
      "messaging_send",
      "followups",
      "save_memory",
      "memory_query",
      "workflow_propose",
      "workflow_create",
      "workflow_update",
      "document_skill_read",
      "capability_gap",
      "capability_search",
      "recall_status",
      "recall_search",
      "recall_activity",
      "recall_meetings",
      "recall_frame_context",
      "recall_control",
      "mcp_call",
      "spotify_search",
      "spotify_play",
      "spotify_create_playlist",
      "product_search",
      "feynman_research",
    ];
    const proxy = userId ? proxyMcpDiscovery(userId) : { tools: [], mcp: {} };
    return {
      tools: [...builtIn, ...proxy.tools],
      mcp: proxy.mcp,
    };
  }

  managementDirectory(scope: string | number = "shared"): string {
    return resolveWorkspace(
      readHermesConfig(),
      {
        surface: "dashboard_terminal",
        sessionKey: `capability-discovery-${scope}`,
      },
      { create: true },
    ).directory;
  }

  async createSession(
    input: CreateRuntimeSessionInput,
  ): Promise<RuntimeSession> {
    const workspace = resolveWorkspace(
      readHermesConfig(),
      {
        surface: input.surface,
        sessionKey: input.sessionKey,
        conversationKey: input.conversationKey,
        gardenKey: input.gardenKey,
        pageKey: input.pageKey,
        filesystemMode: input.filesystemMode,
        previousDirectory: input.previousDirectory,
      },
      { create: true },
    );
    await prepareStoredWorkspace(workspace.runtimeDirectory);
    const modelIdentity = await this.resolveModelIdentity(
      input.model,
      input.model,
    );
    const serviceLease = await this.ensureSessionLease();
    let created: HermesSessionCreateResult;
    try {
      created = await this.client.request<HermesSessionCreateResult>(
        "session.create",
        {
        source: "breadboard",
        title: input.title,
        // Hermes itself stays in the isolated runtime directory. Authorized
        // host paths are reached only through Breadboard's validated tools.
        cwd: workspace.runtimeDirectory,
        messages: input.messages ?? [],
        model: input.model ? modelIdentity.model : undefined,
        provider: input.model ? "custom" : undefined,
        reasoning_effort: input.reasoningEffort,
        // Toolsets are immutable for the life of a Hermes session so the
        // provider prompt cache stays stable. Keep read-only web lookup
        // available from session creation; Breadboard's per-turn capability
        // decision still tells the model when current evidence is required.
        enabled_toolsets: [
          BREADBOARD_TOOLSET,
          WEB_TOOLSET,
          TOKENJUICE_TOOLSET,
          DELEGATION_TOOLSET,
          CLARIFY_TOOLSET,
          COMPUTER_USE_TOOLSET,
        ],
        system_prompt: this.systemPrompt(modelIdentity),
        close_on_disconnect: false,
        },
      );
      if (!created.session_id || !created.stored_session_id) {
        throw new Error("Hermes returned an invalid session response.");
      }
    } catch (error) {
      await releaseSupervisorLease(serviceLease);
      throw error;
    }
    const session: HermesSessionState = {
      externalSessionId: created.stored_session_id,
      liveSessionId: created.session_id,
      directory: workspace.directory,
      runtimeDirectory: workspace.runtimeDirectory,
      workspaceKey: workspace.workspaceKey,
      agentName: BREADBOARD_AGENT,
      model: input.model ? modelIdentity.model : undefined,
      reasoningEffort: input.reasoningEffort,
      modelIdentity,
      serviceLease,
    };
    this.sessions.set(session.externalSessionId, session);
    this.boundPreparationLease(session);
    return session;
  }

  async restoreSession(
    input: RestoreRuntimeSessionInput,
  ): Promise<RuntimeSession> {
    // Hermes persistence is explicitly non-canonical. Reconstruct a fresh live
    // session from Breadboard's authorized transcript after every process or
    // dashboard restart rather than trusting Hermes's state database.
    // A replacement abandons the previous runtime, not its canonical chat.
    // Release first: recovery must work even when every lease slot is occupied.
    const previousSession = this.sessions.get(input.externalSessionId);
    if (previousSession) {
      await this.disposeSession(previousSession).catch(() => undefined);
    }
    return this.createSession(input);
  }

  async startRun(input: StartRuntimeRunInput): Promise<void> {
    const session = this.requireSession(input);
    await prepareStoredWorkspace(session.runtimeDirectory);
    // A submitted turn owns its lease through the normal stream/maintenance
    // lifecycle, including while its provider and attachments are preparing.
    this.clearPreparationLeaseTimer(session);
    const generation = session.startGeneration ?? 0;
    // A model/reasoning change must wait too: config.set mutates the same
    // agent that is still summarizing the completed turn.
    await session.maintenanceComplete;
    input.onPreparationPhase?.('maintenance');
    if (generation !== (session.startGeneration ?? 0)) throw new DOMException("Aborted", "AbortError");
    await this.ensureSessionLease(session);
    input.onPreparationPhase?.('session_lease');
    session.interactive = input.interactive !== false;
    const requestedYoloMode = input.yoloMode;
    if (typeof requestedYoloMode === "boolean") {
      await this.setApprovalBypass({
        ...input,
        enabled: requestedYoloMode,
      });
    }
    const requestedModel = input.model?.modelID?.trim();
    input.onPreparationPhase?.('approval');
    const selectedModel =
      normalizeAssistantModelId(input.modelIdentity?.modelID) ??
      (requestedModel && !isModelSentinel(requestedModel)
        ? normalizeAssistantModelId(requestedModel) : null) ??
      session.selectedModel ??
      undefined;
    const modelIdentity = await this.resolveModelIdentity(
      requestedModel ?? session.model,
      selectedModel,
    );
    const turnId = input.messageId?.trim();
    // Hermes can call concrete ChatMock model ids. Leaving `chat` here lets
    // concurrent picker changes/council routing change the provider mid-turn
    // and makes Hermes budget context against an unrelated sentinel model.
    const runtimeModel = modelIdentity.model;
    input.onPreparationPhase?.('model_identity');
    let modelSwitched = false;
    if (runtimeModel !== session.model) {
      // The model id alone. Hermes rejects a `--provider custom` suffix here
      // ("Unknown provider 'custom'") because bare `custom` is a billing class,
      // not a routable provider name — so appending it threw before the prompt
      // was ever submitted, and every model switch died as a silent stalled
      // turn. The provider is already pinned two ways that do survive: the
      // session was created with `provider: "custom"`, and the generated
      // config.yaml pins `model.provider: custom` against the ChatMock base URL.
      await this.client.request("config.set", {
        session_id: session.liveSessionId,
        key: "model",
        value: runtimeModel,
      });
      session.model = runtimeModel;
      modelSwitched = true;
    }
    const requestedReasoning = input.variant?.trim();
    input.onPreparationPhase?.('model_config');
    // Hermes's switch_model re-reads reasoning from config.yaml, which has no
    // effort, so a model switch silently dropped the chat's effort to none and
    // every later call answered in ~2 s without thinking (2026-12-03, 11:15
    // turn: "reasoning_config resolved for gpt-6.2-sol: None"). Re-send it.
    if (
      requestedReasoning &&
      (modelSwitched || requestedReasoning !== session.reasoningEffort)
    ) {
      await this.client.request("config.set", {
        session_id: session.liveSessionId,
        key: "reasoning",
        value: requestedReasoning,
      });
      session.reasoningEffort = requestedReasoning;
    }
    input.onPreparationPhase?.('reasoning_config');
    for (const attachment of input.attachments ?? []) {
      if (attachment.type !== "image") continue;
      await this.client.request("image.attach_bytes", {
        session_id: session.liveSessionId,
        content_base64: imageBase64(attachment.dataUrl),
        filename: attachment.name,
      });
    }
    const runtimeText = hermesPromptText(input.text, input.attachments);
    input.onPreparationPhase?.('attachments');
    await this.ensureModelServiceLease(session, modelIdentity, turnId);
    input.onPreparationPhase?.('model_service');
    // Carry the *choice* forward across turns, not the model that last served:
    // a resolved identity can be a quota stand-in, and re-asserting that as the
    // background model would overwrite the choice with its own substitute.
    session.selectedModel = selectedModel;
    session.modelIdentity = modelIdentity;
    const previousTurnId = session.activeTurnId;
    session.activeTurnId = turnId;
    session.activeTurnText = runtimeText;
    // The event stream is intentionally connected before prompt.submit so no
    // early delta is missed. Until this request is acknowledged, transcript
    // recovery must not inspect the new run: identical consecutive prompts
    // otherwise match the previous user turn and replay its assistant answer.
    session.submittedTurnId = undefined;
    session.turnAlias = undefined;
    try {
      // Preparation above can take half a minute (a recreated runtime, MCP
      // servers, a model switch). A run stopped in that time must not reach
      // the agent: its turn would run with nobody listening, and the person's
      // next message would be folded into it.
      if (input.isCurrent && !input.isCurrent()) throw new DOMException("Aborted", "AbortError");
      const acknowledged = await this.client.request<{ status?: string; active_turn_id?: string }>("prompt.submit", {
        session_id: session.liveSessionId,
        text: runtimeText,
        system_prompt: this.systemPrompt(modelIdentity, input.system, input.userId),
        tool_access: hermesToolAccess(input.tools),
        tool_loop_guardrails: {
          hard_stop_enabled: true,
          // A reference image must not impose a task-wide discovery quota:
          // successful tool descriptions count too, even during productive work.
          // Keep repeated-failure/no-progress detection enabled for every turn.
          exploration_limit: 0,
        },
        ...(turnId ? { client_turn_id: turnId } : {}),
      });
      // Hermes was busy and folded this prompt into the turn already running.
      // That turn answers it under its own id, so follow that id as this run:
      // otherwise every event is dropped as another turn's and every steer is
      // refused for naming a turn Hermes never started.
      if (turnId && (acknowledged?.status === "redirected" || acknowledged?.status === "steered")) {
        const runtimeTurnId = typeof acknowledged.active_turn_id === "string" && acknowledged.active_turn_id
          ? acknowledged.active_turn_id
          : previousTurnId;
        if (runtimeTurnId && runtimeTurnId !== turnId) session.turnAlias = { runtimeTurnId, turnId };
      }
      session.submittedTurnId = turnId;
      input.onPreparationPhase?.('submit');
    } catch (error) {
      if (session.activeTurnId === turnId) {
        session.activeTurnId = undefined;
        session.activeTurnText = undefined;
        session.submittedTurnId = undefined;
      }
      await this.releaseModelServiceLease(session, turnId);
      throw error;
    }
  }

  async steerRun(
    input: StartRuntimeRunInput & { clientRequestId: string },
  ): Promise<boolean> {
    const session = this.requireSession(input);
    await prepareStoredWorkspace(session.runtimeDirectory);
    await this.ensureSessionLease(session);
    // Images belong to this correction, never the session's next-prompt tray.
    const images = (input.attachments ?? []).flatMap((attachment) =>
      attachment.type === "image"
        ? [{ content_base64: imageBase64(attachment.dataUrl), filename: attachment.name }]
        : [],
    );
    const text = hermesPromptText(input.text, input.attachments);
    // Hermes takes a steer only while a model request or a tool batch is in
    // flight. Everywhere else in a working turn it answers "rejected": the
    // prompt is still being prepared and has not been submitted, the agent is
    // being built, a tool batch just returned, context is being compressed.
    // None of those mean the turn cannot be steered, only that it cannot be
    // steered this instant. A caller that can say whether its run is still
    // alive (`isCurrent`) has the steer held and offered again until Hermes
    // takes it or the run ends; only then does the message go to the
    // follow-up queue. Without `isCurrent` the wait stays brief.
    const holdUntil = Date.now() + STEER_HOLD_LIMIT_MS;
    for (let attempt = 0; ; attempt += 1) {
      if (input.isCurrent && !input.isCurrent()) return false;
      let result: { status?: string } | undefined;
      try {
        result = await this.client.request<{ status?: string }>("session.redirect", {
          // Read per attempt: a runtime recreated mid-wait has a new live
          // session, and a prompt Hermes folded into a running turn gets its
          // alias only once prompt.submit is acknowledged.
          session_id: session.liveSessionId,
          text,
          ...(images.length ? { images } : {}),
          // Breadboard owns the follow-up queue and its run identities. Hermes
          // must not start a hidden successor during its agent-build window.
          queue_if_unavailable: false,
          ...(input.messageId ? { expected_turn_id: runtimeTurnIdFor(session, input.messageId) } : {}),
        });
      } catch (error) {
        if (!(error instanceof HermesRpcErrorResponse) || error.code !== HERMES_STEER_UNSUPPORTED_CODE) throw error;
        // "No agent that can take a steer" is also what a session answers
        // before its first agent exists. Held, it is asked again like any
        // other refusal; an agent that truly cannot be steered just means the
        // message is delivered when the run ends, as the next turn.
        if (!input.isCurrent) return false;
        result = { status: "rejected" };
      }
      if (result?.status === "redirected") {
        session.redirectGeneration = (session.redirectGeneration ?? 0) + 1;
        return true;
      }
      if (result?.status !== "rejected") break;
      if (input.isCurrent) {
        if (Date.now() >= holdUntil) return false;
        await new Promise((resolve) => setTimeout(resolve,
          STEER_RETRY_DELAYS_MS[attempt] !== undefined
            ? Math.min(STEER_RETRY_DELAYS_MS[attempt], STEER_HOLD_INTERVAL_MS)
            : STEER_HOLD_INTERVAL_MS));
        continue;
      }
      if (attempt >= STEER_RETRY_DELAYS_MS.length) return false;
      await new Promise((resolve) => setTimeout(resolve, STEER_RETRY_DELAYS_MS[attempt]));
    }
    throw new Error("Hermes did not acknowledge the course correction.");
  }

  async *streamSession(
    input: RuntimeSessionReference,
    signal?: AbortSignal,
    onConnected?: () => void,
  ): AsyncGenerator<NormalizedAgentEvent, void, unknown> {
    const session = this.requireSession(input);
    await this.ensureSessionLease(session);
    session.activeTurnId ??= input.messageId;
    session.activeTurnText ??= input.instruction;
    const state = createHermesEventNormalizationState();
    const streamAbort = new AbortController();
    const abortStream = () => streamAbort.abort();
    signal?.addEventListener("abort", abortStream, { once: true });
    const rawIterator = this.client.events(
      session.liveSessionId,
      streamAbort.signal,
      onConnected,
    )[Symbol.asyncIterator]();
    let nextRaw: Promise<IteratorResult<RawHermesEvent>> = rawIterator.next();
    let recoverySupported = true;
    let streamError: unknown;
    let recoveryUnknownSince: number | undefined;
    let activeApprovalFingerprint: string | undefined;
    let activeClarifyRequestId: string | undefined;
    let lastRunningHeartbeatAt = 0;
    // The iterator's own reference is authoritative. Session fields are
    // mutable because the same live Hermes session serves later turns.
    // A pre-dispatch viewer has no run yet. With a durable resolver, cached
    // session fields can still describe an interrupted *previous* turn.
    let streamTurnId = input.messageId ?? (input.resolveActiveTurn ? undefined : session.activeTurnId);
    let streamTurnText = input.instruction ?? (input.resolveActiveTurn ? undefined : session.activeTurnText);
    const completedToolCallIds = new Set<string>();
    let seenRedirectGeneration = session.redirectGeneration ?? 0;
    const normalizeWithRecoveredTools = (
      raw: RawHermesEvent,
    ): NormalizedAgentEvent[] => {
      const rawEvents: RawHermesEvent[] = [];
      const payload = isRecord(raw.payload) ? raw.payload : {};
      const redirectGeneration = session.redirectGeneration ?? 0;
      if (redirectGeneration !== seenRedirectGeneration) {
        seenRedirectGeneration = redirectGeneration;
        // The draft streamed before an accepted steer was superseded by it.
        // A completed turn already carries its own final text.
        if (raw.type !== "message.complete") {
          rawEvents.push({
            type: "session.redirected",
            session_id: session.liveSessionId,
            payload: typeof payload.turn_id === "string" ? { turn_id: payload.turn_id } : {},
          });
        }
      }
      if (raw.type === "message.complete" && Array.isArray(payload.completed_tools)) {
        for (const value of payload.completed_tools.slice(0, 256)) {
          if (!isRecord(value)) continue;
          const toolCallId =
            typeof value.tool_id === "string"
              ? value.tool_id
              : typeof value.toolCallId === "string"
                ? value.toolCallId
                : "";
          const toolName =
            typeof value.name === "string"
              ? value.name
              : typeof value.toolName === "string"
                ? value.toolName
                : "";
          if (!toolCallId.trim() || !toolName.trim()) continue;
          rawEvents.push({
            type: "tool.complete",
            session_id: session.liveSessionId,
            payload: {
              ...value,
              tool_id: toolCallId,
              name: toolName,
              ...(typeof value.success === "boolean"
                ? { success: value.success }
                : {}),
              ...(typeof value.summary === "string"
                ? { summary: value.summary }
                : {}),
            },
          });
        }
      }
      rawEvents.push(raw);
      const events: NormalizedAgentEvent[] = [];
      for (const rawEvent of rawEvents) {
        for (const event of normalizeHermesEvent(
          rawEvent,
          session.liveSessionId,
          input.externalSessionId,
          state,
        )) {
          if (event.type === "tool.completed") {
            if (completedToolCallIds.has(event.payload.toolCallId)) continue;
            completedToolCallIds.add(event.payload.toolCallId);
          }
          events.push(event);
        }
      }
      return events;
    };
    const activeTurnReference = () => {
      let resolved:
        | { messageId?: string; instruction?: string; submitted?: boolean }
        | undefined;
      try {
        resolved = input.resolveActiveTurn?.();
      } catch {
        // A transient database read failure must not tear down the live event
        // stream. The next recovery poll gets another chance.
      }
      streamTurnId ??=
        resolved?.messageId ?? (input.resolveActiveTurn ? undefined : session.activeTurnId) ?? input.messageId;
      streamTurnText ??=
        resolved?.instruction ?? (input.resolveActiveTurn ? undefined : session.activeTurnText) ?? input.instruction;
      const turnId = streamTurnId;
      // The adapter appended document text at submission. Prefer that exact
      // wire prompt while live; after restart use the identical durable copy.
      if (turnId && session.submittedTurnId === turnId && session.activeTurnText) {
        streamTurnText = session.activeTurnText;
      } else if (resolved?.submitted && resolved.messageId === turnId && resolved.instruction) {
        streamTurnText = resolved.instruction;
      }
      return {
        turnId,
        text: streamTurnText ?? "",
        submitted:
          Boolean(turnId && session.submittedTurnId === turnId) ||
          (resolved?.messageId === turnId && resolved?.submitted === true) ||
          (input.messageId === turnId && input.submitted === true),
      };
    };

    session.leaseHolders = (session.leaseHolders ?? 0) + 1;
    try {
      while (!streamAbort.signal.aborted) {
        let pollTimer: ReturnType<typeof setTimeout> | undefined;
        const next = await Promise.race([
          nextRaw.then(
            (result) => ({ kind: "event" as const, result }),
            (error) => ({ kind: "stream_error" as const, error }),
          ),
          new Promise<{ kind: "poll" }>((resolve) => {
            pollTimer = setTimeout(
              () => resolve({ kind: "poll" }),
              TURN_RESULT_POLL_MS,
            );
          }),
        ]);
        if (pollTimer) clearTimeout(pollTimer);

        if (next.kind === "stream_error" || (next.kind === "event" && next.result.done)) {
          if (streamAbort.signal.aborted) return;
          const { turnId } = activeTurnReference();
          const disconnect = next.kind === "stream_error" ? next.error : new Error("Hermes closed the event connection before the turn finished.");
          if (!turnId) {
            if (next.kind === "event") return;
            throw disconnect;
          }
          const firstDisconnect = streamError === undefined;
          streamError = disconnect;
          // The event transport is gone, but JSON-RPC can reconnect. Stop
          // replaying a partial journal and use the correlated result query as
          // the sole authority for the remainder of this turn.
          nextRaw = new Promise<IteratorResult<RawHermesEvent>>(() => {});
          if (firstDisconnect) {
            yield {
              type: "reasoning.status",
              sessionId: input.externalSessionId,
              timestamp: new Date().toISOString(),
              payload: {
                label: "Reconnecting to Hermes",
                detail: "Waiting for Hermes to confirm this turn's final result.",
                detailMode: "replace",
              },
            };
          }
          continue;
        }

        if (next.kind === "event") {
          if (next.result.done) return;
          nextRaw = rawIterator.next();
          const raw = withAliasedTurn(session, next.result.value);
          const payload = isRecord(raw.payload) ? raw.payload : {};
          const eventTurnId =
            typeof payload.turn_id === "string"
              ? payload.turn_id
              : undefined;
          const expectedTurnId = activeTurnReference().turnId;
          if (input.resolveActiveTurn && !expectedTurnId) continue;
          // A detached listener from an earlier Garden request can still be
          // bound to this live Hermes session. Never let a later turn's frames
          // complete that older request (or vice versa): correlated gateway
          // frames belong only to the turn this iterator was opened for.
          if (
            eventTurnId &&
            expectedTurnId &&
            eventTurnId !== expectedTurnId
          ) {
            continue;
          }
          if (raw.type === "approval.request") {
            const fingerprint =
              approvalFingerprint(raw.payload) ??
              `${activeTurnReference().turnId ?? session.liveSessionId}:approval`;
            if (fingerprint === activeApprovalFingerprint) continue;
            activeApprovalFingerprint = fingerprint;
          }
          if (raw.type === "clarify.request") {
            // A reconnect re-synthesizes the pending question from
            // turn_result; the live frame for the same request must not
            // mount a second card.
            const requestId = clarifyRequestId(raw.payload);
            if (requestId && requestId === activeClarifyRequestId) continue;
            activeClarifyRequestId = requestId;
          }
          const normalized = normalizeWithRecoveredTools(raw);
          if (raw.type === "message.complete") {
            const completedTurnId =
              typeof payload.turn_id === "string"
                ? payload.turn_id
                : undefined;
            if (
              completedTurnId &&
              completedTurnId === activeTurnReference().turnId
            ) {
              session.activeTurnId = undefined;
              session.activeTurnText = undefined;
              session.submittedTurnId = undefined;
              if (session.turnAlias?.turnId === completedTurnId) session.turnAlias = undefined;
            }
          }
          for (const event of normalized) yield event;
          if (raw.type === "message.complete") return;
          continue;
        }

        const { turnId, text, submitted } = activeTurnReference();
        if (
          !recoverySupported ||
          !turnId ||
          !submitted
        ) {
          continue;
        }
        let recovered: HermesTurnResult;
        try {
          recovered = await this.client.request<HermesTurnResult>(
            "session.turn_result",
            {
              session_id: session.liveSessionId,
              stored_session_id: session.externalSessionId,
              turn_id: runtimeTurnIdFor(session, turnId),
              expected_user_text: text,
            },
            streamAbort.signal,
          );
          if (recovered.turn_id === runtimeTurnIdFor(session, turnId)) recovered.turn_id = turnId;
          if (recovered.state === "unknown") {
            // session.redirect replaces Hermes's inflight user text without
            // changing the turn id. After a viewer/process reconnect, the
            // durable original prompt therefore cannot prove liveness. Ask
            // for the exact live/cached turn without enabling transcript
            // fallback (which requires expected_user_text). Never resubmit
            // the prompt or accept another turn's result here.
            const correlated = await this.client.request<HermesTurnResult>(
              "session.turn_result",
              {
                session_id: session.liveSessionId,
                stored_session_id: session.externalSessionId,
                turn_id: runtimeTurnIdFor(session, turnId),
              },
              streamAbort.signal,
            );
            if (correlated.turn_id === runtimeTurnIdFor(session, turnId)) {
              recovered = { ...correlated, turn_id: turnId };
            }
          }
        } catch (error) {
          // Older Hermes gateways do not expose durable turn recovery. Keep
          // their live stream working and stop probing until the next attach.
          if (error instanceof HermesRpcErrorResponse && error.code === -32601) {
            recoverySupported = false;
            if (streamError) throw streamError;
          }
          // A broken result payload can close every recovery connection too.
          // Count failed RPCs as unavailable recovery, not just an explicit
          // `unknown` response, or this loop retries forever after disconnect.
          if (streamAbort.signal.aborted) return;
          if (streamError) {
            recoveryUnknownSince ??= Date.now();
            if (Date.now() - recoveryUnknownSince >= TURN_RECOVERY_TIMEOUT_MS) {
              throw new Error("The agent connection was interrupted and its saved result could not be retrieved. Retry this response with its saved attachments.", { cause: error });
            }
          }
          continue;
        }
        if (recovered.maintenance_running === true) {
          this.trackMaintenance({ type: "session.maintenance", session_id: session.liveSessionId,
            payload: { running: true, turn_id: turnId } });
        }
        if (recovered.state === "waiting_for_permission") {
          recoveryUnknownSince = undefined;
          const approval = isRecord(recovered.approval)
            ? recovered.approval
            : {};
          const fingerprint =
            approvalFingerprint(approval) ?? `${turnId}:approval`;
          if (fingerprint === activeApprovalFingerprint) continue;
          activeApprovalFingerprint = fingerprint;
          const raw: RawHermesEvent = {
            type: "approval.request",
            session_id: session.liveSessionId,
            payload: approval,
          };
          const normalized = normalizeWithRecoveredTools(raw);
          for (const event of normalized) yield event;
          continue;
        }
        if (recovered.state === "waiting_for_clarification") {
          recoveryUnknownSince = undefined;
          const clarify = isRecord(recovered.clarify) ? recovered.clarify : {};
          const requestId = clarifyRequestId(clarify);
          if (requestId && requestId === activeClarifyRequestId) continue;
          activeClarifyRequestId = requestId;
          const raw: RawHermesEvent = {
            type: "clarify.request",
            session_id: session.liveSessionId,
            payload: clarify,
          };
          for (const event of normalizeWithRecoveredTools(raw)) yield event;
          continue;
        }
        activeApprovalFingerprint = undefined;
        activeClarifyRequestId = undefined;
        if (recovered.state === "running") {
          recoveryUnknownSince = undefined;
          const heartbeatAt = Date.now();
          if (heartbeatAt - lastRunningHeartbeatAt >= RUNNING_HEARTBEAT_MS) {
            lastRunningHeartbeatAt = heartbeatAt;
            // A correlated turn-result is authoritative proof that Hermes is
            // still working even when a long tool emits no live frames. Feed
            // that proof into the normal stream so browser/server watchdogs do
            // not abort image rendering as a silent turn.
            yield {
              type: "session.status",
              sessionId: input.externalSessionId,
              timestamp: new Date(heartbeatAt).toISOString(),
              payload: { status: "busy" },
            };
          }
          continue;
        }
        if (
          recovered.state !== "completed" &&
          recovered.state !== "failed" &&
          recovered.state !== "aborted"
        ) {
          if (streamError) {
            recoveryUnknownSince ??= Date.now();
            if (Date.now() - recoveryUnknownSince >= TURN_RECOVERY_TIMEOUT_MS) {
              throw new Error("The agent connection was interrupted and no matching saved result could be recovered. Retry this response with its saved attachments.");
            }
          }
          continue;
        }
        const recoveredPayload = isRecord(recovered.payload)
          ? recovered.payload
          : {};
        const status =
          recovered.state === "aborted"
            ? "interrupted"
            : recovered.state === "failed"
              ? "error"
              : recoveredPayload.status ?? "complete";
        const raw: RawHermesEvent = {
          type: "message.complete",
          session_id: session.liveSessionId,
          payload: {
            ...recoveredPayload,
            status,
            turn_id: turnId,
          },
        };
        const normalized = normalizeWithRecoveredTools(raw);
        session.activeTurnId = undefined;
        session.activeTurnText = undefined;
        session.submittedTurnId = undefined;
        for (const event of normalized) yield event;
        return;
      }
    } finally {
      streamAbort.abort();
      signal?.removeEventListener("abort", abortStream);
      void rawIterator.return?.();
      session.leaseHolders = Math.max(0, (session.leaseHolders ?? 1) - 1);
      if (session.leaseHolders === 0 && !session.maintenanceTurnId) {
        await this.releaseSessionLease(session);
      }
      if (session.maintenanceTurnId !== (streamTurnId ?? "uncorrelated") &&
          (session.leaseHolders === 0 || streamTurnId !== session.activeTurnId)) {
        await this.releaseModelServiceLease(session, streamTurnId);
      }
    }
  }

  async resolveApproval(
    input: ResolveRuntimeApprovalInput,
  ): Promise<boolean> {
    const session = this.requireSession(input);
    await this.ensureSessionLease(session);
    const result = await this.client.request<{ resolved: number }>("approval.respond", {
      session_id: session.liveSessionId,
      request_id: input.requestId,
      choice:
        input.decision === "reject"
          ? "deny"
          : input.decision === "always"
            ? "session"
            : "once",
    });
    return result.resolved > 0;
  }

  async resolveClarification(
    input: ResolveRuntimeClarificationInput,
  ): Promise<"answered" | "expired"> {
    const session = this.requireSession(input);
    await this.ensureSessionLease(session);
    const result = await this.client.request<{ status: string }>("clarify.respond", {
      session_id: session.liveSessionId,
      request_id: input.requestId,
      answer: input.answer,
    });
    return result.status === "expired" ? "expired" : "answered";
  }

  /**
   * A `clarify` raised on a turn nobody is watching would block for the
   * tool's own timeout (an hour by default). Answer it at once with a
   * standing instruction so the turn continues; interactive turns are left
   * for the surface to answer.
   */
  private answerHeadlessClarify(event: RawHermesEvent): void {
    if (event.type !== "clarify.request" || !event.session_id) return;
    const session = [...this.sessions.values()].find(
      (candidate) => candidate.liveSessionId === event.session_id,
    );
    if (!session || session.interactive !== false) return;
    const requestId = clarifyRequestId(event.payload);
    if (!requestId) return;
    void this.client
      .request("clarify.respond", {
        session_id: event.session_id,
        request_id: requestId,
        answer: HEADLESS_CLARIFY_ANSWER,
      })
      .catch(() => undefined);
  }

  async setApprovalBypass(
    input: RuntimeSessionReference & { enabled: boolean; isCurrent?: () => boolean; currentApprovalBypass?: () => boolean },
  ): Promise<void> {
    const session = this.requireSession(input);
    await this.ensureSessionLease(session);
    if (input.isCurrent && !input.isCurrent()) throw new DOMException("Aborted", "AbortError");
    const enabled = input.currentApprovalBypass?.() ?? input.enabled;
    // Reassert the current run policy when Hermes reconnects or its process restarts.
    await this.client.request("config.set", {
      session_id: session.liveSessionId,
      key: "yolo",
      value: enabled ? "1" : "0",
    });
  }

  async stopRun(input: RuntimeSessionReference): Promise<void> {
    const session = this.requireSession(input);
    session.startGeneration = (session.startGeneration ?? 0) + 1;
    await this.ensureSessionLease(session);
    await this.client.request("session.interrupt", {
      session_id: session.liveSessionId,
    });
  }

  async disposeSession(input: RuntimeSessionReference): Promise<void> {
    const session = this.sessions.get(input.externalSessionId);
    if (!session) return;
    session.startGeneration = (session.startGeneration ?? 0) + 1;
    try {
      await this.client.request("session.close", {
        session_id: session.liveSessionId,
      });
    } finally {
      session.maintenanceTurnId = undefined;
      session.finishMaintenance?.();
      await this.releaseSessionLease(session);
      for (const lease of session.subscriptionLeases?.values() ?? []) {
        await releaseSupervisorLease(lease);
      }
      session.subscriptionLeases = undefined;
      this.client.clearSession(session.liveSessionId);
      this.sessions.delete(input.externalSessionId);
    }
  }

  async applyCapabilityDecision(): Promise<void> {
    // The immutable native web tools are read-only. Every Breadboard-owned tool
    // still revalidates the current capability decision on each call, so there
    // is no mutable runtime policy cache to update here.
  }

  async addMcpConnection(
    _directory: string,
    name: string,
    config: unknown,
    userId?: number,
  ): Promise<unknown> {
    if (!userId) throw new Error("MCP management requires an authenticated user.");
    return addProxyMcpConnection(userId, name, config);
  }

  async setMcpConnectionConnected(
    _directory: string,
    name: string,
    connected: boolean,
    userId?: number,
  ): Promise<unknown> {
    if (!userId) throw new Error("MCP management requires an authenticated user.");
    return setProxyMcpConnectionConnected(userId, name, connected);
  }

  async startMcpAuthentication(
    _directory: string,
    name: string,
    userId?: number,
  ): Promise<{ authorizationUrl: string }> {
    if (!userId) throw new Error("MCP authentication requires an authenticated user.");
    const connection = getMcpConnectionBySlug(userId, name);
    if (!connection || !connection.enabled) {
      throw new Error("The MCP connection is unavailable.");
    }
    return beginMcpAuthentication(connection);
  }

  private requireSession(input: RuntimeSessionReference): HermesSessionState {
    const existing = this.sessions.get(input.externalSessionId);
    if (existing) return existing;
    if (!input.liveSessionId || !input.directory) {
      throw new Error("Hermes live session is not available.");
    }
    const restored: HermesSessionState = {
      externalSessionId: input.externalSessionId,
      liveSessionId: input.liveSessionId,
      directory: input.directory,
      runtimeDirectory: input.directory,
      workspaceKey: input.workspaceKey,
      agentName: BREADBOARD_AGENT,
    };
    this.sessions.set(input.externalSessionId, restored);
    return restored;
  }
}
