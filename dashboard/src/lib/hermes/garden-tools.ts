// Server-side implementations of the scoped garden/quartz Breadboard tools.
//
// These run inside Breadboard (not Hermes). The Hermes garden/quartz
// agents invoke them through a thin adapter that presents a capability token;
// this module verifies the token, intersects requested gardens with the
// token's authorized set, and executes the tool against the real Breadboard knowledge
// model (scanClusterKnowledge, retrieveGraphRag, the SQLite store). Results are
// bounded so a single tool call never dumps an entire garden or source file.
//
// Direct saves require the Garden's owner in a signed-in chat. Existing
// Markdown edits also require standing approval on the active run. Otherwise
// the same tool prepares an exact change for the owner to review.

import fs from "node:fs";
import path from "node:path";
import db from "../db.ts";
import { dashboardReadWorker } from "../dashboard-read-worker.ts";
import type { GardenGrepJob } from "./garden-grep-worker.ts";
import type { GardenFigureSearchJob } from "./garden-figure-search-worker.ts";
import { pageUnderstanding } from "../page-understanding.ts";
import type { KnowledgeNode } from "../knowledge.ts";
import { isLearningPageMetadata, isLearningPageRelPath, readingOrderRank } from "../learning-garden.ts";
import { gardenDocumentHref } from "../chat-markdown-links.ts";
import {
  verifyCapabilityToken,
  tokenAllows,
  type CapabilityToken,
} from "./capability-token.ts";
import { GARDEN_STRUCTURE_TOOLS, isProposalTool } from "./tool-scopes.ts";
import { createProposal } from "./runtime-store.ts";
import { applyGardenRevision } from "../garden-revision.ts";
import { unexpectedGardenCut } from "../garden-revision-scope.ts";
import { parseSemanticMarkdown } from "../garden-semantics.ts";
import { getRuntimeRun, parseRuntimeRunDispatch } from "./run-store.ts";
import { gardenNavigationResourceFromSources } from "../generative-ui/contracts.ts";
import { noteDepthError, noteProseWordCount } from "./note-depth.ts";
import { activeRunForToken } from "./active-run-for-token.ts";
import { preservesLiteralTeachingText, teachingReviewHash } from "../teaching-plan.ts";
import { boundedGardenFileList, convertedSourceExcerpt, gardenReadEntries, gardenPageExcerpt, lazyRetrievalGarden, readGardenPage } from "./garden-reader.ts";

export interface GardenToolResult {
  ok: boolean;
  tool: string;
  data?: unknown;
  error?: string;
  proposalId?: number;
}

const MAX_EXCERPT_CHARS = 4000;
const MAX_RESULTS = 12;

function proposalFolder(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== "." && segment !== "..")
    .map((segment) =>
      segment
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, ""),
    )
    .filter(Boolean)
    .slice(0, 12)
    .join("/")
    .slice(0, 400);
}

interface ClusterRow {
  id: number;
  slug: string;
  name: string;
  user_id: number;
}

function loadClusterByIdentifier(gardenId: string | number): ClusterRow | null {
  const row = db
    .prepare(
      `
    SELECT id, slug, name, user_id FROM clusters
    WHERE ${typeof gardenId === "number" ? "id" : "slug"} = ?
  `,
    )
    .get(gardenId) as ClusterRow | undefined;
  return row ?? null;
}

function authorizedClusters(token: CapabilityToken): ClusterRow[] {
  if (token.allowedGardenIds !== undefined) {
    if (!token.allowedGardenIds.length) return [];
    const placeholders = token.allowedGardenIds.map(() => "?").join(",");
    return db.prepare(
      `SELECT id, slug, name, user_id FROM clusters WHERE id IN (${placeholders}) ORDER BY lower(name), id`,
    ).all(...token.allowedGardenIds) as ClusterRow[];
  }
  const gardenId = token.gardenId ?? token.activeGardenId;
  const cluster = gardenId === undefined ? null : loadClusterByIdentifier(gardenId);
  return cluster ? [cluster] : [];
}

function contentPath(): string {
  const value = process.env.QUARTZ_CONTENT_PATH;
  if (!value) throw new Error("QUARTZ_CONTENT_PATH not configured");
  return value;
}

// A page search returns a reader link as well as a raw path. Accept the
// link unchanged for reads, so a model needn't reconstruct a long path.
// The Garden in the link goes through exactly the same scope checks as
// an explicit gardenId. Do not follow external URLs or use links for edits.
function readerAddress(slug: unknown) {
  if (typeof slug !== "string" || !/^\/garden\/[^?]*\?/.test(slug.trim())) return;
  const link = /^\/garden\/([^/?#]+)\?note=([^&#]+)(?:#.*)?$/.exec(slug.trim());
  if (!link) return null;
  try {
    const garden = decodeURIComponent(link[1]);
    const relPath = decodeURIComponent(link[2]) + ".md";
    if (gardenDocumentHref(garden,relPath)) return { garden,relPath };
  } catch { /* malformed URL */ }
  return null;
}

function nodeSummary(node: KnowledgeNode) {
  return {
    slug: node.slug,
    title: node.title,
    type: node.type,
    relPath: node.relPath,
    excerpt: node.excerpt?.slice(0, 400),
    primaryConcepts: node.primaryConcepts?.slice(0, 8),
    sourceAnchors: node.sourceAnchors?.slice(0, 8),
    locations: node.locations?.slice(0, 8),
  };
}

/**
 * Execute a scoped garden tool. `rawToken` is the capability token presented by
 * the Hermes tool adapter. Every call re-derives the authorized set from the
 * token, so a model-supplied garden id or search scope can never widen access.
 */
export async function executeGardenTool(input: {
  rawToken: unknown;
  tool: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<GardenToolResult> {
  const verified = verifyCapabilityToken(input.rawToken);
  if (!verified.ok) {
    return {
      ok: false,
      tool: input.tool,
      error: `Capability token ${verified.reason}`,
    };
  }
  const token = verified.token;

  if (!tokenAllows(token, { tool: input.tool })) {
    return {
      ok: false,
      tool: input.tool,
      error: "Tool not permitted for this session's scope.",
    };
  }

  if (input.tool === "garden_list") {
    const gardens = authorizedClusters(token)
      .map(({ id, slug, name }) => ({ id, slug, name }));
    return { ok: true, tool: input.tool, data: { gardens } };
  }

  if (input.tool === "garden_search" || input.tool === "garden_grep" || input.tool === "garden_get_source_figure") {
    if (input.tool === "garden_get_source_figure" && (input.args.imagePath !== undefined || input.args.pdfPage !== undefined) &&
        (typeof input.args.slug !== "string" || !input.args.slug.trim() || input.args.scope === "all")) {
      return { ok: false, tool: input.tool, error: "Inspect an image with its exact page slug and Garden; omit scope all." };
    }
    if (input.args.scope !== undefined && input.args.scope !== "active" && input.args.scope !== "all") {
      return { ok: false, tool: input.tool, error: "Search scope must be active or all." };
    }
    if (input.args.scope === "all") {
      if (input.args.gardenId !== undefined) {
        return { ok: false, tool: input.tool, error: "Use gardenId for one Garden or scope all for all authorized Gardens, not both." };
      }
      if (input.tool === "garden_get_source_figure" && input.args.slug !== undefined) {
        return { ok: false, tool: input.tool, error: "Omit slug when searching images across all authorized Gardens. Use gardenId and slug for one page." };
      }
      const gardens = authorizedClusters(token);
      if (!gardens.length) {
        return { ok: false, tool: input.tool, error: "No authorized gardens in scope." };
      }
      try {
        if (input.tool === "garden_get_source_figure") {
          return await searchFigures(gardens, input.args, input.signal);
        }
        if (input.tool === "garden_grep") return await grepGardens(contentPath(), gardens, input.args, input.signal);
        return await searchGardens(gardens, input.args, input.signal);
      } catch (error) {
        return { ok: false, tool: input.tool, error: error instanceof Error ? error.message : "Search failed." };
      }
    }
  }

  const address = input.tool === "garden_get_page" || input.tool === "garden_get_source_excerpt"
    ? readerAddress(input.args.slug ?? input.args.pageSlug) : undefined;
  if (address === null) {
    return { ok: false, tool: input.tool, error: "Invalid reader link. Use the exact href or relPath returned by search." };
  }
  const requestedGarden =
    typeof input.args.gardenId === "string" ||
    typeof input.args.gardenId === "number"
      ? input.args.gardenId
      : (address?.garden ?? token.gardenId ?? token.activeGardenId);
  if (requestedGarden === undefined) {
    return {
      ok: false,
      tool: input.tool,
      error: "Specify a gardenId for this workspace-level request.",
    };
  }
  if (
    !token.allowedGardenIds &&
    typeof requestedGarden === "string" &&
    !tokenAllows(token, { tool: input.tool, gardenId: requestedGarden })
  ) {
    return {
      ok: false,
      tool: input.tool,
      error: "Tool not permitted for this session's scope.",
    };
  }
  // Spoken requests name a garden the way the user says it ("EM1" for slug
  // electromagnetism-1, name "EM 1"); accept one unambiguous authorized match.
  let cluster = loadClusterByIdentifier(requestedGarden);
  if (!cluster && typeof requestedGarden === "string") {
    const spoken = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
    const name = spoken(requestedGarden);
    const named = authorizedClusters(token).filter(row => [row.slug, row.name].some(label => spoken(label) === name));
    if (named.length === 1) cluster = named[0];
  }
  if (!cluster)
    return { ok: false, tool: input.tool, error: "Garden not found." };
  const permitted = token.allowedGardenIds
    ? tokenAllows(token, { tool: input.tool, gardenId: cluster.id })
    : tokenAllows(token, { tool: input.tool, gardenId: cluster.slug });
  if (!permitted) {
    return {
      ok: false,
      tool: input.tool,
      error: "Garden is outside this session's authorized set.",
    };
  }

  try {
    if (input.tool === "garden_get_page_context" && input.args.includeHistory === true) {
      if (!["dashboard_terminal", "garden_chat"].includes(token.surface) || token.userId !== cluster.user_id) {
        return { ok: false, tool: input.tool, error: "Page history requires the Garden's owner in a signed-in Breadboard chat." };
      }
      const page = await readGardenPage(contentPath(), cluster.slug, String(input.args.slug ?? input.args.pageSlug ?? ""));
      if (!page.node) return { ok: false, tool: input.tool, error: "Page not found or ambiguous. Use an exact relPath from availableMatches.", data: { availableMatches: page.availableMatches } };
      const { gardenPageHistory } = await import("./garden-page-history.ts");
      return { ok: true, tool: input.tool, data: { page: nodeSummary(page.node), history: await gardenPageHistory({
        userId: token.userId, cluster, node: page.node, rawContent: page.rawContent!, contentPath: contentPath(),
        offset: input.args.historyOffset,
      }) } };
    }
    if (input.tool === "garden_list_files") {
      if (!["dashboard_terminal", "garden_chat"].includes(token.surface)) {
        return { ok: false, tool: input.tool, error: "Listing a Garden requires a signed-in Breadboard chat." };
      }
      const folders: string[] = [];
      const entries = await gardenReadEntries(contentPath(), cluster.slug, folders, { signal: input.signal });
      return { ok: true, tool: input.tool, data: { gardenId: cluster.slug, gardenName: cluster.name,
        ...boundedGardenFileList(entries, input.args, folders) } };
    }
    if (input.tool === "garden_discover_sources" || input.tool === "garden_import_source") {
      if (!["garden_chat", "dashboard_terminal"].includes(token.surface) || token.userId !== cluster.user_id) {
        return { ok: false, tool: input.tool, error: "Source discovery and import require the Garden's owner in a signed-in chat." };
      }
      if (input.tool === "garden_discover_sources") {
        const { discoverGardenSources } = await import("./garden-source-discovery.ts");
        const data = await discoverGardenSources(input.args);
        const ok = data.reports.some((report) => report.status !== "error");
        return { ok, tool: input.tool, data, ...(ok ? {} : { error: data.reports.map((report) => `${report.kind}: ${report.error}`).join("; ") }) };
      }
      const { importGardenSource } = await import("./garden-source-import.ts");
      const data = await importGardenSource({
        userId: token.userId, clusterId: cluster.id, clusterSlug: cluster.slug, contentPath: contentPath(),
        conversationId: token.conversationId, runtimeSessionId: Number(token.breadboardSessionId) || undefined,
      }, input.args);
      const result = data as Record<string, unknown>;
      return { ok: true, tool: input.tool, data: {
        ...result,
        sourceImport: {
          gardenId: cluster.slug, kind: result.kind ?? input.args.kind,
          title: typeof result.title === "string" ? result.title.slice(0, 180)
            : typeof input.args.title === "string" ? input.args.title.slice(0, 180) : "Imported source",
          ...(typeof result.filename === "string" ? { filename: result.filename } : {}),
          jobId: typeof result.jobId === "string" ? result.jobId : null,
          processing: result.processing === true,
        },
      } };
    }
    if (input.tool === "garden_decide_proposals") {
      if (!["dashboard_terminal", "garden_chat"].includes(token.surface) || token.userId !== cluster.user_id || !token.conversationId) {
        return { ok: false, tool: input.tool, error: "Proposal decisions require the owner's signed-in chat." };
      }
      const { decideGardenProposals } = await import("./proposal-decisions.ts");
      const data = await decideGardenProposals({
        userId: token.userId, gardenId: cluster.slug, conversationId: token.conversationId,
        proposalIds: input.args.proposalIds, decision: input.args.decision,
      });
      return { ok: true, tool: input.tool, data };
    }
    if (input.tool === "garden_save_note") {
      return await executeSaveNote(cluster, token, input.args);
    }
    if (input.tool === "garden_save_file") {
      return await executeSaveFile(cluster, token, input.args);
    }
    if ((GARDEN_STRUCTURE_TOOLS as readonly string[]).includes(input.tool)) {
      return await executeStructureTool(input.tool, cluster, token, input.args);
    }
    if (isProposalTool(input.tool)) {
      return await executeProposalTool(input.tool, cluster, token, input.args, input.signal);
    }
    if (address && address.garden !== cluster.slug) {
      return { ok:false, tool:input.tool, error:"The supplied link and gardenId refer to different Gardens." };
    }
    return await executeReadTool(input.tool, cluster, input.args, token, input.signal, address?.relPath);
  } catch (error) {
    return {
      ok: false,
      tool: input.tool,
      error: error instanceof Error ? error.message : "Tool failed.",
    };
  }
}

async function searchGardens(
  clusters: ClusterRow[],
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<GardenToolResult> {
  const { retrieveGraphRag } = await import("../semantic-retrieval.ts");
  const gardens = [];
  // Keep only fingerprints here. The retriever opens one changed Garden at a time.
  for (const cluster of clusters) {
    signal?.throwIfAborted();
    gardens.push(await lazyRetrievalGarden(contentPath(), cluster, signal));
  }
  const query = String(args.query ?? "").slice(0, 2000);
  const retrieval = await retrieveGraphRag({
    query,
    gardens,
    signal,
    maxChunks: MAX_RESULTS,
    indexEmbeddings: false,
    embeddingTimeoutMs: 3_000,
  });
  const chunks = retrieval.chunks.slice(0, MAX_RESULTS);
  const navigator = gardenNavigationResourceFromSources({
    id: `garden-search:${clusters.length === 1 ? clusters[0].id : "all"}:${Date.now()}`,
    query,
    createdAt: new Date().toISOString(),
    sources: chunks.map((chunk) => ({
      gardenName: chunk.gardenName,
      gardenSlug: chunk.gardenSlug,
      pageSlug: chunk.pageSlug,
      title: chunk.pageTitle,
      ...(chunk.heading ? { heading: chunk.heading } : {}),
      excerpt: chunk.content.slice(0, 500),
    })),
  });
  return {
    ok: true,
    tool: "garden_search",
    data: {
      gardens: clusters.map(({ slug, name }) => ({ gardenId: slug, gardenName: name })),
      context: retrieval.context.slice(0, MAX_EXCERPT_CHARS),
      ...(retrieval.embeddingWarning ? { warning: retrieval.embeddingWarning } : {}),
      sources: retrieval.sources.slice(0, MAX_RESULTS),
      chunks: chunks.map((chunk) => ({
        gardenId: chunk.gardenSlug,
        gardenName: chunk.gardenName,
        pageSlug: chunk.pageSlug,
        relPath: chunk.pageRelPath,
        href: gardenDocumentHref(chunk.gardenSlug, chunk.pageRelPath),
        pageTitle: chunk.pageTitle,
        heading: chunk.heading,
        content: chunk.content.slice(0, 800),
        evidenceAnchors: chunk.evidenceAnchors?.slice(0, 6),
        locations: chunk.locations?.slice(0, 6),
      })),
      // The bridge unwraps data, so native resources must travel inside it.
      ...(navigator ? { uiResources: [navigator] } : {}),
    },
  };
}

// A long line or a slow regular expression must not occupy the dashboard event loop.
const grepReader = dashboardReadWorker<GardenGrepJob, GardenToolResult>("src/lib/hermes/garden-grep-worker.ts", "Garden text search");

// Parsing a large source book can occupy a CPU for seconds. Keep that work off
// the HTTP event loop and bound it by the Hermes bridge's figure-read deadline.
// The worker keeps parsed pages between searches, and an agent's follow-up
// image searches usually arrive within minutes, so let it idle longer.
const figureReader = dashboardReadWorker<GardenFigureSearchJob, unknown>("src/lib/hermes/garden-figure-search-worker.ts", "Garden image search", 120_000, 5 * 60_000);

async function searchFigures(clusters: readonly ClusterRow[], args: Record<string, unknown>, signal?: AbortSignal): Promise<GardenToolResult> {
  const gardens = clusters.map(({ slug, name }) => ({ slug, name }));
  const data = await figureReader({ contentRoot: contentPath(), gardens, args }, signal);
  return { ok: true, tool: "garden_get_source_figure", data };
}

export function grepGardens(
  contentRoot: string,
  clusters: ReadonlyArray<Pick<ClusterRow, "slug" | "name">>,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<GardenToolResult> {
  return grepReader({
    contentRoot, clusters: clusters.map(({ slug, name }) => ({ slug, name })),
    pattern: typeof args.pattern === "string" ? args.pattern.trim().slice(0, 300) : "",
    regex: args.regex === true, caseSensitive: args.caseSensitive === true,
  }, signal);
}

// A signed Garden capability authorizes page access. Only the current
// non-temporary turn can opt in to adding evidence from previous chats.
function canRecallGraphChats(token: CapabilityToken): boolean {
  if (!token.conversationId || !token.breadboardSessionId) return false;
  return Boolean(db.prepare(`
    SELECT 1 FROM hermes_runs r
    JOIN hermes_runtime_sessions s ON s.id = r.runtime_session_id
    JOIN conversations c ON c.id = s.conversation_id
    WHERE s.id = ? AND s.user_id = ? AND c.id = ? AND c.user_id = ?
      AND c.temporary = 0 AND r.status = 'active'
      AND json_type(CASE WHEN json_valid(r.dispatch_json) THEN r.dispatch_json END, '$.personalize') = 'true'
  `).get(token.breadboardSessionId, token.userId, token.conversationId, token.userId));
}

async function executeReadTool(
  tool: string,
  cluster: ClusterRow,
  args: Record<string, unknown>,
  token: CapabilityToken,
  signal?: AbortSignal,
  readerPath?: string,
): Promise<GardenToolResult> {
  const { userId } = token;
  if (tool === "garden_get_source_figure") {
    if (args.slug === undefined) return searchFigures([cluster], args, signal);
    const { gardenSourceFigures } = await import("./garden-source-figures.ts");
    const result = await readGardenPage(contentPath(), cluster.slug, String(args.slug ?? ""), signal);
    if (!result.node) return { ok: false, tool, error: "Source not found or ambiguous. Use an exact relPath from availableMatches.", data: { availableMatches: result.availableMatches } };
    return { ok: true, tool, data: { gardenId: cluster.slug, gardenName: cluster.name,
      ...await gardenSourceFigures(contentPath(), cluster.slug, result.node, args, signal) } };
  }
  if (tool === "garden_get_page" || tool === "garden_get_source_excerpt") {
    const result = await readGardenPage(contentPath(), cluster.slug, readerPath ?? String(args.slug ?? args.pageSlug ?? ""),
      signal, readerPath ? "exact" : "reader");
    if (!result.node) return { ok: false, tool, error: "Page not found or ambiguous. Use the gardenId and an exact relPath from availableMatches.", data: { gardenId: cluster.slug, availableMatches: result.availableMatches } };
    const { relPath } = result.node;
    const href = gardenDocumentHref(cluster.slug, relPath);
    // Continue on exactly this page and coordinate system. Offsets in a
    // converted PDF range are relative to that range, not to the full file.
    const continuation = (offset: number | null, conversion = false) => offset === null ? {} : {
      next: {
        gardenId: cluster.slug,
        slug: href && relPath.startsWith(cluster.slug + "/") ? href : relPath,
        offset,
        ...(Number.isSafeInteger(args.limit) && Number(args.limit) > 0 && Number(args.limit) < 12_000 ? { limit: args.limit } : {}),
        ...(conversion ? {
          view: args.view === "page_index" ? "page_index" : "markdown",
          ...(args.pdfPage !== undefined ? { pdfPage: args.pdfPage } : {}),
          ...(args.throughPage !== undefined ? { throughPage: args.throughPage } : {}),
        } : {}),
      },
    };
    if (tool === "garden_get_source_excerpt") {
      const converted = convertedSourceExcerpt(result.node, args);
      if (converted) return { ok: true, tool, data: {
        gardenId: cluster.slug, title: result.node.title, relPath, href,
        ...converted, ...continuation(converted.nextOffset, true),
      } };
    }
    const excerpt = gardenPageExcerpt(result.node, args);
    return { ok: true, tool, data: { gardenId: cluster.slug, ...nodeSummary(result.node), ...excerpt,
      ...continuation(excerpt.nextOffset), href,
      understanding: pageUnderstanding.get(userId, cluster.slug, result.node.relPath),
      understandingSource: "reader self-report, not tested mastery or a review grade",
    } };
  }

  const topologyGraph = async (
    start: unknown,
    overrides: Record<string, unknown> = {},
  ) => {
    const [{ readThoughtTopology }, { queryThoughtTopologyGraph }, { chatCocitations }] =
      await Promise.all([
        import("../thought-topology/storage.ts"),
        import("./thought-topology-graph.ts"),
        import("./chat-cocitation.ts"),
      ]);
    const topology = readThoughtTopology(
      path.join(contentPath(), cluster.slug),
    );
    return topology
      ? queryThoughtTopologyGraph(topology, {
          start,
          depth: overrides.depth,
          limit: overrides.limit,
          minWeight: overrides.minWeight,
          relationTypes: overrides.relationTypes,
          includeHierarchy: overrides.includeHierarchy,
          follow: overrides.follow,
          target: overrides.target,
          // The reader's own chats only; never fall back to the owner's, whose
          // questions a shared-Garden reader must not see.
          chatLinks: canRecallGraphChats(token)
            ? chatCocitations(userId, cluster.slug, token.activeGardenId)
            : [],
        })
      : null;
  };

  if (tool === "garden_get_graph_neighbors") {
    const slug = String(args.slug ?? args.pageSlug ?? args.pageId ?? "");
    const thoughtTopology = await topologyGraph(slug, args);
    if (thoughtTopology) {
      if (!thoughtTopology.startNode) {
        return {
          ok: false,
          tool,
          error: "Node not found in this Garden's Thought Topology.",
          data: { availableMatches: thoughtTopology.availableMatches ?? [] },
        };
      }
      return { ok: true, tool, data: thoughtTopology };
    }
  }

  // Lazy-load the heavy knowledge/retrieval modules so the scope-enforcement
  // path (and its tests) never pays for the Quartz publish dependency chain.
  if (tool === "garden_search") {
    return searchGardens([cluster], args, signal);
  }
  if (tool === "garden_grep") return grepGardens(contentPath(), [cluster], args, signal);

  if (tool === "garden_run_proposal_validation") {
    // Validate with the same path rules as the revision writer, including
    // Garden-prefixed paths, extensionless paths and ambiguous basenames.
    const { node, availableMatches } = await readGardenPage(contentPath(), cluster.slug, String(args.pageSlug ?? ""), signal);
    return {
      ok: true,
      tool,
      data: {
        pageExists: Boolean(node),
        ...(node ? { relPath: node.relPath } : { availableMatches }),
        notes: node ? "Target page exists. Read its current text before editing."
          : availableMatches.length ? "No unique target. Use an exact relPath from availableMatches."
            : "Target page not found; propose a new note instead.",
      },
    };
  }

  if (tool === "garden_get_recent_events") {
    // Proposal decisions can only use proposals from this user's chat.
    const rows = db.prepare(`
      SELECT p.id, p.kind, p.page_slug, p.rationale, p.assistant_message_id, p.status, p.created_at
      FROM hermes_proposals p
      LEFT JOIN conversation_messages m ON m.id = p.assistant_message_id AND m.role = 'assistant'
      WHERE p.garden_id = ? AND p.created_by_user_id = ?
        AND (? IS NULL OR m.conversation_id = ?)
      ORDER BY p.created_at DESC, p.id DESC LIMIT 20
    `).all(cluster.slug, userId, token.conversationId ?? null, token.conversationId ?? null);
    return { ok: true, tool, data: { events: rows } };
  }

  const { scanClusterKnowledge } = await import("../knowledge.ts");
  const knowledge = scanClusterKnowledge(contentPath(), cluster.slug, { migrateSources: false });
  switch (tool) {

    case "garden_get_page_context": {
      const { node } = await readGardenPage(contentPath(), cluster.slug, String(args.slug ?? args.pageSlug ?? ""));
      if (!node)
        return { ok: false, tool, error: "Page not found in this garden." };
      const neighbors = knowledge.edges
        .filter(
          (edge) => edge.source === node.slug || edge.target === node.slug,
        )
        .slice(0, MAX_RESULTS)
        .map((edge) => ({
          related: edge.source === node.slug ? edge.target : edge.source,
          relation: edge.relation,
        }));
      return {
        ok: true,
        tool,
        data: {
          page: nodeSummary(node),
          neighbors,
          backlinks: node.related?.slice(0, MAX_RESULTS),
          thoughtTopology: await topologyGraph(node.slug, {
            depth: 1,
            limit: 20,
          }),
        },
      };
    }

    case "garden_get_graph_neighbors": {
      const target = String(args.slug ?? args.pageSlug ?? args.pageId ?? "");
      const { node, availableMatches } = await readGardenPage(contentPath(), cluster.slug, target, signal);
      if (!node) return { ok: false, tool, error: "Page not found or ambiguous. Use an exact relPath.", data: { availableMatches } };
      const slug = node.slug;
      // A Garden still building its first topology remains readable through the
      // old links, but the response identifies that degraded representation.
      const neighbors = knowledge.edges
        .filter((edge) => edge.source === slug || edge.target === slug)
        .slice(0, MAX_RESULTS)
        .map((edge) => ({
          related: edge.source === slug ? edge.target : edge.source,
          relation: edge.relation,
        }));
      return {
        ok: true,
        tool,
        data: {
          format: "legacy-links",
          slug,
          neighbors,
          topologyPending: true,
        },
      };
    }

    case "garden_get_learning_spine": {
      const spine = knowledge.nodes
        .filter((n) => isLearningPageRelPath(n.relPath) && n.internal !== "true" && n.draft !== "true" &&
          (n.breadboardType === "learning" || isLearningPageMetadata({ knowledge_type: n.type, breadboardType: n.breadboardType })))
        .sort((a, b) => readingOrderRank(a.relPath, a.type) - readingOrderRank(b.relPath, b.type) ||
          a.relPath.localeCompare(b.relPath, undefined, { numeric: true }))
        .slice(0, 40)
        .map((n) => ({
          slug: n.slug,
          relPath: n.relPath,
          title: n.title,
          locations: n.locations?.slice(0, 4),
        }));
      return { ok: true, tool, data: { spine } };
    }

    case "garden_get_content_inventory": {
      return {
        ok: true,
        tool,
        data: {
          stats: knowledge.stats,
          documents: knowledge.tree.slice(0, 40).map((item) => ({
            source: item.source.title,
            topics: item.topics.slice(0, 20).map((t) => t.title),
          })),
        },
      };
    }

    default:
      return { ok: false, tool, error: `Unknown read tool: ${tool}` };
  }
}

/** Save through the canonical document service for the authenticated owner. */
async function executeSaveNote(
  cluster: ClusterRow,
  token: CapabilityToken,
  args: Record<string, unknown>,
): Promise<GardenToolResult> {
  const tool = "garden_save_note";
  if (
    token.surface !== "dashboard_terminal" &&
    token.surface !== "garden_chat"
  ) {
    return {
      ok: false,
      tool,
      error: "Saving notes requires a signed-in Breadboard chat.",
    };
  }
  if (!Number.isInteger(token.userId) || token.userId !== cluster.user_id) {
    return {
      ok: false,
      tool,
      error: "Only the Garden's owner can save notes into it.",
    };
  }

  const title = String(args.title ?? "")
    .trim()
    .slice(0, 300);
  const content = String(args.content ?? "");
  if (!title) return { ok: false, tool, error: "A note title is required." };
  if (!content.trim())
    return { ok: false, tool, error: "The note has no content to save." };
  if (content.length > 100000)
    return { ok: false, tool, error: "The note exceeds 100000 characters. Nothing was saved; split it into complete notes before retrying." };
  const depthError = noteDepthError(content, args.minimumProseWords);
  if (depthError) return { ok: false, tool, error: depthError };

  // "Rewrite naturally", when the user has it on as a standing preference. A
  // note is written by the server into the garden, so the browser switch cannot
  // reach it - this is the moment the text becomes a file. Failure is silent
  // and keeps the original: a rewrite must never cost somebody their note.
  const { humanizeStoredText } = await import("../humanizer/auto-server.ts");
  const activeRun = activeRunForToken(token, true);
  const literal = activeRun && preservesLiteralTeachingText(activeRun.instruction);
  const humanized = literal ? content : (
    await humanizeStoredText(
      cluster.user_id,
      content,
      "garden_note",
    )
  ).text;
  // An optional rewrite must not undo a length contract the draft passed.
  const stored = noteDepthError(humanized, args.minimumProseWords) ? content : humanized;
  const { createGardenDocument } = await import("../garden-documents.ts");
  const document = await createGardenDocument({
    beforeWrite: () => {
      const current = activeRunForToken(token, true);
      if (activeRun && current?.id !== activeRun.id) throw new Error("This turn was superseded; nothing was saved.");
    },
    preserveContent: true,
    authorship: "ai-written",
    userId: cluster.user_id,
    clusterSlug: cluster.slug,
    title,
    content: stored,
    folder: proposalFolder(args.folder),
    tags: Array.isArray(args.tags)
      ? args.tags
          .filter((tag): tag is string => typeof tag === "string")
          .map((tag) => tag.trim())
          .filter(Boolean)
          .slice(0, 12)
      : ["assistant-response"],
  });


  return {
    ok: true,
    tool,
    data: {
      saved: true,
      gardenId: cluster.slug,
      gardenName: cluster.name,
      title,
      folder: document.folder,
      slug: document.slug,
      relPath: document.relPath,
      ...(args.minimumProseWords !== undefined
        ? { proseWords: noteProseWordCount(stored), minimumProseWords: args.minimumProseWords }
        : {}),
    },
  };
}

/**
 * Copy a chat artifact into the Garden's file library, where Office lists it.
 * With fileId it becomes a new version of that file (Office's "Write with
 * Bread" hands Bread a blank file to fill); otherwise it is a new file.
 */
async function executeSaveFile(
  cluster: ClusterRow,
  token: CapabilityToken,
  args: Record<string, unknown>,
): Promise<GardenToolResult> {
  const tool = "garden_save_file";
  if (!["dashboard_terminal", "garden_chat"].includes(token.surface) || token.userId !== cluster.user_id || !token.conversationId) {
    return { ok: false, tool, error: "Saving files into a Garden requires its owner's signed-in chat." };
  }
  const { getArtifactById, artifactDeliveryFile } = await import("./artifact-store.ts");
  const artifact = typeof args.artifactId === "string" ? getArtifactById(args.artifactId.trim()) : null;
  if (!artifact || artifact.user_id !== token.userId || artifact.conversation_id !== token.conversationId) {
    return { ok: false, tool, error: "That artifact is not in this chat. Create or import it first." };
  }
  const delivery = artifactDeliveryFile(artifact);
  const { gardenFiles } = await import("../garden-files/repository.ts");
  const { gardenFilePath } = await import("../garden-files/store.ts");
  const { gardenFileExtension } = await import("../garden-files/types.ts");
  const store = gardenFiles();
  const scope = { gardenId: cluster.slug, clusterId: cluster.id, ownerId: cluster.user_id, userId: token.userId };
  const fileId = typeof args.fileId === "string" ? args.fileId.trim() : "";
  const target = fileId ? store.get(scope, fileId) : null;
  if (target && gardenFileExtension(target.name) !== gardenFileExtension(delivery.filename)) {
    return { ok: false, tool, error: `${target.name} needs a .${gardenFileExtension(target.name)} file, but the artifact is ${delivery.filename}. Make the matching file type, or omit fileId to save it as a new file.` };
  }
  const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "Office";
  const filename = typeof args.filename === "string" && args.filename.trim() ? args.filename.trim() : delivery.filename;
  const stage = await store.stage(fs.createReadStream(delivery.absolutePath));
  try {
    const file = target ? store.save(scope, target.id, target.revision, stage) : store.import(scope, gardenFilePath(`${folder}/${filename}`), stage);
    return { ok: true, tool, data: { saved: true, gardenId: cluster.slug, gardenName: cluster.name, fileId: file.id, name: file.name, path: file.path, version: file.version, replaced: Boolean(target) } };
  } finally { store.discard(stage); }
}

/**
 * Reorganize the garden: inspect its tree, create folders, move a note between
 * them, rename a folder, or delete one.
 *
 * These run through the same canonical structure service the authoring UI uses,
 * so a move the agent makes and a move the user drags are the same operation.
 * The guard is identical to `executeSaveNote`'s and for the same reason: an
 * anonymous Quartz reader can never reach this, and neither can a visitor to
 * someone else's public garden. What is left is the owner rearranging their own
 * garden from a chat they are signed in to.
 */
async function executeStructureTool(
  tool: string,
  cluster: ClusterRow,
  token: CapabilityToken,
  args: Record<string, unknown>,
): Promise<GardenToolResult> {
  const {
    GardenFilesystemError,
    createGardenFolder,
    deleteGardenFolder,
    moveGardenDocument,
    renameGardenFolder,
  } = await import("../garden-filesystem.ts");

  if (
    token.surface !== "dashboard_terminal" &&
    token.surface !== "garden_chat"
  ) {
    return {
      ok: false,
      tool,
      error: "Organizing a Garden requires a signed-in Breadboard chat.",
    };
  }
  // Reading the tree is safe for any authorized garden; changing it is not.
  if (
    tool !== "garden_list_files" &&
    (!Number.isInteger(token.userId) || token.userId !== cluster.user_id)
  ) {
    return {
      ok: false,
      tool,
      error: "Only the Garden's owner can change how it is organized.",
    };
  }

  const identity = { gardenId: cluster.slug, gardenName: cluster.name };
  try {
    if (tool === "garden_create_folder") {
      const result = await createGardenFolder({
        userId: cluster.user_id,
        clusterSlug: cluster.slug,
        folder: args.folder,
      });
      return {
        ok: true,
        tool,
        data: { ...identity, created: true, ...result },
      };
    }
    if (tool === "garden_move_page") {
      const result = await moveGardenDocument({
        userId: cluster.user_id,
        clusterSlug: cluster.slug,
        slug: args.slug ?? args.pageSlug,
        toFolder: args.toFolder ?? args.folder,
      });
      return {
        ok: true,
        tool,
        data: {
          ...identity,
          moved: true,
          ...result,
          destination: result.folder || "Garden root",
        },
      };
    }
    if (tool === "garden_rename_folder") {
      const result = await renameGardenFolder({
        userId: cluster.user_id,
        clusterSlug: cluster.slug,
        folder: args.folder,
        name: args.name ?? args.newName,
      });
      return {
        ok: true,
        tool,
        data: { ...identity, renamed: true, ...result },
      };
    }
    if (tool === "garden_delete_folder") {
      const result = await deleteGardenFolder({
        userId: cluster.user_id,
        clusterSlug: cluster.slug,
        clusterId: cluster.id,
        folder: args.folder,
      });
      return {
        ok: true,
        tool,
        data: {
          ...identity,
          deleted: true,
          ...result,
          deletedNoteCount: result.deletedSlugs.length,
        },
      };
    }
    return { ok: false, tool, error: `Unknown structure tool: ${tool}` };
  } catch (error) {
    if (error instanceof GardenFilesystemError) {
      return { ok: false, tool, error: error.message };
    }
    throw error;
  }
}

async function executeProposalTool(
  tool: string,
  cluster: ClusterRow,
  token: CapabilityToken,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<GardenToolResult> {
  const evidence = Array.isArray(args.evidenceAnchorIds)
    ? args.evidenceAnchorIds
        .filter((a): a is string => typeof a === "string")
        .slice(0, 40)
    : [];
  const rationale =
    typeof args.rationale === "string" ? args.rationale.slice(0, 4000) : null;

  if (tool === "garden_create_note_proposal") {
    const proposedContent = String(args.content ?? "");
    activeRunForToken(token, true);
    if (!proposedContent.trim() || proposedContent.length > 100000) return { ok: false, tool, error: "Provide nonempty note content of at most 100000 characters." };
    const proposal = createProposal({
      clusterId: cluster.id,
      gardenId: cluster.slug,
      surface: token.surface,
      kind: "note",
      rationale,
      payload: {
        title: String(args.title ?? "Untitled note").slice(0, 300),
        content: proposedContent,
        preserveContent: true,
        folder: proposalFolder(args.folder),
        tags: Array.isArray(args.tags)
          ? args.tags
              .filter((tag): tag is string => typeof tag === "string")
              .map((tag) => tag.trim())
              .filter(Boolean)
              .slice(0, 12)
          : [],
      },
      evidenceAnchors: evidence,
      createdByUserId: token.userId,
      runtimeSessionId: Number(token.breadboardSessionId) || null,
    });
    return {
      ok: true,
      tool,
      proposalId: proposal.id,
      data: {
        proposalId: proposal.id,
        status: "pending",
        gardenId: cluster.slug,
        folder: proposalFolder(args.folder),
      },
    };
  }

  if (tool === "garden_propose_page_revision") {
    if (args.reviewOnly !== undefined && typeof args.reviewOnly !== "boolean") {
      return { ok: false, tool, error: "reviewOnly must be a boolean." };
    }
    const activeRun = activeRunForToken(token, true);
    let patchOrReplacement = args.patchOrReplacement;
    const originalText = args.originalText;
    const usesDraft = args.replacementDraftRunId !== undefined || args.replacementDraftIndex !== undefined;
    const { node, rawContent } = await readGardenPage(contentPath(), cluster.slug, String(args.pageSlug ?? ""), signal);
    if (!node || rawContent === null) return { ok: false, tool, error: "The revision must identify one existing page." };
    if (usesDraft) {
      if (patchOrReplacement !== undefined || typeof args.replacementDraftRunId !== "string" ||
          !Number.isSafeInteger(args.replacementDraftIndex) || Number(args.replacementDraftIndex) < 0) {
        return { ok: false, tool, error: "Use either patchOrReplacement or both replacementDraftRunId and a nonnegative integer replacementDraftIndex." };
      }
      if (originalText !== node.content) {
        return { ok: false, tool, error: "Reusing a retained draft requires an authorized full-body rewrite and an exact, complete current body read. Use originalBodyReadId from reading every page chunk." };
      }
      if (!activeRun) return { ok: false, tool, error: "An active run is required to reuse a retained draft." };
      const retainedRun = getRuntimeRun(args.replacementDraftRunId);
      if (retainedRun?.status === "active") return { ok: false, tool, error: "Wait for the source run to finish before reusing its retained draft." };
      const owner = retainedRun && db.prepare("SELECT user_id FROM hermes_runtime_sessions WHERE id = ?")
        .get(retainedRun.runtime_session_id) as { user_id: number } | undefined;
      const draft = retainedRun && owner?.user_id === token.userId
        ? parseRuntimeRunDispatch(retainedRun).teachingDrafts?.[Number(args.replacementDraftIndex)] : undefined;
      if (!draft || typeof draft.markdown !== "string" || draft.target !== `garden:${cluster.slug}:${node.relPath}`) {
        return { ok: false, tool, error: "No retained draft owned by this user matches the requested page and index." };
      }
      // A retained draft is content, never proof of acceptance. Preserve the
      // current frontmatter and validate the exact edit and current file version.
      patchOrReplacement = parseSemanticMarkdown(draft.markdown).body.trim();
    }
    if (typeof patchOrReplacement !== "string" || (originalText !== undefined && typeof originalText !== "string")) {
      return { ok: false, tool, error: "patchOrReplacement and originalText must be strings." };
    }
    // Reject oversize edits rather than silently truncating replacement text.
    if (patchOrReplacement.length > 100000 || (originalText?.length ?? 0) > 100000) {
      return { ok: false, tool, error: "Revision passages must be at most 100,000 characters. Use smaller targeted edits." };
    }
    const pageSlug = node.relPath.replace(/\.md$/i, "");
    const teachingBaseHash = teachingReviewHash(rawContent, null);
    // A replacement turn in this session must never lend its approval to an
    // earlier tool call. Recheck under the write lease as well.
    const canSave = () => {
      signal?.throwIfAborted();
      const current = activeRunForToken(token, true);
      if (current?.id !== activeRun?.id) throw new Error("This turn was superseded; nothing was saved.");
      const dispatch = current && parseRuntimeRunDispatch(current);
      return dispatch?.gardenEditApproval === true && !dispatch.goalMode?.readOnly &&
        dispatch.tools?.garden_propose_page_revision === true &&
        (token.surface === "garden_chat" || token.surface === "dashboard_terminal") &&
        token.userId === cluster.user_id && args.reviewOnly !== true;
    };
    if (canSave()) {
      const { reviseGardenDocument } = await import("../garden-documents.ts");
      const document = await reviseGardenDocument({
        userId: token.userId, clusterSlug: cluster.slug, pageSlug,
        patchOrReplacement, originalText, teachingBaseHash,
        beforeWrite: (relPath, previous, revised) => {
          const owner = loadClusterByIdentifier(cluster.id);
          if (owner?.user_id !== token.userId || owner.slug !== cluster.slug || relPath !== node.relPath) {
            throw new Error("The Garden or page changed. Read it again before editing.");
          }
          if (!canSave()) throw new Error("Standing approval changed. Retry the edit for review.");
          const task = activeRun && (parseRuntimeRunDispatch(activeRun).taskRecovery?.request ?? activeRun.instruction);
          const loss = unexpectedGardenCut(task ?? "", parseSemanticMarkdown(previous).body, parseSemanticMarkdown(revised).body);
          if (loss) throw new Error(loss);
        },
      });
      return { ok: true, tool, data: {
        status: "applied", saved: true, gardenId: cluster.slug, gardenName: cluster.name,
        slug: document.slug, relPath: document.relPath, folder: document.folder,
      } };
    }

    // Reviewed edits are validated before showing Apply and again under the
    // write lease. Direct edits already went through that same writer above.
    applyGardenRevision(rawContent, patchOrReplacement, originalText);
    const proposal = createProposal({
      clusterId: cluster.id,
      gardenId: cluster.slug,
      surface: token.surface,
      kind: "page_revision",
      pageSlug,
      rationale,
      payload: {
        pageSlug,
        patchOrReplacement,
        ...(usesDraft ? { replacementDraftRunId: args.replacementDraftRunId, replacementDraftIndex: args.replacementDraftIndex } : {}),
        teachingBaseHash,
        ...(originalText !== undefined ? { originalText } : {}),
        affectedConcepts: Array.isArray(args.affectedConcepts)
          ? args.affectedConcepts
              .filter((c): c is string => typeof c === "string")
              .slice(0, 40)
          : [],
      },
      evidenceAnchors: evidence,
      createdByUserId: token.userId,
      runtimeSessionId: Number(token.breadboardSessionId) || null,
    });
    return {
      ok: true,
      tool,
      proposalId: proposal.id,
      data: { proposalId: proposal.id, status: "pending" },
    };
  }

  if (tool === "garden_propose_visualization") {
    const proposal = createProposal({
      clusterId: cluster.id,
      gardenId: cluster.slug,
      surface: token.surface,
      kind: "visualization",
      pageSlug: typeof args.pageSlug === "string" ? args.pageSlug : null,
      rationale,
      payload: {
        pageSlug: String(args.pageSlug ?? ""),
        spec: args.spec ?? {},
        description: String(args.description ?? "").slice(0, 4000),
      },
      evidenceAnchors: evidence,
      createdByUserId: token.userId,
      runtimeSessionId: Number(token.breadboardSessionId) || null,
    });
    return {
      ok: true,
      tool,
      proposalId: proposal.id,
      data: { proposalId: proposal.id, status: "pending" },
    };
  }

  return { ok: false, tool, error: `Unknown proposal tool: ${tool}` };
}
