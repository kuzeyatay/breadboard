// Chat reads exact source text: smaller attachments inline, larger documents in lossless chunks.
import fs from "node:fs";
import path from "node:path";
import type { ChatAttachment } from "../chat-attachments.ts";
import { INLINE_DOCUMENT_CHARACTERS, INLINE_READER_CHARACTERS, readerView } from "../reader-markdown.ts";
import { gardenPdfSourceText, prepareReaderAttachments } from "../pdf-garden-reading.ts";
import { ApiError } from "../hermes/route-core.ts";
import { scanClusterKnowledge, type KnowledgeNode } from "../knowledge.ts";
import {
  gardenMediaKind,
  gardenTranscriptName,
} from "../garden-media-kind.ts";
import { documentSkillContext, ensureDocumentSource, gardenDocumentText, readerDocumentIndex } from "./service.ts";
import type { DocumentSkillProgress, DocumentSkillRecord } from "./types.ts";

/** Garden pages that are a document rather than authored notes. */
const SOURCE_DOCUMENT_TYPES = new Set(["source-document", "source-index"]);

export interface PrepareDocumentContextInput {
  userId: number;
  /** Canonical conversation public id, or null for the user-global build API. */
  conversationId?: string | null;
  attachments?: readonly ChatAttachment[];
  question?: string;
  /** Present for Garden Chat: the documents the user ticked in the sidebar. */
  garden?: {
    clusterSlug: string;
    selectedDocumentSlugs: readonly string[];
  };
  baseURL?: string;
  model?: string;
  signal?: AbortSignal;
  onProgress?: (progress: DocumentSkillProgress & { document: string }) => void;
}

export interface PreparedDocumentContext {
  /** System-prompt block describing every skill in play. Empty when there are none. */
  context: string;
  /** Small readings, indexed document references, and non-text attachments. */
  inlineAttachments: ChatAttachment[];
  records: DocumentSkillRecord[];
  warnings: string[];
}

function attachmentTitle(name: string): string {
  return name.replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ").trim() || name;
}

/**
 * Garden source documents the user selected.
 *
 * A selection can name a page that is not a document at all (a note, a lesson);
 * those are left to the existing garden tools, which already handle them well.
 * Only real source documents are worth a skill.
 */
function selectedSourceDocuments(
  contentPath: string,
  clusterSlug: string,
  selectedSlugs: readonly string[],
): KnowledgeNode[] {
  if (selectedSlugs.length === 0) return [];
  const knowledge = scanClusterKnowledge(contentPath, clusterSlug);
  const wanted = new Set(selectedSlugs);
  return knowledge.nodes.filter(
    (node) =>
      wanted.has(node.slug) &&
      (SOURCE_DOCUMENT_TYPES.has(node.type) || Boolean(node.sourceFile) || Boolean(node.sourcePdf)),
  );
}

export async function prepareDocumentContext(
  input: PrepareDocumentContextInput,
): Promise<PreparedDocumentContext> {
  const records: DocumentSkillRecord[] = [];
  const warnings: string[] = [];
  const inlineAttachments: ChatAttachment[] = [];
  const selectedAudioTitles: string[] = [];
  const runtimeScope = {
    userId: input.userId,
    gardenId: input.garden?.clusterSlug ?? null,
    conversationId: input.conversationId ?? null,
  };

  const contentPath = process.env.QUARTZ_CONTENT_PATH;
  const attachments = await prepareReaderAttachments({ attachments: input.attachments ?? [],
    question: input.question, clusterSlug: input.garden?.clusterSlug });
  const view = readerView(attachments);
  const compact = new Set<DocumentSkillRecord>();
  for (const attachment of attachments) {
    if (attachment.type !== "text" && attachment.type !== "document") {
      inlineAttachments.push(attachment);
      continue;
    }
    // PDFs and Office files carry their extracted reading as `document`, not
    // `text`. Both must share the budget, including hydrated retry attachments.
    const inlineCharacters = inlineAttachments.reduce((sum, item) =>
      sum + (item.type === "text" || item.type === "document" ? item.text.length : 0), 0);
    const pageRead = view && !view.wholeDocument && attachment.type === "document"
      && attachment.context === "pdf" && attachment.format === "pdf";
    if (inlineCharacters + attachment.text.length <= INLINE_DOCUMENT_CHARACTERS &&
        !(pageRead && attachment.text.length > INLINE_READER_CHARACTERS)) {
      inlineAttachments.push(attachment);
      continue;
    }
    try {
      const record = ensureDocumentSource({
        userId: input.userId,
        text: attachment.text,
        title: attachmentTitle(attachment.name),
        origin: { kind: "upload", fileName: attachment.name },
      });
      records.push(record);
      if (pageRead && view) {
        compact.add(record);
        inlineAttachments.push({ ...attachment, text: readerDocumentIndex(record, attachment.text, view.pageNumber) });
        continue;
      }
      if (attachment.type === "document") {
        // Keep its place, blob and figures so positional references and image
        // tools still refer to the same attachment. Only the prompt reading
        // changes; the original and the exact indexed text remain available.
        inlineAttachments.push({ ...attachment, text:
          `The full extracted text is stored in document source ${JSON.stringify(record.slug)}. ` +
          "Use its index in Documents in play and document_skill_read to read the relevant source/ files. " +
          "The original document remains attached. This reference is not source evidence.",
        });
      }
    } catch (error) {
      // Sending the raw fallback would recreate the context overflow and leave
      // an uncompressible user turn in the runtime. Keep the original stored
      // and fail before dispatch so this preparation can be retried.
      const failure = new ApiError(503, "document_context_unavailable",
        `Could not prepare ${attachment.name} for reading. Retry this response.`);
      failure.cause = error;
      throw failure;
    }
  }

  if (input.garden && contentPath && input.garden.selectedDocumentSlugs.length > 0) {
    const documents = selectedSourceDocuments(
      contentPath,
      input.garden.clusterSlug,
      input.garden.selectedDocumentSlugs,
    );
    for (const node of documents) {
      const mediaKind = gardenMediaKind(node);
      // A selected recording is already represented by its transcript Markdown.
      // Do not run that transcript through audio analysis or book-to-skill: hand
      // the exact Markdown to the model as ordinary supplied text. A selected
      // video takes the separate Watch path and must not be distilled either.
      if (mediaKind === "audio") {
        inlineAttachments.push({
          type: "text",
          name: gardenTranscriptName(node),
          text: node.content,
        });
        selectedAudioTitles.push(node.title || node.slug);
        continue;
      }
      if (mediaKind === "video") continue;
      const body = node.sourcePdf ? gardenPdfSourceText(node.content ?? "") : node.content ?? "";
      if (!body.trim()) continue;
      try {
        const text = await gardenDocumentText(
          contentPath,
          input.garden.clusterSlug,
          node.relPath,
          body,
          node.sourceFile || node.sourcePdf || undefined,
          runtimeScope,
          input.signal,
        );
        const record = ensureDocumentSource({
          userId: input.userId,
          text,
          title: node.title || attachmentTitle(node.fileName),
          origin: {
            kind: "garden",
            clusterSlug: input.garden.clusterSlug,
            documentSlug: node.slug,
            fileName: node.sourceFile || node.fileName,
          },
        });
        records.push(record);
      } catch (error) {
        // The garden tools can still read this page, so the turn is not lost.
        warnings.push(
          `${node.title || node.slug}: could not be indexed (${
            error instanceof Error ? error.message : "unknown error"
          }); the garden tools can still read it.`,
        );
      }
    }
  }

  return {
    context: [
      documentSkillContext(records.filter(record => !compact.has(record))),
      selectedAudioTitles.length
        ? [
            "[Selected audio recording transcript Markdown]",
            `The user selected ${selectedAudioTitles.length === 1 ? "this recording" : "these recordings"}: ${selectedAudioTitles.join(", ")}.`,
            "Their verbatim transcript Markdown is attached to this turn. Read that Markdown directly as the supplied source; do not invoke audio analysis and do not ask for the audio file.",
          ].join("\n")
        : "",
    ].filter(Boolean).join("\n\n"),
    inlineAttachments,
    records,
    warnings: [...new Set(warnings)],
  };
}

/** True when a garden has a content path configured and readable. */
export function gardenContentPathAvailable(): boolean {
  const contentPath = process.env.QUARTZ_CONTENT_PATH;
  return Boolean(contentPath && fs.existsSync(path.resolve(contentPath)));
}
