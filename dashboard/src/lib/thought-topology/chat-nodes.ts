// The viewer's own Garden chats as nodes of the Thought Topology map.
//
// A chat links to the pages its answers cited, and to the pages its turns are
// closest to, scored like page-to-page links (centred cosine against the page
// and chapter vectors the map was built from). Each question-and-answer turn
// has its own vector: on EC 2 a turn's own vector ranked the page that turn
// cited first 13 times in 88, the whole chat's vector 4. Turn vectors are
// stored when an answer completes, so a map load never embeds.
//
// Chat nodes are added to one viewer's API response only: the topology
// artifact is published through Quartz, so chat text never reaches it.

import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import db from "../db.ts";
import { finishSteps } from "../cooperative-task.ts";
import { embedTexts, embeddingSettings } from "../embeddings.ts";
import { citedNotes } from "../hermes/chat-cocitation.ts";
import { centeredVector, embeddingCentering, stableHashText } from "./scoring.ts";
import { readThoughtTopologyCacheForMap, TOPOLOGY_CACHE_REL_PATH } from "./storage.ts";
import type { ThoughtTopology, TopologyEdge, TopologyNode } from "./types.ts";

export const CHATS_FOLDER_ID = "folder:$chats";
/** Turn-to-page centred cosine needed for a line. Measured on EC 2: vague
 * turns reach ~0.35-0.40, real topical matches sit at 0.45-0.70. */
export const CHAT_LINK_FLOOR = 0.45;
const SEMANTIC_LINKS_PER_CHAT = 3;
const CITED_LINKS_PER_CHAT = 6;
const TURNS_PER_CHAT = 32;
const TURN_TEXT_CHARS = 1800;
const QUESTION_CHARS = 600;
const EMBED_BATCH = 16;

export interface ChatTurn {
  /** conversation_messages.id of the question; the vector's key. */
  messageId: number;
  askedAt?: number;
  /** client_message_id of the turn's last answer, for opening the chat there. */
  answerId: string | null;
  question: string;
  text: string;
  cited: string[];
}

export interface GardenChat {
  id: number;
  title: string;
  turns: ChatTurn[];
  activityTimes?: number[];
}

export interface ChatPageVector {
  nodeId: string;
  embedding: number[];
  sections?: Array<{ label: string; embedding: number[] | null }>;
}

const flat = (value: string) => value.replace(/\s+/g, " ").trim();

function chatTurns(conversationId: number, title: string, gardenSlug: string) {
  const since = Date.now() - 7 * 86400000;
  const activityTimes: number[] = [];
  const activity = db.prepare(`SELECT created_at FROM conversation_messages
    WHERE conversation_id = ? AND role = 'user' AND julianday(created_at) >= julianday(?)
    ORDER BY order_index`).pluck().iterate(conversationId, new Date(since).toISOString()) as Iterable<string>;
  const timestamp = (value: string) => Date.parse(value.includes("T") ? value : value.replace(" ", "T") + "Z");
  for (const createdAt of activity) {
    const at = timestamp(createdAt);
    if (!Number.isFinite(at)) continue;
    const last = activityTimes.at(-1);
    if (last == null || at - last >= 30 * 60_000) activityTimes.push(at);
    else activityTimes[activityTimes.length - 1] = Math.max(last, at);
  }

  // Read backwards on the conversation/order index. Old transcripts can be
  // hundreds of MB; only the newest completed turns contribute to this map.
  const rows = db.prepare(`SELECT id, role, content, created_at AS createdAt, client_message_id AS clientId
    FROM conversation_messages WHERE conversation_id = ? ORDER BY order_index DESC`).iterate(conversationId) as
    Iterable<{ id: number; role: string; content: string | null; createdAt: string; clientId: string | null }>;
  const turns: ChatTurn[] = [];
  let answer = "";
  let answerId: string | null = null;
  let citations: string[][] = [];
  for (const row of rows) {
    const content = row.content ?? "";
    if (row.role === "assistant") {
      const part = flat(content.replace(/\]\([^)]*\)/g, "]")).slice(0, TURN_TEXT_CHARS);
      if (part) answer = (part + " " + answer).slice(0, TURN_TEXT_CHARS);
      const cited = citedNotes(content, gardenSlug);
      if (cited.length) citations.push(cited);
      if (!answerId && row.clientId) answerId = row.clientId;
    } else if (row.role === "user") {
      const question = flat(content);
      if (!question) continue;
      if (answer) {
        const at = timestamp(row.createdAt);
        turns.push({ messageId: row.id, askedAt: Number.isFinite(at) ? at : undefined, answerId, question,
          cited: [...new Set(citations.reverse().flat())],
          text: `${title}. ${question.slice(0, QUESTION_CHARS)}. ${answer.trim()}`.slice(0, TURN_TEXT_CHARS) });
        if (turns.length === TURNS_PER_CHAT) break;
      }
      answer = "";
      answerId = null;
      citations = [];
    }
  }
  return { turns: turns.reverse(), activityTimes };
}

/** The viewer's kept (non-temporary) chats in one Garden, turn by turn. */
export function readGardenChats(userId: number, clusterId: number, gardenSlug: string): GardenChat[] {
  return readChatRows(chatMarker(userId, clusterId), gardenSlug);
}

type ChatRevision = [id: number, conversationId: number, title: string | null, revision: number];

function readChatRows(rows: ChatRevision[], gardenSlug: string): GardenChat[] {
  return rows.flatMap(([id, conversationId, label]) => {
    const savedTitle = flat(label ?? "");
    const firstQuestion = !savedTitle && (db.prepare(
      "SELECT content FROM conversation_messages WHERE conversation_id = ? AND role = 'user' ORDER BY order_index LIMIT 1",
    ).get(conversationId) as { content: string | null } | undefined)?.content;
    const title = savedTitle || flat(firstQuestion || "").slice(0, 80);
    const { turns, activityTimes } = chatTurns(conversationId, title, gardenSlug);
    return turns.length ? [{ id, title, turns, activityTimes }] : [];
  });
}

// --- Scoring -----------------------------------------------------------------

type Unit = { nodeId: string; label: string | null; vector: Float32Array };

function unit(values: readonly number[]): Float32Array {
  let norm = 0;
  for (const value of values) norm += value * value;
  const scale = norm > 0 ? 1 / Math.sqrt(norm) : 0;
  const result = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) result[i] = values[i] * scale;
  return result;
}

type TurnVector = readonly number[] | Float32Array;

/** Centred unit vectors of every page and chapter, so a turn scores with dot products. */
export function preparePages(pages: readonly ChatPageVector[]): { units: Unit[]; center: (vector: TurnVector) => Float32Array } {
  const centering = embeddingCentering(pages);
  const center = (vector: TurnVector) => unit(centeredVector(vector, centering));
  const units: Unit[] = [];
  for (const page of pages) {
    units.push({ nodeId: page.nodeId, label: null, vector: center(page.embedding) });
    for (const section of page.sections ?? []) {
      if (section.embedding?.length) units.push({ nodeId: page.nodeId, label: section.label, vector: center(section.embedding) });
    }
  }
  return { units, center };
}

function dot(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) return 0;
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) sum += left[index] * right[index];
  return sum;
}

/** "In "<title>" you asked "<q1>", then "<q2>"." Questions are added until
 * the sentence says something: the map hides summaries under 40 characters,
 * and a first question is often a terse "why did we use the derivative". */
export function chatSummary(chat: Pick<GardenChat, "title" | "turns">): string {
  const asked: string[] = [];
  for (const turn of chat.turns) {
    asked.push(`"${turn.question.length > 120 ? `${turn.question.slice(0, 119)}…` : turn.question}"`);
    if (asked.join(", then ").length >= 60) break;
  }
  return `In "${chat.title}" you asked ${asked.join(", then ")}.`.slice(0, 320);
}

/** Pure: chat nodes and their links, added to a copy of the topology. */
export function addChatNodes(
  topology: ThoughtTopology,
  chats: readonly GardenChat[],
  turnVectors: ReadonlyMap<number, TurnVector>,
  pages: ReturnType<typeof preparePages> | null,
): ThoughtTopology {
  if (chats.length === 0) return topology;
  const root = topology.folders.find((folder) => folder.depth === 0);
  if (!root) return topology;
  const byPath = new Map(topology.nodes.map((node) => [node.relPath.replace(/\.md$/i, "").toLocaleLowerCase(), node]));
  const byId = new Map(topology.nodes.map((node) => [node.id, node]));
  const floor = Math.max(CHAT_LINK_FLOOR, topology.build.threshold || 0);
  const nodes: TopologyNode[] = [];
  const edges: TopologyEdge[] = [];

  for (const chat of chats) {
    const id = `chat:${chat.id}`;
    const links: Array<{ page: TopologyNode; origin: "authored" | "inferred"; score: number; turn: ChatTurn; section: string | null }> = [];
    const linked = new Set<string>();
    for (const turn of chat.turns) {
      for (const note of turn.cited) {
        const page = byPath.get(note);
        if (page && !linked.has(page.id) && links.length < CITED_LINKS_PER_CHAT) {
          linked.add(page.id);
          links.push({ page, origin: "authored", score: 1, turn, section: null });
        }
      }
    }
    if (pages) {
      // Each page keeps the turn (and chapter) that came closest to it.
      const best = new Map<string, { score: number; turn: ChatTurn; section: string | null }>();
      for (const turn of chat.turns) {
        const vector = turnVectors.get(turn.messageId);
        if (!vector?.length) continue;
        const centred = pages.center(vector);
        for (const candidate of pages.units) {
          if (linked.has(candidate.nodeId)) continue;
          const score = dot(centred, candidate.vector);
          if (score >= floor && score > (best.get(candidate.nodeId)?.score ?? -1)) {
            best.set(candidate.nodeId, { score, turn, section: candidate.label });
          }
        }
      }
      [...best.entries()]
        .filter(([nodeId]) => byId.has(nodeId))
        .sort((left, right) => right[1].score - left[1].score)
        .slice(0, SEMANTIC_LINKS_PER_CHAT)
        .forEach(([nodeId, match]) => links.push({ page: byId.get(nodeId)!, origin: "inferred", ...match }));
    }

    for (const link of links) {
      const asked = link.turn.question.length > 140 ? `${link.turn.question.slice(0, 139)}…` : link.turn.question;
      edges.push({
        id: `edge:${id}:${link.page.id}`,
        source: id,
        target: link.page.id,
        origin: link.origin,
        changedAt: link.turn.askedAt,
        score: link.score,
        threshold: floor,
        components: { embedding: link.origin === "inferred" ? link.score : 0, concept: 0, lexical: 0 },
        relationType: "related",
        direction: "undirected",
        explanation: {
          state: "ready",
          // Load-bearing wording: pastQuestionLinks() in hermes/cross-garden-retrieval.ts
          // parses the question back out with /^You asked "(.*)"(?: and the answer cited |; )/.
          text: link.origin === "authored"
            ? `You asked "${asked}" and the answer cited ${link.page.title}.`
            : `You asked "${asked}"; ${link.page.title}${link.section ? ` (${link.section})` : ""} is the closest page.`,
        },
        evidence: [
          { kind: "authored", label: link.origin === "authored" ? "Cited in this chat" : "Close to a question in this chat" },
          ...(link.section ? [{ kind: "heading" as const, label: link.section }] : []),
        ],
        pairHash: `${id}:${link.page.id}`,
        visual: { width: 1, opacity: 1, distance: 1, strength: link.score },
      });
    }
    // A click opens the chat at the answer behind its strongest link.
    const strongest = links.reduce<(typeof links)[number] | null>((top, link) => (!top || link.score > top.score ? link : top), null);
    const answerId = strongest?.turn.answerId;
    nodes.push({
      id,
      slug: answerId ? `${id}#${answerId}` : id,
      relPath: `Chats/${chat.title}`,
      folderId: CHATS_FOLDER_ID,
      title: chat.title,
      kind: "chat",
      activityTimes: chat.activityTimes,
      knowledgeType: "chat",
      contentHash: stableHashText(...chat.turns.map((turn) => turn.text)),
      summary: { state: "ready", text: chatSummary(chat) },
      primaryConcepts: [],
      supportingConcepts: [],
      claimIds: [],
      wordCount: chat.turns.reduce((sum, turn) => sum + turn.text.split(" ").length, 0),
    });
  }

  return appendChatNodes(topology, nodes, edges);
}

function appendChatNodes(topology: ThoughtTopology, nodes: TopologyNode[], edges: TopologyEdge[]): ThoughtTopology {
  const root = topology.folders.find((folder) => folder.depth === 0);
  if (!nodes.length || !root) return topology;
  return {
    ...topology,
    folders: [...topology.folders, {
      id: CHATS_FOLDER_ID,
      path: "Chats",
      parentId: root.id,
      title: "Chats",
      depth: 1,
      nodeCount: nodes.length,
      summary: { state: "ready", text: "Your conversations in this Garden, each beside the pages it cited or asked about. Only you see them." },
    }],
    nodes: [...topology.nodes, ...nodes],
    edges: [...topology.edges, ...edges],
  };
}

// --- Stored turn vectors -------------------------------------------------------

function readTurnVectors(turns: readonly ChatTurn[], model: string): Map<number, Float32Array> {
  const vectors = new Map<number, Float32Array>();
  const select = db.prepare("SELECT text_hash AS hash, vector FROM thought_topology_chat_turn_vectors WHERE message_id = ? AND model = ?");
  for (const turn of turns) {
    const row = select.get(turn.messageId, model) as { hash: string; vector: Buffer } | undefined;
    if (row && row.hash === stableHashText(turn.text)) {
      const { vector } = row;
      const data = vector.byteOffset % 4 === 0 ? vector : Uint8Array.from(vector);
      vectors.set(turn.messageId, new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4));
    }
  }
  return vectors;
}

/** Embeds and stores the turns whose stored vector is missing or out of date. */
export async function embedChatTurns(turns: readonly ChatTurn[]): Promise<number> {
  const settings = embeddingSettings();
  if (!settings.model) return 0;
  // The writer only needs the freshness marker. Avoid materializing all
  // stored vectors a second time for the duration of a background pass.
  const stored = db.prepare("SELECT text_hash FROM thought_topology_chat_turn_vectors WHERE message_id = ? AND model = ?").pluck();
  const missing = turns.filter((turn) => stored.get(turn.messageId, settings.model) !== stableHashText(turn.text));
  const save = db.prepare(
    `INSERT INTO thought_topology_chat_turn_vectors (message_id, text_hash, model, vector) VALUES (?, ?, ?, ?)
     ON CONFLICT(message_id) DO UPDATE SET text_hash = excluded.text_hash, model = excluded.model, vector = excluded.vector`,
  );
  const persist = db.transaction((batch: ChatTurn[], model: string, vectors: number[][]) => {
    batch.forEach((turn, offset) => {
      // The message may have been deleted while this batch embedded.
      try {
        save.run(turn.messageId, stableHashText(turn.text), model, Buffer.from(Float32Array.from(vectors[offset]).buffer));
      } catch {}
    });
  });
  for (let index = 0; index < missing.length; index += EMBED_BATCH) {
    const batch = missing.slice(index, index + EMBED_BATCH);
    const { vectors, model } = await embedTexts(batch.map((turn) => turn.text), settings, { timeoutMs: 120_000 });
    persist(batch, model, vectors);
  }
  return missing.length;
}

// Separate Next routes can load this module more than once for the same
// database. They must not send the same Garden to the model concurrently.
const processCaches = globalThis as typeof globalThis & {
  __breadboardChatBackfills?: WeakMap<typeof db, Map<string, Promise<unknown>>>;
};
const byDatabase = (processCaches.__breadboardChatBackfills ??= new WeakMap());
const backfills = byDatabase.get(db) ?? new Map<string, Promise<unknown>>();
byDatabase.set(db, backfills);

/** One background embedding pass per key at a time; failures are logged, never thrown. */
function inBackground(key: string, work: () => Promise<unknown>): void {
  if (backfills.has(key)) return;
  const job = work()
    .catch((error) => console.warn(`[topology-chats] embedding skipped: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => backfills.delete(key));
  backfills.set(key, job);
}

/** Called when an answer completes: embeds that Garden chat's new or changed turns. */
export function embedGardenChatAfterAnswer(conversationId: number): void {
  try {
    const chat = db.prepare(
      `SELECT cs.title, cl.slug FROM chat_sessions cs
         JOIN clusters cl ON cl.id = cs.cluster_id
         JOIN conversations c ON c.id = cs.conversation_id
        WHERE cs.conversation_id = ? AND COALESCE(c.temporary, 0) = 0 LIMIT 1`,
    ).get(conversationId) as { title: string | null; slug: string } | undefined;
    if (!chat) return;
    const { turns } = chatTurns(conversationId, flat(chat.title ?? ""), chat.slug);
    inBackground(`conversation:${conversationId}`, () => embedChatTurns(turns));
  } catch (error) {
    console.warn(`[topology-chats] could not queue embedding: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Waits for this module's background embedding (tests and scripts). */
export async function settleChatEmbedding(): Promise<void> {
  while (backfills.size) await Promise.all([...backfills.values()]);
}

// --- The route's entry point -------------------------------------------------------

/** Read the same visible chat set as readGardenChats, including its order. */
function chatMarker(userId: number, clusterId: number) {
  return db.prepare(
    `SELECT cs.id, cs.conversation_id, cs.title, cs.topology_revision
       FROM chat_sessions cs
       JOIN conversations c ON c.id = cs.conversation_id
      WHERE cs.cluster_id = ? AND cs.user_id = ? AND COALESCE(c.temporary, 0) = 0
      ORDER BY cs.updated_at DESC, cs.id DESC LIMIT 400`,
  ).raw().all(clusterId, userId) as ChatRevision[];
}

const pageCache = new Map<string, { mtimeMs: number; model: string; prepared: ReturnType<typeof preparePages> }>();
interface ChatMapEntry {
  revision: ChatRevision;
  node?: TopologyNode;
  edges: TopologyEdge[];
  missing: boolean;
}

// Keep only the rendered records. A completed embedding batch advances
// the revisions of the affected chats, often just one of several hundred.
// The text, turn vectors and page scoring matrix never enter this cache.
const viewerCache = new Map<string, { source: string; signature: string; entries: Map<number, ChatMapEntry> }>();

function remember<T>(entries: Map<string, T>, key: string, value: T, limit: number) {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > limit) entries.delete(entries.keys().next().value!);
}

function preparedPages(gardenDir: string, loadCache = readThoughtTopologyCacheForMap): { mtimeMs: number; model: string; prepared: ReturnType<typeof preparePages> } | null {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(path.join(gardenDir, TOPOLOGY_CACHE_REL_PATH)).mtimeMs;
  } catch {
    return null;
  }
  const cached = pageCache.get(gardenDir);
  if (cached?.mtimeMs === mtimeMs) return cached;
  const cache = loadCache(gardenDir);
  if (!cache) return null;
  const records = Object.values(cache.nodes).filter((node) => node.embedding?.length);
  if (!records.length) return null;
  const entry = {
    mtimeMs,
    model: records[0].embeddingModel,
    prepared: preparePages(records.map((node) => ({ nodeId: node.id, embedding: node.embedding!, sections: node.sections }))),
  };
  remember(pageCache, gardenDir, entry, 8);
  return entry;
}

/**
 * The topology with the viewer's chats added. Never throws and never embeds on
 * the request: turns without a stored vector (chats from before this existed)
 * are embedded in the background and gain their lines on a later load.
 */
export function withViewerChats(
  topology: ThoughtTopology,
  input: { userId: number | null; clusterId: number; gardenSlug: string; gardenDir: string; loadCache?: typeof readThoughtTopologyCacheForMap },
): ThoughtTopology {
  if (!Number.isInteger(input.userId)) return topology;
  try {
    // Reading every message and scoring every turn costs ~1.3 s on EC 2's 71
    // chats; nothing changes between loads unless a message, a stored vector
    // or the map does, which this one aggregate query notices.
    const key = `${input.userId}:${input.clusterId}`;
    const marker = chatMarker(input.userId!, input.clusterId);
    if (!marker.length) {
      viewerCache.delete(key);
      return topology;
    }
    const pages = topology.build.retrievalMode === "semantic-vector" ? preparedPages(input.gardenDir, input.loadCache) : null;
    const source = JSON.stringify([input.gardenDir, input.gardenSlug, topology.sourceRevision, topology.build.generatedAt,
      topology.build.retrievalMode, topology.build.threshold, pages?.mtimeMs, pages?.model]);
    const cached = viewerCache.get(key);
    const signature = JSON.stringify(marker);
    const prior = cached?.source === source ? cached.entries : undefined;
    const entries = new Map<number, ChatMapEntry>();
    const changed: ChatRevision[] = [];
    const backfillKey = `garden:${key}`;
    const filling = backfills.has(backfillKey);
    const since = Date.now() - 7 * 86400000;
    for (const row of marker) {
      const [id, conversation, title, revision] = row;
      const old = prior?.get(id);
      if (old && old.revision[1] === conversation && old.revision[2] === title &&
          old.revision[3] === revision && (!old.missing || filling || cached?.signature === signature) &&
          (old.node?.activityTimes?.[0] ?? Infinity) >= since) {
        entries.set(id, old);
      } else {
        changed.push(row);
        entries.set(id, { revision: row, edges: [], missing: false });
      }
    }
    if (changed.length) {
      const chats = readChatRows(changed, input.gardenSlug);
      const turns = chats.flatMap((chat) => chat.turns);
      const vectors = pages ? readTurnVectors(turns, pages.model) : new Map<number, Float32Array>();
      const canFill = pages && vectors.size < turns.length && embeddingSettings().model === pages.model;
      if (canFill && !filling) {
        const missing = turns.filter((turn) => !vectors.has(turn.messageId));
        inBackground(backfillKey, () => embedChatTurns(missing));
      }
      const result = addChatNodes(topology, chats, vectors, pages?.prepared ?? null);
      const bySource = new Map<string, ChatMapEntry>();
      for (const [index, chat] of chats.entries()) {
        const entry = entries.get(chat.id)!;
        const node = result.nodes[topology.nodes.length + index];
        if (!node) continue;
        entry.node = node;
        entry.missing = !!canFill && chat.turns.some((turn) => !vectors.has(turn.messageId));
        bySource.set(node.id, entry);
      }
      for (const edge of result.edges.slice(topology.edges.length)) bySource.get(edge.source)?.edges.push(edge);
    }
    remember(viewerCache, key, { source, signature, entries }, 24);
    const nodes: TopologyNode[] = [];
    const edges: TopologyEdge[] = [];
    for (const entry of entries.values()) {
      if (entry.node) nodes.push(entry.node);
      edges.push(...entry.edges);
    }
    return appendChatNodes(topology, nodes, edges);
  } catch (error) {
    console.warn(`[topology-chats] skipped for ${input.gardenSlug}: ${error instanceof Error ? error.message : String(error)}`);
    return topology;
  }
}

// --- Chats across Gardens -----------------------------------------------------

/** Closest pages of other Gardens one chat may link to. */
const CROSS_GARDEN_LINKS_PER_CHAT = 2;

export interface CrossGardenChatLink {
  chatId: number;
  fromSlug: string;
  toSlug: string;
  /** Topology node id of the page in the other Garden. */
  pageId: string;
  score: number;
  question: string;
}

const crossGardenCache = new Map<string, { signature: string; links: CrossGardenChatLink[] }>();

/**
 * Lines from the viewer's chats to the closest pages of their other Gardens, so
 * a question asked in one Garden reaches the page that answers it in another.
 * Scored as inside a Garden — each turn's stored vector, centred with the
 * target Garden's own centering, against the same 0.45 floor — but against
 * whole pages only (no chapters), which keeps the scan to turns × pages.
 * Recomputed only when a Garden's chats or a target's page vectors change.
 * Never embeds and never throws.
 */
export function crossGardenChatLinks(
  userId: number,
  gardens: ReadonlyArray<{ clusterId: number; slug: string; gardenDir: string }>,
): CrossGardenChatLink[] {
  return finishSteps(crossGardenChatSteps(userId, gardens));
}

export function* crossGardenChatSteps(
  userId: number,
  gardens: ReadonlyArray<{ clusterId: number; slug: string; gardenDir: string }>,
): Generator<void, CrossGardenChatLink[]> {
  if (gardens.length < 2) return [];
  try {
    const targets = gardens.flatMap((garden) => {
      const pages = preparedPages(garden.gardenDir);
      if (!pages) return [];
      const units = pages.prepared.units.filter((unit) => unit.label === null);
      return units.length ? [{ slug: garden.slug, pages, units }] : [];
    });
    if (!targets.length) return [];
    const targetSignature = JSON.stringify(targets.map((target) => [target.slug, target.pages.mtimeMs]));
    const links: CrossGardenChatLink[] = [];
    for (const source of gardens) {
      yield;
      if (targets.length === 1 && targets[0].slug === source.slug) continue;
      const key = `${userId}:${source.clusterId}`;
      const signature = JSON.stringify([chatMarker(userId, source.clusterId), targetSignature]);
      const cached = crossGardenCache.get(key);
      if (cached?.signature === signature) {
        links.push(...cached.links);
        continue;
      }
      const found: CrossGardenChatLink[] = [];
      for (const chat of readGardenChats(userId, source.clusterId, source.slug)) {
        const vectorsByModel = new Map<string, Map<number, Float32Array>>();
        const best = new Map<string, CrossGardenChatLink>();
        for (const target of targets) {
          if (target.slug === source.slug) continue;
          let vectors = vectorsByModel.get(target.pages.model);
          if (!vectors) {
            vectors = readTurnVectors(chat.turns, target.pages.model);
            vectorsByModel.set(target.pages.model, vectors);
          }
          for (const turn of chat.turns) {
            yield;
            const vector = vectors.get(turn.messageId);
            if (!vector?.length) continue;
            const centred = target.pages.prepared.center(vector);
            for (const unit of target.units) {
              const score = dot(centred, unit.vector);
              const pageKey = `${target.slug}\0${unit.nodeId}`;
              if (score >= CHAT_LINK_FLOOR && score > (best.get(pageKey)?.score ?? -1)) {
                best.set(pageKey, {
                  chatId: chat.id,
                  fromSlug: source.slug,
                  toSlug: target.slug,
                  pageId: unit.nodeId,
                  score,
                  question: turn.question,
                });
              }
            }
          }
        }
        found.push(
          ...[...best.values()].sort((left, right) => right.score - left.score).slice(0, CROSS_GARDEN_LINKS_PER_CHAT),
        );
      }
      remember(crossGardenCache, key, { signature, links: found }, 24);
      links.push(...found);
    }
    return links;
  } catch (error) {
    console.warn(`[topology-chats] cross-Garden links skipped: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}
