import { skillProductDescription } from "./skill-product-copy.ts";

import type { CommandHubItem } from "./commands.ts";
import type { HermesSurface } from "./config.ts";
import {
  RUNTIME_AGENT_PROFILES,
} from "./capability-combinations.ts";
import type { PublicAgencyAgent } from "./agency-agents-client.ts";
import { agencyAgentToken } from "./agency-agent-command.ts";
import { isWorkflowCommand } from "./omh-command.ts";
import { UNIFIED_WORKFLOWS } from "../workflows/unified-catalog.ts";

export interface DirectCommandGroups {
  skills: CommandHubItem[];
  mcp: CommandHubItem[];
  prompts: CommandHubItem[];
  agents: CommandHubItem[];
}

function agencyCommand(agent: PublicAgencyAgent): CommandHubItem {
  return {
    id: agent.id,
    kind: "agent",
    slug: agent.slug,
    token: agencyAgentToken(agent.slug),
    name: agent.name,
    description: agent.description,
    category: agent.divisionLabel,
    source: "Agency Agents",
    installed: true,
    enabled: true,
    healthy: true,
    division: agent.division,
    divisionLabel: agent.divisionLabel,
    divisionIcon: agent.divisionIcon,
    divisionColor: agent.divisionColor,
    emoji: agent.emoji,
    vibe: agent.vibe,
    services: agent.services,
    searchTerms: [
      agent.division,
      agent.divisionLabel,
      agent.vibe,
      ...agent.services.map((service) => service.name),
    ].filter(Boolean).join(" "),
  };
}

/**
 * Build the type-ahead list from capabilities that can run now. Catalog-only,
 * disabled, disconnected, unhealthy, or uninstalled entries stay in the full
 * capability manager and never leak into the direct slash-command menu.
 *
 * Matches are returned in one flat list, ordered by section — skills, then
 * agents, then prompts, then connections, then workflows — so the reading order
 * carries the grouping without the menu having to draw a heading or a rule
 * between them.
 */
export function directSlashCommandItems({
  groups,
  agencyAgents = [],
  availableRuntimeAgentIds = [],
  surface,
  query = "",
}: {
  groups: DirectCommandGroups | null;
  agencyAgents?: PublicAgencyAgent[];
  availableRuntimeAgentIds?: string[];
  surface: HermesSurface;
  query?: string;
}): CommandHubItem[] {
  const availableAgents = new Set(availableRuntimeAgentIds);
  const runtimeAgents: CommandHubItem[] = RUNTIME_AGENT_PROFILES
    .filter((agent) =>
      agent.surfaces.includes(surface) && availableAgents.has(agent.id),
    )
    .map((agent) => ({
      id: `runtime-agent:${agent.id}`,
      kind: "agent",
      slug: agent.token,
      token: agent.token,
      name: agent.name,
      description: `Run this request with ${agent.name}.`,
      category: "Runtime agent",
      source: "Breadboard",
      installed: true,
      enabled: true,
      healthy: true,
    }));
  // Workflows are stored as skills, so they are split back out here and held
  // for the end of the list rather than diluting the skill section.
  const installedSkills = groups?.skills ?? [];
  const skills = installedSkills.filter((item) => !isWorkflowCommand(item));
  const workflows = installedSkills.filter((item) => isWorkflowCommand(item));
  const unifiedWorkflows: CommandHubItem[] = surface === "quartz_ai" ? [] : UNIFIED_WORKFLOWS.map(workflow => ({
    id: `unified-workflow:${workflow.id}`, kind: "agent", slug: workflow.command.slice(1),
    token: workflow.command.slice(1), name: workflow.name, description: workflow.description,
    category: "Master Agents", source: "Master Agents", installed: true, enabled: true, healthy: true,
    searchTerms: workflow.modes.map(mode => mode.name).join(" "),
  }));
  const candidates = [
    ...unifiedWorkflows,
    ...skills,
    ...runtimeAgents,
    ...(groups?.agents ?? []),
    ...agencyAgents.map(agencyCommand),
    ...(groups?.prompts ?? []),
    ...(groups?.mcp ?? []),
    ...workflows,
  ];
  const normalizedQuery = query.trim().replace(/^\//, "").toLowerCase();
  // Mode switches take precedence over substring matches such as a workflow
  // whose description happens to mention a plan or a default.
  if (surface !== "quartz_ai" && normalizedQuery) {
    if (normalizedQuery.startsWith("def") && "default".startsWith(normalizedQuery)) candidates.unshift({
      id: "mode:default", kind: "skill", slug: "default", token: "default",
      name: "Default mode", description: "Leave Plan Mode.", source: "Breadboard",
    });
    const plan = skills.find(item => item.token === "plan");
    if (plan && normalizedQuery === "plan") candidates.unshift(plan);
    if (plan && normalizedQuery === "plan-mode") candidates.unshift({ ...plan, searchTerms: "plan-mode" });
  }
  const seenTokens = new Set<string>();
  return candidates.filter((item) => {
    if (item.installed === false || item.enabled === false || item.healthy === false) {
      return false;
    }
    const token = item.token.toLowerCase();
    if (seenTokens.has(token)) return false;
    const matches = !normalizedQuery || [
      token,
      item.name,
      item.description,
      skillProductDescription(item),
      item.category,
      item.searchTerms,
    ].some((value) => value?.toLowerCase().includes(normalizedQuery));
    if (!matches) return false;
    seenTokens.add(token);
    return true;
  });
}
