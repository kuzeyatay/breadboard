// Breadboard garden/quartz custom tools for Hermes.
//
// These are the ONLY capabilities the breadboard-garden and breadboard-quartz
// agents may use to touch garden content. Each tool is a thin, schema-validated
// adapter that:
//   1. authenticates the Hermes process and session to Breadboard's loopback
//      endpoint, where a short-lived capability is minted from server state,
//   2. returns the bounded, structured result to the model.
//
// The garden/quartz agents have no shell, file, git, or network tools — only
// these. Breadboard intersects every requested garden with the token's
// server-derived authorization set, so a model argument can never grant access.
//
// Tool naming: this file is `garden.ts`, so each export `X` is exposed to the
// model as `garden_X` (e.g. export `search` → tool `garden_search`).

import { tool } from "@opencode-ai/plugin"
const excerptArgs = {
  query: tool.schema.string().describe("Locate a relevant passage in the page body").optional(),
  offset: tool.schema.number().int().min(0).describe("Body character offset; use nextOffset to continue").optional(),
  limit: tool.schema.number().int().min(1).max(12000).optional(),
}
async function callBreadboard(sessionID: string, toolName: string, args: Record<string, unknown>) {
  const dashboardUrl = process.env.BREADBOARD_INTERNAL_URL || "http://127.0.0.1:3000"
  const serviceSecret =
    process.env.BREADBOARD_HERMES_TOOL_SECRET?.trim() ||
    process.env.HERMES_TOOL_SECRET?.trim()
  if (!serviceSecret) throw new Error("Agent tool authentication is not configured.")
  const response = await fetch(new URL("/api/hermes/tools/garden", dashboardUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${serviceSecret}`,
      "X-Hermes-Session-ID": sessionID,
    },
    // The garden id is always taken from the capability token server-side; we
    // pass it only so the endpoint can reject a mismatch defensively.
    body: JSON.stringify({ tool: toolName, args }),
  })
  const data = await response.json().catch(() => ({ ok: false, error: "Invalid tool response" }))
  if (!response.ok || data.ok === false) {
    return { title: `${toolName} failed`, output: JSON.stringify(data) }
  }
  return { title: toolName, output: JSON.stringify(data.data ?? data) }
}

export const list = tool({
  description: "List the Gardens this conversation is currently authorized to inspect.",
  args: {},
  async execute(_args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_list", {})
  },
})

export const search = tool({
  description:
    "Search Garden knowledge (pages, sources, concepts) with citations. Defaults to the active Garden; use gardenId for another authorized Garden or scope all to search across authorized Gardens. Read results using their returned gardenId and relPath.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    scope: tool.schema.enum(["active", "all"]).describe("Default active; all searches every authorized Garden. Omit gardenId when using all.").optional(),
    query: tool.schema.string().describe("What to search for in the garden"),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_search", { gardenId: args.gardenId, scope: args.scope, query: args.query })
  },
})

export const discover_sources = tool({
  description: "Discover external audio, video/YouTube, link/article and PDF sources for a Garden. Read-only; use import_source for results the user asks to add.",
  args: {
    gardenId: tool.schema.string().optional(),
    query: tool.schema.string(),
    kinds: tool.schema.array(tool.schema.enum(["audio", "video", "link", "pdf"])).optional(),
    limit: tool.schema.number().int().min(1).max(8).optional(),
  },
  async execute(args, ctx) { return callBreadboard(ctx.sessionID, "garden_discover_sources", args) },
})

export const import_source = tool({
  description: "Add a chat attachment or source URL to the Garden when the user asks. For signed-in browser files use useBrowserSession=true with the exact downloadUrl or url from browser_terminal links; credentials stay in the browser. For attachments use attachmentName or attachmentIndex and omit url. Set both parseWithAnydoc and parseWithVlm for requested AnyDoc+VLM parsing. Report queued jobs as processing.",
  args: {
    gardenId: tool.schema.string().optional(),
    kind: tool.schema.enum(["audio", "video", "link", "pdf", "document", "image"]).describe("Required for public URLs; omit for attachments or browser downloads to infer the file type").optional(),
    url: tool.schema.string().describe("Exact importUrl, user-supplied URL, or downloadUrl/url from the linked browser's links; omit for attachments").optional(),
    useBrowserSession: tool.schema.boolean().describe("Download the URL using this conversation's linked signed-in browser tab, then ingest the original file").optional(),
    parseWithAnydoc: tool.schema.boolean().describe("Use AnyDoc document parsing; set true alongside parseWithVlm when both are requested").optional(),
    parseWithVlm: tool.schema.boolean().describe("Use VLM visual parsing for PDFs/images; preserves the user's requested parser choice").optional(),
    attachmentName: tool.schema.string().describe("Exact filename attached to this conversation, including earlier turns").optional(),
    attachmentIndex: tool.schema.number().int().min(1).max(10).describe("One-based position in the most recent message with uploaded files").optional(),
    title: tool.schema.string().optional(),
  },
  async execute(args, ctx) { return callBreadboard(ctx.sessionID, "garden_import_source", args) },
})

export const get_page = tool({
  description: "Fetch a single page from this garden by slug, including its content and metadata.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    slug: tool.schema.string().describe("The page slug or relative path"),
    ...excerptArgs,
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_get_page", args)
  },
})

export const get_page_context = tool({
  description: "Fetch a page plus its graph neighbors and backlinks, for tracing relationships.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    slug: tool.schema.string().describe("The page slug or relative path"),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_get_page_context", { gardenId: args.gardenId, slug: args.slug })
  },
})

export const get_source_excerpt = tool({
  description: "Fetch a source document excerpt from this garden by slug, for citing original material.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    slug: tool.schema.string().describe("The source page slug"),
    ...excerptArgs,
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_get_source_excerpt", args)
  },
})

export const get_source_figure = tool({
  description: "Search existing Garden figures and embedded images with captions, source pages, availability and reusable Markdown. Omit slug to search the active Garden, set gardenId for another authorized Garden, or scope all for cross-Garden image search. Use slug for one page. Paginate with nextOffset; this does not start extraction.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    scope: tool.schema.enum(["active", "all"]).describe("Default active; all searches authorized Gardens. Omit gardenId and slug when using all.").optional(),
    slug: tool.schema.string().describe("Optional source page slug or relPath; omit to search images across pages").optional(),
    query: tool.schema.string().describe("Search captions, source visual IDs, image paths and page titles; page-specific reads filter captions and IDs").optional(),
    pageStart: tool.schema.number().int().min(1).describe("First PDF page, inclusive").optional(),
    pageEnd: tool.schema.number().int().min(1).describe("Last PDF page, inclusive").optional(),
    offset: tool.schema.number().int().min(0).optional(),
    limit: tool.schema.number().int().min(1).max(50).optional(),
    includePageSnapshots: tool.schema.boolean().describe("Include full-page fallback images").optional(),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_get_source_figure", args)
  },
})

export const get_graph_neighbors = tool({
  description: "Fetch the knowledge-graph neighbors of a page/concept in this garden.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    slug: tool.schema.string().describe("The node slug"),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_get_graph_neighbors", { gardenId: args.gardenId, slug: args.slug })
  },
})

export const get_learning_spine = tool({
  description: "Fetch this garden's Learning Spine (ordered learning pages) to understand progression.",
  args: { gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional() },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_get_learning_spine", { gardenId: args.gardenId })
  },
})

export const get_content_inventory = tool({
  description: "Fetch a bounded inventory of this garden's documents, topics, and stats.",
  args: { gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional() },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_get_content_inventory", { gardenId: args.gardenId })
  },
})

export const get_recent_events = tool({
  description: "Fetch recent agent proposal activity for this garden.",
  args: { gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional() },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_get_recent_events", { gardenId: args.gardenId })
  },
})

export const run_proposal_validation = tool({
  description: "Validate a proposed change against this garden before proposing it (checks page existence, etc.).",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    pageSlug: tool.schema.string().describe("The page the proposal targets"),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_run_proposal_validation", { gardenId: args.gardenId, pageSlug: args.pageSlug })
  },
})

export const save_note = tool({
  description:
    "Save a NEW note into the user's own Garden immediately. Use this when the user asked for the content to be saved or added; it writes the note and needs no further approval. Only adds new notes — it never edits or overwrites existing Garden pages.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    folder: tool.schema.string().describe("Optional nested folder path inside the target Garden, e.g. 'course/week-4'").optional(),
    title: tool.schema.string().describe("Note title"),
    content: tool.schema.string().describe("Note markdown content"),
    minimumProseWords: tool.schema.number().int().positive().describe("Minimum explanatory prose words required by the user or active skill; omit for ordinary notes and section guides").optional(),
    lesson: tool.schema.object({
      learningQuestion: tool.schema.string(),
      learnerRequest: tool.schema.string().optional(),
      newConcepts: tool.schema.array(tool.schema.string()),
      assumedBackground: tool.schema.array(tool.schema.string()),
      taughtLater: tool.schema.array(tool.schema.string()),
      previousLessonSlugs: tool.schema.array(tool.schema.string()),
      sourcePassages: tool.schema.array(tool.schema.object({ pageSlug: tool.schema.string(), offset: tool.schema.number().int().nonnegative().optional(), limit: tool.schema.number().int().positive().max(24000).optional() })),
    }).describe("Optional legacy lesson context. The current chat request determines teaching preparation and review; this metadata does not enable it. Only describe prior lessons or source passages that were actually read.").optional(),
    tags: tool.schema.array(tool.schema.string()).describe("Optional topic tags").default([]),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_save_note", {
      title: args.title,
      gardenId: args.gardenId,
      folder: args.folder,
      content: args.content,
      minimumProseWords: args.minimumProseWords,
      lesson: args.lesson,
      tags: args.tags,
    })
  },
})

export const list_files = tool({
  description:
    "List a bounded page of Garden files. Filter by query or folder and continue with nextOffset. Call before moving notes to find their exact paths.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    query: tool.schema.string().optional(), folder: tool.schema.string().optional(),
    offset: tool.schema.number().int().min(0).optional(), limit: tool.schema.number().int().min(1).max(100).optional(),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_list_files", args)
  },
})

export const create_folder = tool({
  description:
    "Create a folder in the user's own Garden immediately. Nested paths are created in full. Use this when the user asked for a folder or when a requested destination does not exist yet.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    folder: tool.schema.string().describe("Nested folder path to create, e.g. 'course/week-4'"),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_create_folder", { gardenId: args.gardenId, folder: args.folder })
  },
})

export const save_file = tool({
  description:
    "Save a file artifact from this chat (Word, Excel, PowerPoint, PDF, Markdown, HTML or any file) into the user's own Garden files, where the Office page lists it. Pass fileId to overwrite an existing Garden file as a new version; otherwise a new file goes into folder (default 'Office').",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    artifactId: tool.schema.string().describe("The chat artifact to save"),
    fileId: tool.schema.string().describe("Existing Garden file to replace with a new version").optional(),
    folder: tool.schema.string().describe("Folder for a new file; defaults to 'Office'").optional(),
    filename: tool.schema.string().describe("Name for a new file; defaults to the artifact's filename").optional(),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_save_file", args)
  },
})

export const move_page = tool({
  description:
    "Move one existing note into another folder of the user's own Garden immediately. The note keeps its slug and title, so existing links still resolve; only its location changes. Use an empty destination to move it to the Garden root.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    slug: tool.schema.string().describe("The note's slug, as returned by garden_list_files"),
    toFolder: tool.schema.string().describe("Destination folder path; empty string moves the note to the Garden root").default(""),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_move_page", {
      gardenId: args.gardenId,
      slug: args.slug,
      toFolder: args.toFolder,
    })
  },
})

export const rename_folder = tool({
  description:
    "Rename an existing folder in the user's own Garden immediately, keeping it in the same parent. The notes inside keep their slugs, so links still resolve.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    folder: tool.schema.string().describe("The existing folder path to rename, e.g. 'course/week-4'"),
    name: tool.schema.string().describe("The new name for that folder alone, with no slashes"),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_rename_folder", {
      gardenId: args.gardenId,
      folder: args.folder,
      name: args.name,
    })
  },
})

export const delete_folder = tool({
  description:
    "PERMANENTLY delete a folder from the user's own Garden along with every note inside it. There is no undo. Only call this when the user explicitly asked to delete this exact folder and was told what it contains.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    folder: tool.schema.string().describe("The folder path to delete, e.g. 'course/week-4'"),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_delete_folder", { gardenId: args.gardenId, folder: args.folder })
  },
})

export const create_note_proposal = tool({
  description:
    "Propose a NEW note for this garden. This does NOT publish anything — it creates a proposal the user reviews and applies through Breadboard. Cite evidence anchors.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    folder: tool.schema.string().describe("Optional nested folder path inside the target Garden").optional(),
    title: tool.schema.string().describe("Proposed note title"),
    content: tool.schema.string().describe("Proposed note markdown content"),
    rationale: tool.schema.string().describe("Why this note should exist"),
    evidenceAnchorIds: tool.schema.array(tool.schema.string()).describe("Supporting source anchor ids").default([]),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_create_note_proposal", {
      title: args.title,
      gardenId: args.gardenId,
      folder: args.folder,
      content: args.content,
      rationale: args.rationale,
      evidenceAnchorIds: args.evidenceAnchorIds,
    })
  },
})

export const propose_page_revision = tool({
  description:
    "Edit an existing Garden Markdown page after reading it. With YOLO approval the owner's change is saved immediately. Report the returned status: applied means saved, pending means awaiting review.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    pageSlug: tool.schema.string().describe("The page to revise"),
    reviewOnly: tool.schema.boolean().describe("Only set true for an explicitly requested preview or proposal.").optional(),
    patchOrReplacement: tool.schema.string().describe("Only the new Markdown for originalText, or a valid diff when originalText is omitted. Never prose edit instructions. Maximum 40,000 characters."),
    originalText: tool.schema.string().describe("Exact nonempty passage copied from garden_get_page, occurring exactly once. Only this passage is replaced; everything else is preserved. Required for replacement Markdown. For an explicitly requested full rewrite, use the complete original body. Maximum 40,000 characters.").optional(),
    rationale: tool.schema.string().describe("Why this revision is warranted"),
    evidenceAnchorIds: tool.schema.array(tool.schema.string()).describe("Supporting source anchor ids").default([]),
    affectedConcepts: tool.schema.array(tool.schema.string()).describe("Concepts touched by this revision").default([]),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_propose_page_revision", {
      pageSlug: args.pageSlug,
      gardenId: args.gardenId,
      patchOrReplacement: args.patchOrReplacement,
      originalText: args.originalText,
      reviewOnly: args.reviewOnly,
      rationale: args.rationale,
      evidenceAnchorIds: args.evidenceAnchorIds,
      affectedConcepts: args.affectedConcepts,
    })
  },
})

export const propose_visualization = tool({
  description:
    "Propose an interactive visualization for a page. Creates a proposal the user reviews and applies; nothing is published directly.",
  args: {
    gardenId: tool.schema.string().describe("Target Garden slug; omit to use the active Garden").optional(),
    pageSlug: tool.schema.string().describe("The page the visualization belongs to"),
    description: tool.schema.string().describe("What the visualization shows"),
    spec: tool.schema.record(tool.schema.string(), tool.schema.any()).describe("Structured visualization spec").default({}),
    rationale: tool.schema.string().describe("Why this visualization helps").default(""),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_propose_visualization", {
      pageSlug: args.pageSlug,
      gardenId: args.gardenId,
      description: args.description,
      spec: args.spec,
      rationale: args.rationale,
    })
  },
})

export const decide_proposals = tool({
  description: "Apply or reject existing proposals only when the user approves or rejects them. Use proposal IDs from this chat or garden_get_recent_events. This is the checked review-button action; inspect every result for conflicts.",
  args: {
    gardenId: tool.schema.string().optional(),
    proposalIds: tool.schema.array(tool.schema.number().int().min(1)).min(1).max(20),
    decision: tool.schema.enum(["apply", "reject"]),
  },
  async execute(args, ctx) {
    return callBreadboard(ctx.sessionID, "garden_decide_proposals", args)
  },
})
