import {
  thresholdFromScoreBuffer,
  thresholdScale,
  THOUGHT_TOPOLOGY_SCORING,
  buildConceptIdf,
  buildTfidfVectors,
  combinedAffinity,
  cosineSimilarity,
  embeddingCentering,
  conceptWeights,
  weightedConceptJaccard,
  vectorNorm,
  sparseCosine,
  centeredVector,
  type EmbeddingCentering,
  type ScoringDocument,
} from "../thought-topology/scoring.ts";
import { brainEdgeId } from "./brain-graph-ids.ts";
import type { BrainEdge, BrainNodeKind } from "./brain-graph-types.ts";

import { finishSteps } from "../cooperative-task.ts";

const MAX_DOCUMENTS = 600;
const MAX_DOCUMENTS_PER_GARDEN = 120;
const MAX_LINKS_PER_NODE = 2;
const MAX_LINKS_PER_GARDEN_PAIR = 12;

const CROSS_GARDEN_EVIDENCE_STOP_WORDS = new Set([
  "about",
  "actually",
  "after",
  "again",
  "against",
  "already",
  "also",
  "always",
  "another",
  "apply",
  "around",
  "assume",
  "back",
  "because",
  "become",
  "becomes",
  "before",
  "between",
  "both",
  "cases",
  "certain",
  "course",
  "could",
  "describe",
  "document",
  "each",
  "eindhoven",
  "engineering",
  "enter",
  "even",
  "first",
  "frac",
  "full",
  "fully",
  "here",
  "into",
  "just",
  "lecture",
  "learning",
  "like",
  "many",
  "measure",
  "more",
  "most",
  "much",
  "nothing",
  "only",
  "other",
  "over",
  "page",
  "question",
  "same",
  "should",
  "since",
  "side",
  "some",
  "source",
  "such",
  "technology",
  "than",
  "then",
  "there",
  "these",
  "thought",
  "those",
  "through",
  "university",
  "very",
  "will",
  "what",
  "where",
  "which",
  "while",
  "would",
]);

export interface CrossGardenDocument extends ScoringDocument {
  gardenSlug: string;
  gardenTitle: string;
  label: string;
  nodeKind: BrainNodeKind;
  embeddingModel?: string;
  wordCount: number;
}

interface CrossGardenCandidate {
  source: string;
  target: string;
  score: number;
  gardenPair: string;
  threshold: number;
}

function gardenPair(left: string, right: string): string {
  return left < right ? `${left}\u0000${right}` : `${right}\u0000${left}`;
}

function embeddingIdentity(document: CrossGardenDocument): string | null {
  const dimension = document.embedding?.length ?? 0;
  if (!dimension || !document.embeddingModel) return null;
  return `${document.embeddingModel}\u0000${dimension}`;
}

function documentRank(document: CrossGardenDocument): number {
  const kind = document.nodeKind === "concept" ? 3 : document.nodeKind === "page" ? 2 : 1;
  const concepts = document.primaryConcepts.length + document.supportingConcepts.length;
  return kind * 1_000_000 + concepts * 10_000 + Math.min(document.wordCount, 9_999);
}

export function topCrossGardenDocuments(group: CrossGardenDocument[]): CrossGardenDocument[] {
  return group.sort(
    (left, right) => documentRank(right) - documentRank(left) || left.id.localeCompare(right.id),
  ).slice(0, MAX_DOCUMENTS_PER_GARDEN);
}

/** Keep the cross-Garden pass bounded without letting one large Garden use the
 * whole budget. Round-robin selection preserves representation from every
 * authorized Garden, while each Garden contributes its most useful pages first. */
function boundedDocuments(documents: readonly CrossGardenDocument[]): CrossGardenDocument[] {
  const groups = new Map<string, CrossGardenDocument[]>();
  for (const document of documents) {
    const group = groups.get(document.gardenSlug) ?? [];
    group.push(document);
    groups.set(document.gardenSlug, group);
  }
  const orderedGroups = [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, group]) => topCrossGardenDocuments(group));
  const selected: CrossGardenDocument[] = [];
  for (let index = 0; selected.length < MAX_DOCUMENTS; index += 1) {
    let added = false;
    for (const group of orderedGroups) {
      const document = group[index];
      if (!document) continue;
      selected.push(document);
      added = true;
      if (selected.length >= MAX_DOCUMENTS) break;
    }
    if (!added) break;
  }
  return selected;
}

function gardenCentering(
  documents: readonly CrossGardenDocument[],
): Map<string, EmbeddingCentering> {
  const groups = new Map<string, CrossGardenDocument[]>();
  for (const document of documents) {
    const identity = embeddingIdentity(document);
    if (!identity) continue;
    const key = `${document.gardenSlug}\u0000${identity}`;
    const group = groups.get(key) ?? [];
    group.push(document);
    groups.set(key, group);
  }
  const output = new Map<string, EmbeddingCentering>();
  for (const [key, group] of groups) {
    const centering = embeddingCentering(group);
    // With three or fewer documents the mean makes every vector cancel its
    // peers. Such tiny Gardens use concept/lexical evidence until they grow.
    if (centering.strength > 0) output.set(key, centering);
  }
  return output;
}

function centeredEmbedding(
  document: CrossGardenDocument,
  centers: ReadonlyMap<string, EmbeddingCentering>,
): number[] | null {
  const identity = embeddingIdentity(document);
  if (!identity || !document.embedding) return null;
  const centering = centers.get(`${document.gardenSlug}\u0000${identity}`);
  return centering ? centeredVector(document.embedding, centering) : null;
}

function hasConcepts(document: CrossGardenDocument): boolean {
  return document.primaryConcepts.length + document.supportingConcepts.length > 0;
}

function sharedConcepts(left: CrossGardenDocument, right: CrossGardenDocument): string[] {
  const rightConcepts = new Set([...right.primaryConcepts, ...right.supportingConcepts]);
  return [...new Set([...left.primaryConcepts, ...left.supportingConcepts])]
    .filter((concept) => rightConcepts.has(concept))
    .sort()
    .slice(0, 4);
}

function sharedTerms(
  left: CrossGardenDocument,
  right: CrossGardenDocument,
  lexicalVectors: ReadonlyMap<string, ReadonlyMap<string, number>>,
): string[] {
  const leftVector = lexicalVectors.get(left.id) ?? new Map();
  const rightVector = lexicalVectors.get(right.id) ?? new Map();
  return [...leftVector.keys()]
    .filter(
      (term) =>
        rightVector.has(term) &&
        term.length >= 5 &&
        !term.includes("'") &&
        !CROSS_GARDEN_EVIDENCE_STOP_WORDS.has(term),
    )
    .sort(
      (leftTerm, rightTerm) =>
        Math.min(rightVector.get(rightTerm) ?? 0, leftVector.get(rightTerm) ?? 0) -
          Math.min(rightVector.get(leftTerm) ?? 0, leftVector.get(leftTerm) ?? 0) ||
        leftTerm.localeCompare(rightTerm),
    )
    .slice(0, 4);
}

/** Longest shared title phrase, keeping terminology such as “channel-length
 * modulation” together. Exclude numbering, boilerplate and filename suffixes. */
function sharedTitlePhrase(a: string, b: string): string | undefined {
  const tokens = (s: string) => s.toLocaleLowerCase().match(/[\p{L}][\p{L}\p{N}-]*/gu) ?? [];
  const left = tokens(a), right = " " + tokens(b).join(" ") + " ";
  const filler = new Set(["of","and","in","the","for","with","to","from","chapter","lecture","slides","recording","introduction","edition","pdf","part","transcript"]);
  for (let n = Math.min(6,left.length); n >= 2; n--) {
    for (let i = 0; i <= left.length-n; i++) {
      const part = left.slice(i,i+n);
      if (filler.has(part[0]) || filler.has(part[n-1])) continue;
      if (part.filter(w => !filler.has(w) && !CROSS_GARDEN_EVIDENCE_STOP_WORDS.has(w)).length < 2) continue;
      const phrase = part.join(" ");
      if (right.includes(" " + phrase + " ")) return phrase;
    }
  }
}

function explanation(
  left: CrossGardenDocument,
  right: CrossGardenDocument,
  lexicalVectors: ReadonlyMap<string, ReadonlyMap<string, number>>,
): {
  text: string;
  evidence: string[];
} {
  const concepts = sharedConcepts(left, right);
  const terms = sharedTerms(left, right, lexicalVectors);
  const names = new Intl.ListFormat("en", { style: "long", type: "conjunction" });
  const termsOnly = terms.filter(term => !concepts.some(concept => concept.toLowerCase() === term.toLowerCase()));
  const phrase = sharedTitlePhrase(left.label,right.label);
  const text = phrase ? "Both pages discuss " + phrase + "." : concepts.length
    ? "Both pages cover " + names.format(concepts.slice(0, 3)) + "."
    : termsOnly.length
      ? "Both pages use " + names.format(termsOnly.slice(0, 3).map(term => "“" + term + "”")) + "."
      : "Their passages discuss similar ideas, even though they use different words.";
  return {
    text,
    evidence: [
      `Cross-Garden match: ${left.gardenTitle} ↔ ${right.gardenTitle}`,
      ...concepts.map((concept) => `Shared concept: ${concept}`),
      ...terms.map((term) => `Shared term: ${term}`),
    ].slice(0, 6),
  };
}

/**
 * Infer sparse links between pages in different authorized Gardens.
 *
 * Each Garden is centred independently before vectors are compared. That
 * removes its broad course-level vocabulary and lets the shared subtopic
 * survive—for example, an electromagnetics lecture on polarization can match
 * an optics page without treating every page from both courses as equivalent.
 */
export function buildCrossGardenEdges(input: readonly CrossGardenDocument[]): BrainEdge[] {
  return finishSteps(crossGardenEdgeSteps(input));
}

export function* crossGardenEdgeSteps(
  input: readonly CrossGardenDocument[],
): Generator<void, BrainEdge[]> {
  const documents = boundedDocuments(input);
  const byGarden = new Map<string, number[]>();
  documents.forEach((document, index) => {
    const group = byGarden.get(document.gardenSlug);
    if (group) group.push(index);
    else byGarden.set(document.gardenSlug, [index]);
  });
  if (byGarden.size < 2) return [];

  const byId = new Map(documents.map(document => [document.id, document]));
  const centers = gardenCentering(documents);
  const conceptIdf = buildConceptIdf(documents);
  const lexicalVectors = buildTfidfVectors(documents);
  const prepared = documents.map(document => {
    const lexical = lexicalVectors.get(document.id)!;
    const embedding = centeredEmbedding(document, centers);
    return {
      embedding,
      embeddingNorm: embedding ? vectorNorm(embedding) : 0,
      model: embeddingIdentity(document),
      concepts: conceptWeights(document),
      hasConcepts: hasConcepts(document),
      lexical,
      lexicalNorm: vectorNorm(lexical.values()),
    };
  });

  // One pair of Gardens supplies one threshold. Keep its scalar scores in
  // document order so only links that pass the threshold need an object.
  const groups = [...byGarden];
  const smallPairThreshold = thresholdScale(1).smallGardenFallback;
  const eligible: CrossGardenCandidate[] = [];
  for (let a = 0; a < groups.length; a++) {
    const [slug, group] = groups[a];
    for (let b = a + 1; b < groups.length; b++) {
      const [otherSlug, other] = groups[b];
      const scores = new Float64Array(group.length * other.length);
      let index = 0;
      for (const i of group) {
        yield;
        for (const j of other) {
          // Keep the original round-robin orientation for equal-score ties.
          const left = prepared[Math.min(i, j)];
          const right = prepared[Math.max(i, j)];
          const comparable = !!(left.embedding && right.embedding && left.model === right.model);
          scores[index++] = combinedAffinity({
            embedding: comparable ? cosineSimilarity(left.embedding!, right.embedding!, left.embeddingNorm * right.embeddingNorm) : 0,
            concept: weightedConceptJaccard(left.concepts, right.concepts, conceptIdf),
            lexical: sparseCosine(left.lexical, right.lexical, left.lexicalNorm, right.lexicalNorm),
          }, comparable, left.hasConcepts && right.hasConcepts);
        }
      }
      const threshold = scores.length < THOUGHT_TOPOLOGY_SCORING.threshold.minimumDistributionSize
        ? smallPairThreshold
        : thresholdFromScoreBuffer(scores.slice(), 1);
      const pair = gardenPair(slug, otherSlug);
      index = 0;
      for (const i of group) {
        for (const j of other) {
          const score = scores[index++];
          if (score >= threshold) eligible.push({
            source: documents[Math.min(i, j)].id,
            target: documents[Math.max(i, j)].id,
            gardenPair: pair,
            score,
            threshold,
          });
        }
      }
    }
  }

  eligible.sort(
    (left, right) =>
      right.score - right.threshold - (left.score - left.threshold) ||
      right.score - left.score ||
      left.source.localeCompare(right.source) ||
      left.target.localeCompare(right.target),
  );
  const degrees = new Map<string, number>();
  const gardenPairCounts = new Map<string, number>();
  const selected: CrossGardenCandidate[] = [];
  for (const candidate of eligible) {
    if ((degrees.get(candidate.source) ?? 0) >= MAX_LINKS_PER_NODE) continue;
    if ((degrees.get(candidate.target) ?? 0) >= MAX_LINKS_PER_NODE) continue;
    if ((gardenPairCounts.get(candidate.gardenPair) ?? 0) >= MAX_LINKS_PER_GARDEN_PAIR) continue;
    selected.push(candidate);
    degrees.set(candidate.source, (degrees.get(candidate.source) ?? 0) + 1);
    degrees.set(candidate.target, (degrees.get(candidate.target) ?? 0) + 1);
    gardenPairCounts.set(
      candidate.gardenPair,
      (gardenPairCounts.get(candidate.gardenPair) ?? 0) + 1,
    );
  }

  return selected.flatMap((candidate) => {
    const left = byId.get(candidate.source);
    const right = byId.get(candidate.target);
    if (!left || !right) return [];
    const [sourcePage, targetPage] = left.id < right.id ? [left, right] : [right, left];
    const detail = explanation(sourcePage, targetPage, lexicalVectors);
    const source = sourcePage.id;
    const target = targetPage.id;
    return [{
      id: brainEdgeId(source, target, "related_to", "thought-topology"),
      source,
      target,
      relation: "related_to" as const,
      origin: "thought-topology" as const,
      explicit: false,
      confidence: candidate.score,
      weight: candidate.score,
      threshold: candidate.threshold,
      semanticRelation: "cross-garden-related",
      direction: "undirected",
      explanation: detail.text,
      evidence: detail.evidence,
    }];
  });
}
