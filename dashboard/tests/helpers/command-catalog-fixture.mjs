export function commandCatalog(groups = {}) {
  return {
    groups: { skills: [], mcp: [], prompts: [], agents: [], ...groups },
    capability: { mode: "knowledge", expiresAt: null, taskScoped: false },
    notices: { connections: null, agents: null },
  };
}
