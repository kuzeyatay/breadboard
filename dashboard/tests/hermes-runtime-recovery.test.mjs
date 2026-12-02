import { hermesPromptText } from "../src/lib/agent-runtime/hermes-prompt.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { HermesRuntimeAdapter } from "../src/lib/agent-runtime/adapters/hermes.ts";

test("a reference image keeps the same discovery policy as an ordinary production task", async () => {
  const requests = [];
  const adapter = new HermesRuntimeAdapter({ baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test", requestTimeoutMs: 5_000 });
  adapter.client = {
    async request(method, params) {
      requests.push({ method, params });
      return method === "session.create"
        ? { session_id: "live-figures", stored_session_id: "stored-figures" } : {};
    },
    clearSession() {},
  };
  const session = await adapter.createSession({ surface: "garden_chat", sessionKey: "figures" });
  for (const attachments of [undefined, [{ type: "image", name: "reference.png",
    dataUrl: "data:image/png;base64,aGVsbG8=" }]]) {
    await adapter.startRun({ ...session, agentName: session.agentName,
      text: "Generate the graphs and export the finished PDF", attachments });
  }
  const policies = requests.filter(r => r.method === "prompt.submit").map(r => r.params.tool_loop_guardrails);
  assert.equal(policies.length, 2);
  assert.deepEqual(policies[1], policies[0]);
  assert.equal(policies[1].exploration_limit, 0, "successful discovery must remain available through export");
  assert.equal(policies[1].hard_stop_enabled, true, "actual repeated failures still stop");
});

test("every Breadboard Hermes session permanently includes real web lookup", async () => {
  const requests = [];
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = {
    async request(method, params) {
      requests.push({ method, params });
      return method === "session.create"
        ? { session_id: "live-web", stored_session_id: "stored-web" }
        : {};
    },
    clearSession() {},
  };
  await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "web-invariant",
    title: "Web invariant",
  });
  const create = requests.find((request) => request.method === "session.create");
  for (const toolset of [
    "breadboard",
    "web",
    "tokenjuice",
    "delegation",
    "clarify",
  ]) assert.ok(create.params.enabled_toolsets.includes(toolset));
  const capabilities = await adapter.listCapabilities();
  assert.ok(capabilities.tools.includes("web_search"));
  assert.ok(capabilities.tools.includes("web_extract"));
  assert.ok(capabilities.tools.includes("breadboard_use"));
  assert.ok(capabilities.tools.includes("computer_use"));
});

test("Hermes YOLO follows the per-turn switch without leaking a lasting grant", async () => {
  const requests = [];
  const fakeClient = {
    async request(method, params) {
      requests.push({ method, params });
      if (method === "session.create") {
        return { session_id: "live-yolo", stored_session_id: "stored-yolo" };
      }
      return { status: "streaming" };
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;

  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "yolo-mode-test",
    filesystemMode: "restricted",
  });
  for (const [index, yoloMode] of [true, true, false].entries()) {
    await adapter.startRun({
      ...session,
      agentName: session.agentName,
      text: `turn ${index + 1}`,
      messageId: `msg_yolo-${index + 1}`,
      yoloMode,
    });
  }

  const yoloWrites = requests.filter(
    (request) =>
      request.method === "config.set" && request.params.key === "yolo",
  );
  assert.deepEqual(
    yoloWrites.map((request) => request.params),
    [
      { session_id: "live-yolo", key: "yolo", value: "1" },
      { session_id: "live-yolo", key: "yolo", value: "1" },
      { session_id: "live-yolo", key: "yolo", value: "0" },
    ],
  );
  // Each turn reasserts its own policy before submission, including the
  // first turn after a reconnect with the same setting as its predecessor.
  const policyAndPrompts = requests.filter(r => yoloWrites.includes(r) || r.method === "prompt.submit");
  assert.deepEqual(policyAndPrompts.map(r => r.method), [
    "config.set", "prompt.submit", "config.set", "prompt.submit", "config.set", "prompt.submit",
  ]);
});

test("Hermes receives the Breadboard PowerShell execution contract", async () => {
  const requests = [];
  const fakeClient = {
    async request(method, params) {
      requests.push({ method, params });
      if (method === "session.create") {
        return { session_id: "live-shell", stored_session_id: "stored-shell" };
      }
      return { status: "streaming" };
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;

  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "shell-contract-test",
    filesystemMode: "restricted",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "measure the folder",
    messageId: "msg_shell-contract",
  });

  for (const request of requests.filter((entry) =>
    ["session.create", "prompt.submit"].includes(entry.method)
  )) {
    assert.match(request.params.system_prompt, /You are Bread, the Breadboard assistant\./);
    assert.match(request.params.system_prompt, /Assistant: Bread/);
    assert.doesNotMatch(request.params.system_prompt, /You are Hermes Agent/);
    assert.match(request.params.system_prompt, /Windows PowerShell 5\.1/);
    assert.match(request.params.system_prompt, /enumerate the directory tree only once/);
    assert.match(request.params.system_prompt, /Model: gpt-5\.6-sol/);
    assert.match(request.params.system_prompt, /Provider: chatgpt/);
    assert.doesNotMatch(request.params.system_prompt, /BREADBOARD_CHATMOCK_RESOLVED/);
    assert.match(request.params.system_prompt, /not the model identity/);
  }
});

test("the picked model becomes what ChatMock's `chat` sentinel resolves to", async () => {
  const requests = [];
  const chatmockCalls = [];
  const originalFetch = globalThis.fetch;
  // The stored chat model disagrees with the picker, which is exactly the
  // drift that used to run the turn on ChatGPT while the chat showed Claude.
  // The background model (`default`) belongs to the profile page and must
  // come through untouched: a chat pick used to overwrite it, which is how
  // one Gemini conversation moved every Learn revision onto Gemini.
  let storedChatModel = "gpt-5.6-sol";
  const storedDefaultModel = "gpt-5.6-sol";
  globalThis.fetch = async (url, init) => {
    chatmockCalls.push({ url: String(url), method: init?.method ?? "GET" });
    if (String(url).endsWith("/settings/chat-model")) {
      if (init?.method === "PUT") storedChatModel = JSON.parse(init.body).model;
      return new Response(JSON.stringify({
        chatModel: storedChatModel,
        storedChatModel,
        defaultModel: storedDefaultModel,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    assert.notEqual(
      String(url),
      "http://127.0.0.1:8765/v1/settings/default-model",
      "a chat turn must never write the background model",
    );
    assert.equal(String(url), "http://127.0.0.1:8765/v1/settings/model-health");
    return new Response(JSON.stringify({
      preferredModel: storedDefaultModel,
      servingModel: storedDefaultModel,
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const fakeClient = {
      async request(method, params) {
        requests.push({ method, params });
        if (method === "session.create") {
          return { session_id: "live-identity", stored_session_id: "stored-identity" };
        }
        return { status: "streaming" };
      },
      clearSession() {},
    };
    const adapter = new HermesRuntimeAdapter({
      baseUrl: "http://127.0.0.1:9119",
      chatmockBaseUrl: "http://127.0.0.1:8765/v1",
      sessionToken: "test",
      requestTimeoutMs: 5_000,
    });
    adapter.client = fakeClient;
    const session = await adapter.createSession({
      surface: "dashboard_terminal",
      sessionKey: "resolved-identity-test",
      filesystemMode: "restricted",
      model: "chat",
    });
    await adapter.startRun({
      ...session,
      agentName: session.agentName,
      text: "what model are you?",
      model: { providerID: "chatmock", modelID: "chat" },
      modelIdentity: { modelID: "cliproxy/claude-opus-5" },
      messageId: "msg_identity",
    });

    // Resolve the choice before dispatch, then give Hermes a concrete model.
    assert.deepEqual(
      chatmockCalls.filter((call) => call.method === "PUT"),
      [{ url: "http://127.0.0.1:8765/v1/settings/chat-model", method: "PUT" }],
    );
    assert.equal(storedChatModel, "cliproxy/claude-opus-5");
    assert.equal(storedDefaultModel, "gpt-5.6-sol");
    const modelSwitch = requests.find(entry => entry.method === "config.set" && entry.params.key === "model");
    assert.equal(modelSwitch.params.value, "cliproxy/claude-opus-5",
      "Hermes must not run on a mutable chat sentinel or use its context budget");

    const submit = requests.find((entry) => entry.method === "prompt.submit");
    assert.match(submit.params.system_prompt, /Model: cliproxy\/claude-opus-5/);
    assert.match(submit.params.system_prompt, /Provider: cliproxy/);
    for (const request of requests.filter((entry) =>
      ["session.create", "prompt.submit"].includes(entry.method)
    )) {
      assert.doesNotMatch(request.params.system_prompt, /\{\{/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a subscription-backed turn leases CLIProxy before submitting its prompt", async () => {
  const previousUrl = process.env.BREADBOARD_SUPERVISOR_CONTROL_URL;
  const previousToken = process.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN;
  const previousTransports = globalThis.__breadboardRuntimeControlTransportsV1;
  const timeline = [];
  const json = (value) => new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  process.env.BREADBOARD_SUPERVISOR_CONTROL_URL = "http://127.0.0.1:49876";
  process.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN = "t".repeat(32);
  globalThis.__breadboardRuntimeControlTransportsV1 = {
    async job() {
      throw new Error("job control is not used by this test");
    },
    async service(input, init) {
      const pathname = new URL(String(input)).pathname;
      const method = init?.method ?? "GET";
      timeline.push(`${method} ${pathname}`);
      const contract = /^\/v1\/services\/([^/]+)\/lease-contract$/.exec(pathname);
      if (contract) {
        return json({
          protocolVersion: 1,
          serviceId: contract[1],
          acquireTimeoutMs: 20_000,
        });
      }
      const acquire = /^\/v1\/services\/([^/]+)\/lease$/.exec(pathname);
      if (acquire) {
        return json({ leaseId: `lease-${acquire[1]}`, serviceId: acquire[1] });
      }
      if (/^\/v1\/leases\/lease-[^/]+\/release$/.test(pathname)) {
        return json({ released: true });
      }
      throw new Error(`unexpected supervisor request: ${method} ${pathname}`);
    },
  };

  let adapter;
  try {
    const fakeClient = {
      async request(method) {
        timeline.push(`rpc ${method}`);
        if (method === "session.create") {
          return { session_id: "live-gemini", stored_session_id: "stored-gemini" };
        }
        return { status: "streaming" };
      },
      async *events(_liveSessionId, _signal, onConnected) {
        onConnected?.();
        yield {
          type: "message.complete",
          session_id: "live-gemini",
          payload: {
            turn_id: "msg_gemini",
            text: "Gemini answered.",
            status: "complete",
          },
        };
      },
      clearSession() {},
      close() {},
    };
    adapter = new HermesRuntimeAdapter({
      baseUrl: "http://127.0.0.1:9119",
      sessionToken: "test",
      requestTimeoutMs: 5_000,
    });
    adapter.client = fakeClient;
    const session = await adapter.createSession({
      surface: "garden_chat",
      sessionKey: "gemini-lease-test",
      model: "cliproxy/gemini-3.7-flash-high",
    });
    await adapter.startRun({
      ...session,
      agentName: session.agentName,
      text: "explain DMT",
      messageId: "msg_gemini",
      model: {
        providerID: "chatmock",
        modelID: "cliproxy/gemini-3.7-flash-high",
      },
    });
    for await (const _event of adapter.streamSession({
      externalSessionId: session.externalSessionId,
      liveSessionId: session.liveSessionId,
      workspaceKey: session.workspaceKey,
      directory: session.directory,
      messageId: "msg_gemini",
      instruction: "explain DMT",
    })) {
      // Drain through terminal completion so both leases are released.
    }

    const cliproxyLease = timeline.indexOf("POST /v1/services/cliproxy/lease");
    const promptSubmit = timeline.indexOf("rpc prompt.submit");
    assert.ok(cliproxyLease >= 0, "the proxied model must acquire CLIProxy");
    assert.ok(cliproxyLease < promptSubmit, "CLIProxy must be ready before prompt.submit");
    assert.ok(timeline.includes("POST /v1/leases/lease-cliproxy/release"));
  } finally {
    adapter?.dispose();
    if (previousUrl === undefined) delete process.env.BREADBOARD_SUPERVISOR_CONTROL_URL;
    else process.env.BREADBOARD_SUPERVISOR_CONTROL_URL = previousUrl;
    if (previousToken === undefined) delete process.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN;
    else process.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN = previousToken;
    if (previousTransports === undefined) {
      delete globalThis.__breadboardRuntimeControlTransportsV1;
    } else {
      globalThis.__breadboardRuntimeControlTransportsV1 = previousTransports;
    }
  }
});

test("a turn that carries no choice leaves the stored background model alone", async () => {
  const requests = [];
  const chatmockCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    chatmockCalls.push({ url: String(url), method: init?.method ?? "GET" });
    // A model on cooldown: `default` is standing in with something else. Writing
    // that stand-in back would replace the user's choice with its substitute.
    return new Response(JSON.stringify({
      preferredModel: "cliproxy/claude-opus-5",
      servingModel: "gpt-5.6-sol",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const fakeClient = {
      async request(method, params) {
        requests.push({ method, params });
        if (method === "session.create") {
          return { session_id: "live-nochoice", stored_session_id: "stored-nochoice" };
        }
        return { status: "streaming" };
      },
      clearSession() {},
    };
    const adapter = new HermesRuntimeAdapter({
      baseUrl: "http://127.0.0.1:9119",
      chatmockBaseUrl: "http://127.0.0.1:8765/v1",
      sessionToken: "test",
      requestTimeoutMs: 5_000,
    });
    adapter.client = fakeClient;
    const session = await adapter.createSession({
      surface: "dashboard_terminal",
      sessionKey: "no-choice-test",
      filesystemMode: "restricted",
      model: "default",
    });
    await adapter.startRun({
      ...session,
      agentName: session.agentName,
      text: "hello",
      model: { providerID: "chatmock", modelID: "default" },
      messageId: "msg_nochoice",
    });

    assert.deepEqual(chatmockCalls.filter((call) => call.method !== "GET"), []);
    // The identity still names what actually answers, stand-in included.
    const submit = requests.find((entry) => entry.method === "prompt.submit");
    assert.match(submit.params.system_prompt, /Model: gpt-5\.6-sol/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("recovery cannot replay the previous answer before an identical turn is submitted", async () => {
  const requests = [];
  let pendingRun = null;
  const fakeClient = {
    async request(method, params) {
      requests.push({ method, params });
      if (method === "session.create") {
        return { session_id: "live-duplicate", stored_session_id: "stored-duplicate" };
      }
      if (method === "session.turn_result") {
        return {
          state: "completed",
          turn_id: params.turn_id,
          payload: {
            text: "the previous answer",
            status: "complete",
            recovered_from_history: true,
          },
        };
      }
      return { status: "streaming" };
    },
    async *events(_liveSessionId, signal, onConnected) {
      onConnected?.();
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;
  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "duplicate-prompt-test",
    filesystemMode: "restricted",
  });
  const events = adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    resolveActiveTurn: () => pendingRun ?? {},
  })[Symbol.asyncIterator]();
  const nextEvent = events.next();

  // Breadboard persists the run before calling prompt.submit. Its text is the
  // same as the preceding turn, so text-only recovery would return that old
  // answer during this pre-dispatch window.
  pendingRun = {
    messageId: "msg_duplicate-turn",
    instruction: "what is the latest gmail i received?",
  };
  await new Promise((resolve) => setTimeout(resolve, 1_150));
  assert.equal(
    requests.filter((request) => request.method === "session.turn_result").length,
    0,
  );

  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: pendingRun.instruction,
    messageId: pendingRun.messageId,
  });
  const recovered = await nextEvent;
  await events.return();

  assert.equal(recovered.value.type, "assistant.delta");
  assert.equal(recovered.value.payload.text, "the previous answer");
  assert.equal(
    requests.filter((request) => request.method === "session.turn_result").length,
    1,
  );
});

test("Hermes recovers a correlated terminal result when the live completion frame is lost", async () => {
  const requests = [];
  const fakeClient = {
    async request(method, params) {
      requests.push({ method, params });
      if (method === "session.create") {
        return { session_id: "live-1", stored_session_id: "stored-1" };
      }
      if (method === "session.turn_result") {
        return {
          state: "completed",
          turn_id: params.turn_id,
          payload: {
            text: "Deleted the files and verified the preserved file still exists.",
            status: "complete",
            completed_tools: [
              {
                tool_id: "call-recovered-web",
                name: "web_search",
                success: true,
                summary: "Found the supporting source",
              },
            ],
          },
        };
      }
      return { status: "streaming" };
    },
    async *events(_liveSessionId, signal, onConnected) {
      onConnected?.();
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  // TypeScript's `private` is compile-time only; replace the transport with a
  // deterministic fake to exercise the adapter's recovery loop.
  adapter.client = fakeClient;

  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "test-session",
    filesystemMode: "restricted",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "delete the listed files",
    messageId: "msg_turn-1",
  });

  const events = adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    messageId: "msg_turn-1",
    instruction: "delete the listed files",
  })[Symbol.asyncIterator]();
  const recovered = [];
  for (let index = 0; index < 4; index += 1) {
    recovered.push((await events.next()).value);
  }
  await events.return();

  assert.deepEqual(
    recovered.map((event) => event.type),
    ["tool.completed", "assistant.delta", "assistant.completed", "session.status"],
  );
  assert.equal(recovered[0].payload.toolCallId, "call-recovered-web");
  assert.equal(recovered[0].payload.success, true);
  assert.equal(recovered[1].messageId, "msg_turn-1");
  assert.equal(recovered[3].payload.status, "idle");
  const recoveryRequest = requests.find(
    (request) => request.method === "session.turn_result",
  );
  assert.equal(recoveryRequest.params.turn_id, "msg_turn-1");
  assert.equal(recoveryRequest.params.expected_user_text, "delete the listed files");
});

test("Hermes preserves an interrupted recovered turn as failed", async () => {
  const fakeClient = {
    async request(method, params) {
      if (method === "session.create") {
        return { session_id: "live-interrupted", stored_session_id: "stored-interrupted" };
      }
      if (method === "session.turn_result") {
        return {
          state: "failed",
          turn_id: params.turn_id,
          payload: {
            text: "This turn was interrupted before it finished.",
            status: "error",
            recovered_from_history: true,
            failure_reason: "interrupted_tool_turn",
          },
        };
      }
      return { status: "streaming" };
    },
    async *events(_liveSessionId, signal, onConnected) {
      onConnected?.();
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;

  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "interrupted-visualizer",
    filesystemMode: "restricted",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "please visualize spherical coordinates",
    messageId: "msg_visualizer",
  });
  const events = adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    messageId: "msg_visualizer",
    instruction: "please visualize spherical coordinates",
  })[Symbol.asyncIterator]();
  const recovered = [];
  for (let index = 0; index < 4; index += 1) {
    recovered.push((await events.next()).value);
  }
  await events.return();

  assert.deepEqual(
    recovered.map((event) => event.type),
    ["error", "assistant.delta", "assistant.completed", "session.status"],
  );
  assert.equal(recovered[0].payload.code, "interrupted_tool_turn");
  assert.match(recovered[1].payload.text, /interrupted/i);
  assert.equal(recovered[3].payload.status, "failed");
});

test("a terminal tool journal does not duplicate lifecycle frames already seen live", async () => {
  const fakeClient = {
    async request(method) {
      if (method === "session.create") {
        return { session_id: "live-tools", stored_session_id: "stored-tools" };
      }
      return { status: "streaming" };
    },
    async *events(_liveSessionId, _signal, onConnected) {
      onConnected?.();
      yield {
        type: "tool.complete",
        session_id: "live-tools",
        payload: {
          tool_id: "call-web-live",
          name: "web_search",
          success: true,
          summary: "Found the source",
        },
      };
      yield {
        type: "message.complete",
        session_id: "live-tools",
        payload: {
          turn_id: "msg_live-tools",
          text: "Sourced answer.",
          status: "complete",
          completed_tools: [
            {
              tool_id: "call-web-live",
              name: "web_search",
              success: true,
              summary: "Found the source",
            },
          ],
        },
      };
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;
  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "live-tool-dedupe-test",
    filesystemMode: "restricted",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "research the claim",
    messageId: "msg_live-tools",
  });

  const events = [];
  for await (const event of adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    messageId: "msg_live-tools",
    instruction: "research the claim",
  })) {
    events.push(event);
  }

  assert.deepEqual(
    events.map((event) => event.type),
    ["tool.completed", "assistant.delta", "assistant.completed", "session.status"],
  );
  assert.equal(
    events.filter((event) => event.type === "tool.completed").length,
    1,
  );
});

test("a detached stream ignores completion frames from a different turn", async () => {
  let releaseFrames;
  const framesReleased = new Promise((resolve) => {
    releaseFrames = resolve;
  });
  let markConnected;
  const connected = new Promise((resolve) => {
    markConnected = resolve;
  });
  const fakeClient = {
    async request(method) {
      if (method === "session.create") {
        return { session_id: "live-correlated", stored_session_id: "stored-correlated" };
      }
      return { status: "streaming" };
    },
    async *events(_liveSessionId, _signal, onConnected) {
      onConnected?.();
      markConnected();
      await framesReleased;
      yield {
        type: "message.delta",
        session_id: "live-correlated",
        payload: { turn_id: "msg_later", text: "wrong turn" },
      };
      yield {
        type: "message.complete",
        session_id: "live-correlated",
        payload: {
          turn_id: "msg_later",
          text: "wrong answer",
          status: "complete",
        },
      };
      yield {
        type: "message.complete",
        session_id: "live-correlated",
        payload: {
          turn_id: "msg_current",
          text: "right answer",
          status: "complete",
        },
      };
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;
  const session = await adapter.createSession({
    surface: "garden_chat",
    sessionKey: "turn-correlation-test",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "current request",
    messageId: "msg_current",
  });

  const iterator = adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    messageId: "msg_current",
    instruction: "current request",
  })[Symbol.asyncIterator]();
  const firstEvent = iterator.next();
  await connected;
  // Mutate the shared live session to a later turn while the first turn's
  // detached iterator is still awaiting frames. Its correlation must remain
  // pinned to msg_current rather than following this mutable session field.
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "later request",
    messageId: "msg_later",
  });
  releaseFrames();

  const events = [];
  for (
    let next = await firstEvent;
    !next.done;
    next = await iterator.next()
  ) {
    events.push(next.value);
  }

  assert.deepEqual(
    events.map((event) => event.type),
    ["assistant.delta", "assistant.completed", "session.status"],
  );
  assert.equal(events[0].payload.text, "right answer");
  assert.equal(events[0].messageId, "msg_current");
});

test("Hermes recovers a pending permission when its live approval frame is lost", async () => {
  const requests = [];
  const fakeClient = {
    async request(method, params) {
      requests.push({ method, params });
      if (method === "session.create") {
        return { session_id: "live-approval", stored_session_id: "stored-approval" };
      }
      if (method === "session.turn_result") {
        return {
          state: "waiting_for_permission",
          turn_id: params.turn_id,
          approval: {
            request_id: "plugin_rule:terminal:disk-usage",
            pattern_key: "plugin_rule:terminal:disk-usage",
            command: "du -sh .",
            description: "Run a disk-usage command",
            choices: ["once", "session", "deny"],
          },
        };
      }
      return { status: "streaming" };
    },
    async *events(_liveSessionId, signal, onConnected) {
      onConnected?.();
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;
  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "permission-recovery-test",
    filesystemMode: "restricted",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "how much disk space is used?",
    messageId: "msg_turn-approval",
  });

  const events = adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    messageId: "msg_turn-approval",
    instruction: "how much disk space is used?",
  })[Symbol.asyncIterator]();
  const permission = (await events.next()).value;
  await events.return();

  assert.equal(permission.type, "permission.requested");
  assert.equal(permission.payload.requestId, "plugin_rule:terminal:disk-usage");
  assert.equal(permission.payload.command, "du -sh .");
  assert.equal(permission.payload.risk, "execute");
  const recoveryRequest = requests.find(
    (request) => request.method === "session.turn_result",
  );
  assert.equal(recoveryRequest.params.turn_id, "msg_turn-approval");
});

test("a correlated running turn emits heartbeats while a long tool is silent", async () => {
  const fakeClient = {
    async request(method) {
      if (method === "session.create") {
        return { session_id: "live-heartbeat", stored_session_id: "stored-heartbeat" };
      }
      if (method === "session.turn_result") {
        return { state: "running", turn_id: "msg_heartbeat" };
      }
      return { status: "streaming" };
    },
    async *events(_liveSessionId, signal, onConnected) {
      onConnected?.();
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;
  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "heartbeat-test",
    filesystemMode: "restricted",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "generate an image",
    messageId: "msg_heartbeat",
  });

  const events = adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    messageId: "msg_heartbeat",
    instruction: "generate an image",
  })[Symbol.asyncIterator]();
  const heartbeat = (await events.next()).value;
  await events.return();

  assert.equal(heartbeat.type, "session.status");
  assert.equal(heartbeat.payload.status, "busy");
});

test("repeated recovery RPC failures after disconnect end the turn instead of retrying forever", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let recoveryAttempts = 0;
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119", sessionToken: "test", requestTimeoutMs: 5_000,
  });
  adapter.client = {
    async request(method) {
      if (method === "session.turn_result") {
        recoveryAttempts += 1;
        t.mock.timers.tick(15_000);
        throw new Error("Hermes gateway connection closed.");
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
    async *events() { throw new Error("Hermes gateway connection closed."); },
  };
  const abort = new AbortController();
  const iterator = adapter.streamSession({
    externalSessionId: "stored-broken", liveSessionId: "live-broken",
    directory: process.cwd(), messageId: "msg_broken", instruction: "saved prompt",
    submitted: true,
  }, abort.signal);
  const deadline = setTimeout(() => abort.abort(), 8_000);
  try {
    assert.equal((await iterator.next()).value.type, "reasoning.status");
    await assert.rejects(iterator.next(), /saved result could not be retrieved/);
    assert.equal(recoveryAttempts, 3);
  } finally {
    clearTimeout(deadline);
    abort.abort();
    await iterator.return();
  }
});

test("Hermes recovers the terminal result after its event WebSocket disconnects", async () => {
  const fakeClient = {
    async request(method, params) {
      if (method === "session.create") {
        return { session_id: "live-2", stored_session_id: "stored-2" };
      }
      if (method === "session.turn_result") {
        return {
          state: "completed",
          turn_id: params.turn_id,
          payload: { text: "Finished safely.", status: "complete" },
        };
      }
      return { status: "streaming" };
    },
    async *events() {
      throw new Error("Hermes gateway connection closed.");
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;
  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "disconnect-test",
    filesystemMode: "restricted",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "finish the task",
    messageId: "msg_turn-2",
  });

  const events = adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    messageId: "msg_turn-2",
    instruction: "finish the task",
  })[Symbol.asyncIterator]();
  const recovered = [];
  for (let index = 0; index < 4; index += 1) {
    recovered.push((await events.next()).value);
  }
  await events.return();

  assert.deepEqual(
    recovered.map((event) => event.type),
    [
      "reasoning.status",
      "assistant.delta",
      "assistant.completed",
      "session.status",
    ],
  );
  assert.equal(recovered[0].payload.label, "Reconnecting to Hermes");
  assert.equal(recovered[1].payload.text, "Finished safely.");
});

test("Hermes discovers a durable turn created after the event stream connects", async () => {
  const requests = [];
  const fakeClient = {
    async request(method, params) {
      requests.push({ method, params });
      if (method === "session.create") {
        return { session_id: "live-3", stored_session_id: "stored-3" };
      }
      if (method === "session.turn_result") {
        return {
          state: "completed",
          turn_id: params.turn_id,
          payload: { text: "Cross-garden synthesis complete.", status: "complete" },
        };
      }
      return { status: "streaming" };
    },
    async *events(_liveSessionId, signal, onConnected) {
      onConnected?.();
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", resolve, { once: true });
      });
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;
  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "late-turn-test",
    filesystemMode: "restricted",
  });
  let activeTurn = {};
  const events = adapter.streamSession({
    externalSessionId: session.externalSessionId,
    liveSessionId: session.liveSessionId,
    workspaceKey: session.workspaceKey,
    directory: session.directory,
    resolveActiveTurn: () => activeTurn,
  })[Symbol.asyncIterator]();

  const firstEvent = events.next();
  activeTurn = {
    messageId: "msg_late-turn",
    instruction: "What topics span more than one garden?",
    submitted: true,
  };
  const recovered = [(await firstEvent).value];
  recovered.push((await events.next()).value, (await events.next()).value);
  await events.return();

  assert.deepEqual(
    recovered.map((event) => event.type),
    ["assistant.delta", "assistant.completed", "session.status"],
  );
  const recoveryRequest = requests.find(
    (request) => request.method === "session.turn_result",
  );
  assert.equal(recoveryRequest.params.turn_id, "msg_late-turn");
  assert.equal(
    recoveryRequest.params.expected_user_text,
    "What topics span more than one garden?",
  );
});

test("switching models sends the model id alone, not a provider flag", async () => {
  // Hermes rejects `<model> --provider custom` with "Unknown provider
  // 'custom'": bare `custom` is a billing class, not a routable provider name.
  // That threw inside startRun before prompt.submit, so picking any model in
  // the composer produced a turn that never started — the client sat on
  // "Thinking" until its 90s watchdog called it a lost response.
  const requests = [];
  const fakeClient = {
    async request(method, params) {
      requests.push({ method, params });
      if (method === "session.create") {
        return { session_id: "live-switch", stored_session_id: "stored-switch" };
      }
      if (method === "config.set" && String(params.value).includes("--provider")) {
        throw new Error(
          "Unknown provider 'custom'. Check 'hermes model' for available providers.",
        );
      }
      return { status: "streaming" };
    },
    clearSession() {},
  };
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  adapter.client = fakeClient;

  const session = await adapter.createSession({
    surface: "dashboard_terminal",
    sessionKey: "model-switch-test",
    filesystemMode: "restricted",
    model: "gpt-5.6-sol",
  });
  await adapter.startRun({
    ...session,
    agentName: session.agentName,
    text: "hi",
    messageId: "msg_model-switch",
    model: { modelID: "cliproxy/claude-opus-5" },
  });

  const configSet = requests.find(
    (request) => request.method === "config.set" && request.params.key === "model",
  );
  assert.equal(configSet.params.value, "cliproxy/claude-opus-5");
  // The switch must not swallow the turn: the prompt still goes out.
  assert.ok(requests.some((request) => request.method === "prompt.submit"));
});


test("attachment recovery matches the submitted prompt in both live and restarted adapters", async () => {
  const attachments = [{type: "document", name: "scan.pdf", blobId: "doc_0123456789abcdef0123456789abcdef", format: "pdf", text: "[[Page 1]]\nThe actual handwritten notes."}];
  const instruction = "Continue these notes";
  const persistedPrompt = hermesPromptText(instruction, attachments);
  let submittedPrompt;
  const fakeClient = {
    async request(method, params) {
      if (method === "session.create") return {session_id: "live-pdf", stored_session_id: "stored-pdf"};
      if (method === "prompt.submit") submittedPrompt = params.text;
      if (method === "session.turn_result") {
        assert.equal(params.expected_user_text, submittedPrompt);
        return {state: "completed", turn_id: params.turn_id, payload: {text: "Recovered notes.", status: "complete"}};
      }
      return {status: "streaming"};
    },
    async *events() { /* Clean closure also needs durable recovery. */ },
    clearSession() {},
  };
  const config = {baseUrl: "http://127.0.0.1:9119", sessionToken: "test", requestTimeoutMs: 5000};
  const adapter = new HermesRuntimeAdapter(config);
  adapter.client = fakeClient;
  const session = await adapter.createSession({surface: "dashboard_terminal", sessionKey: "attachment-recovery"});
  await adapter.startRun({...session, text: instruction, attachments, messageId: "msg_pdf"});
  assert.equal(submittedPrompt, persistedPrompt);
  for (const restarted of [false, true]) {
    const target = restarted ? new HermesRuntimeAdapter(config) : adapter;
    target.client = fakeClient;
    const events = [];
    for await (const event of target.streamSession({...session, messageId: "msg_pdf", instruction: restarted ? persistedPrompt : instruction, submitted: true})) events.push(event);
    assert.equal(events.find(event => event.type === "assistant.delta").payload.text, "Recovered notes.");
    assert.equal(events.at(-1).payload.status, "idle");
  }
});

test("a restarted viewer recovers a steered turn by identity when its original prompt no longer matches", { timeout: 10_000 }, async () => {
  const requests = [];
  let completed = false;
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119", sessionToken: "test", requestTimeoutMs: 5_000,
  });
  adapter.client = {
    async request(method, params) {
      assert.equal(method, "session.turn_result", "recovery must not submit a new turn");
      requests.push(params);
      if (params.expected_user_text) return { state: "unknown", turn_id: params.turn_id };
      return completed
        ? { state: "completed", turn_id: params.turn_id, payload: { text: "The design follows the lab instructions.", status: "complete" } }
        : { state: "running", turn_id: params.turn_id };
    },
    async *events(_sessionId, signal, onConnected) {
      onConnected?.();
      // A fresh socket has no replay from the disconnected original viewer.
      await new Promise(resolve => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", resolve, { once: true });
      });
    },
  };
  const stream = adapter.streamSession({
    externalSessionId: "stored-steered", liveSessionId: "live-steered",
    directory: process.cwd(), messageId: "msg_steered", submitted: true,
    instruction: "Design a 10 kHz oscillator.",
  });
  try {
    const first = await stream.next();
    assert.equal(first.value.type, "session.status");
    assert.equal(first.value.payload.status, "busy", "the supervisor must receive proof of ongoing work");
    completed = true;
    const recovered = [];
    for await (const event of stream) recovered.push(event);
    assert.equal(recovered.find(event => event.type === "assistant.delta").payload.text, "The design follows the lab instructions.");
    assert.equal(recovered.at(-1).payload.status, "idle");
    assert.ok(requests.every(params => params.turn_id === "msg_steered"));
    assert.equal(requests[0].expected_user_text, "Design a 10 kHz oscillator.");
    assert.equal("expected_user_text" in requests[1], false, "identity-only recovery cannot fall back to an older transcript");
  } finally {
    await stream.return();
  }
});

test("identity-only recovery rejects a different turn and waits for the matching result", { timeout: 10_000 }, async () => {
  let probes = 0;
  const adapter = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119", sessionToken: "test", requestTimeoutMs: 5_000,
  });
  adapter.client = {
    async request(method, params) {
      assert.equal(method, "session.turn_result");
      if (params.expected_user_text) return { state: "unknown", turn_id: params.turn_id };
      probes += 1;
      return { state: "completed", turn_id: probes === 1 ? "msg_other" : params.turn_id,
        payload: { text: probes === 1 ? "Wrong response" : "Matching response", status: "complete" } };
    },
    async *events() {},
  };
  const events = [];
  for await (const event of adapter.streamSession({
    externalSessionId: "stored-identity", liveSessionId: "live-identity",
    directory: process.cwd(), messageId: "msg_expected", submitted: true,
    instruction: "Original prompt",
  })) events.push(event);
  assert.equal(probes, 2);
  assert.deepEqual(events.filter(event => event.type === "assistant.delta").map(event => event.payload.text), ["Matching response"]);
});

test("an overlapping stream keeps the Hermes lease until the last stream closes", async () => {
  const previousUrl = process.env.BREADBOARD_SUPERVISOR_CONTROL_URL;
  const previousToken = process.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN;
  const previousTransports = globalThis.__breadboardRuntimeControlTransportsV1;
  const timeline = [];
  const json = (value) => new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  process.env.BREADBOARD_SUPERVISOR_CONTROL_URL = "http://127.0.0.1:49877";
  process.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN = "t".repeat(32);
  globalThis.__breadboardRuntimeControlTransportsV1 = {
    async job() {
      throw new Error("job control is not used by this test");
    },
    async service(input, init) {
      const pathname = new URL(String(input)).pathname;
      timeline.push(`${init?.method ?? "GET"} ${pathname}`);
      const contract = /^\/v1\/services\/([^/]+)\/lease-contract$/.exec(pathname);
      if (contract) {
        return json({ protocolVersion: 1, serviceId: contract[1], acquireTimeoutMs: 20_000 });
      }
      const acquire = /^\/v1\/services\/([^/]+)\/lease$/.exec(pathname);
      if (acquire) return json({ leaseId: `lease-${acquire[1]}`, serviceId: acquire[1] });
      if (/^\/v1\/leases\/lease-[^/]+\/release$/.test(pathname)) return json({ released: true });
      throw new Error(`unexpected supervisor request: ${pathname}`);
    },
  };

  let adapter;
  try {
    adapter = new HermesRuntimeAdapter({
      baseUrl: "http://127.0.0.1:9119",
      sessionToken: "test",
      requestTimeoutMs: 5_000,
    });
    adapter.client = {
      async request(method) {
        if (method === "session.create") {
          return { session_id: "live-overlap", stored_session_id: "stored-overlap" };
        }
        return { status: "streaming" };
      },
      async *events(_liveSessionId, signal, onConnected) {
        onConnected?.();
        yield {
          type: "message.delta",
          session_id: "live-overlap",
          payload: { turn_id: "msg_long", text: "working" },
        };
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
      clearSession() {},
      close() {},
    };
    const session = await adapter.createSession({
      surface: "garden_chat",
      sessionKey: "overlap-lease-test",
    });
    await adapter.startRun({
      ...session,
      agentName: session.agentName,
      text: "a twelve minute answer",
      messageId: "msg_long",
    });
    const open = () => adapter.streamSession({
      externalSessionId: session.externalSessionId,
      liveSessionId: session.liveSessionId,
      workspaceKey: session.workspaceKey,
      directory: session.directory,
      messageId: "msg_long",
      instruction: "a twelve minute answer",
    })[Symbol.asyncIterator]();
    const hermesReleases = () =>
      timeline.filter((entry) => entry === "POST /v1/leases/lease-hermes/release").length;

    const first = open();
    const second = open();
    await first.next();
    await second.next();

    await first.return(undefined);
    assert.equal(hermesReleases(), 0, "the live second stream still needs Hermes");

    await second.return(undefined);
    assert.equal(hermesReleases(), 1, "the last stream out releases the lease");
  } finally {
    adapter?.dispose();
    if (previousUrl === undefined) delete process.env.BREADBOARD_SUPERVISOR_CONTROL_URL;
    else process.env.BREADBOARD_SUPERVISOR_CONTROL_URL = previousUrl;
    if (previousToken === undefined) delete process.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN;
    else process.env.BREADBOARD_SUPERVISOR_CONTROL_TOKEN = previousToken;
    if (previousTransports === undefined) {
      delete globalThis.__breadboardRuntimeControlTransportsV1;
    } else {
      globalThis.__breadboardRuntimeControlTransportsV1 = previousTransports;
    }
  }
});
