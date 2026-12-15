// Ask the adapter for its built-ins without starting a session or connecting
// any MCP accounts. Import after the test has set up its isolated environment.
export async function hermesToolNames() {
  const { HermesRuntimeAdapter } = await import("../../src/lib/agent-runtime/adapters/hermes.ts");
  const runtime = new HermesRuntimeAdapter({
    baseUrl: "http://127.0.0.1:9119",
    sessionToken: "test",
    requestTimeoutMs: 5_000,
  });
  return (await runtime.listCapabilities()).tools;
}
