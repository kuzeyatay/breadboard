import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { chatSelectionText, normalizeChatTextSelectionReference } from "../chat-text-selection.ts";
import { boundPromptContext } from "../hermes/prompt-budget.ts";
import { eligibleMessageSql, isSensitiveMemoryText } from "./memory-privacy.ts";
import { selectionClientId } from "./inline-questions.ts";
import { canFocusStudyThread, studyTurns, studyMessage, type StudyHistory } from "./study-context.ts";
import { subjectWords } from "./study-focus.ts";

type Message = StudyHistory["messages"][number];
export type InlineReplyReference = { id: number; revision: string };
export interface ThreadReferences {
  request: string;
  selection?: string;
  recent: InlineReplyReference[];
}

function revision(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

// Keep only hashes on the server. If runtime compaction drops the current
// task or an example, the model can reopen the exact version it was given.
// The user needn't hunt for it in another chat or attach it again.
function threadReferences(question: string, messages: readonly Message[], history: StudyHistory): ThreadReferences {
  const recent = messages.filter(row => row.conversation_id === history.conversationId &&
    row.order_index < history.before && row.status === "complete" &&
    !row.client_message_id.startsWith("recovery:")).slice(-12);
  const quote = chatSelectionText(history.selection);
  return {
    request: revision(question),
    ...(quote ? { selection: revision(quote) } : {}),
    recent: recent.map(row => ({ id: row.id, revision: revision(row.content) })),
  };
}

// The user turn already carries the selection. For a local question on a
// long transcript, keep every question and short answer, the relevant steps
// leading to this highlight, and exact readback for long answers. Neither
// the saved transcript nor the history used to find examples is modified.
export function inlineReplyContext<T extends Message>(
  messages: T[], question: string, history: StudyHistory, canReopen: boolean,
): { messages: T[]; references: InlineReplyReference[]; thread?: ThreadReferences; selectedSource?: string } {
  const thread = canReopen ? threadReferences(question, messages, history) : undefined;
  const full = { messages, references: [], thread };
  const selection = history.selection;
  if (!canReopen || !selection?.sourceMessageId || (!selection.wholeMessage && selection.mode !== "inline")) return full;
  const prior = messages.filter(row => row.conversation_id === history.conversationId && row.order_index < history.before);
  const sourceKey = (id: string) => {
    if (!/^msg_\d+$/.test(id)) return selectionClientId(id);
    const reply = prior.find(row => row.role === "assistant" && id === `msg_${row.id}`);
    return reply?.client_message_id ?? id;
  };
  const selectedKey = sourceKey(selection.sourceMessageId);
  const external = /^(?:web|pdf|quartz):/.test(selection.sourceMessageId);
  const selected = !external && prior.find(row => row.role === "assistant" && row.client_message_id === selectedKey);
  const wholeCopies = new Map<string, string>();
  if (selection.wholeMessage) {
    for (const item of [selection, ...(selection.additionalReplies ?? [])]) {
      if (item.quote.length > 400 && !/^(?:web|pdf|quartz):/.test(item.sourceMessageId)) {
        wholeCopies.set(sourceKey(item.sourceMessageId), item.quote);
      }
    }
  }
  const branch = selection.mode === "inline" ? studyTurns(history) : [];
  // An essay or revision still needs the entire argument, once.
  const focus = selection.mode === "inline" && (branch.length || external) &&
    canFocusStudyThread(question, branch) && prior.reduce((total,row) => total + row.content.length, 0) >= 18_000;
  if (!wholeCopies.size && !focus) return full;
  const keep = new Set(branch.map(turn => turn.clientId));
  const last = prior.findLast(row => row.role === "assistant" && row.status === "complete");
  if (last) keep.add(last.client_message_id);
  const users = new Map(prior.filter(row => row.role === "user").map(row => [row.client_message_id, row]));
  const topics = new Set(subjectWords(question + " " + selection.quote).filter(t => t.length >= 3));
  const references: InlineReplyReference[] = [];
  let selectedSource: string | undefined;
  const projected = messages.map(row => {
    if (row.role !== "assistant" || row.conversation_id !== history.conversationId ||
        row.order_index >= history.before || !studyMessage(row)) return row;
    const user = users.get(row.client_message_id);
    const pair = user && studyMessage(user);
    if (!pair || pair.row.order_index >= row.order_index) return row;
    if (wholeCopies.get(row.client_message_id) === row.content) {
      return { ...row, content: "[Complete reply included in the user's question.]" };
    }
    if (!focus || row.content.length < 1_600) return row;
    const anchor = pair.selection;
    if (anchor && isSensitiveMemoryText(anchor.quote)) return row;
    const close = keep.has(row.client_message_id) || anchor?.mode !== "inline";
    // A parallel explanation for this very passage can contain a correction
    // that isn't on the current branch. Don't demote it to a distant aside.
    if (!close && (sourceKey(anchor.sourceMessageId) === selectedKey ||
        anchor.quote.trim() === selection.quote.trim() ||
        subjectWords(pair.row.content + " " + anchor.quote).filter(word => topics.has(word)).length >= 2)) return row;
    if (close && row.content.length <= 3_600) return row;
    if (selected === row) selectedSource = row.content;
    references.push({ id: row.id, revision: revision(row.content) });
    const label = anchor?.mode === "inline" ? "Earlier side reply" : "Earlier reply";
    return { ...row, content: `[${label}, excerpt. For full text use memory_query mode="reply" query="${row.id}".]\n` +
      boundPromptContext(row.content, close ? 1_000 : 600) };
  });
  return references.length || projected.some((row,i) => row !== messages[i])
    ? { messages: projected, references, thread, selectedSource } : full;
}

function readPart(text: string, key: string, offset: number) {
  if (offset >= text.length || /[\uDC00-\uDFFF]/u.test(text[offset])) return;
  let end = Math.min(text.length, offset + 12_000);
  if (/[\uD800-\uDBFF]/u.test(text[end-1])) end--;
  return {
    text: text.slice(offset, end),
    ...(end < text.length ? { nextQuery: `${key}@${end}` } : {}),
  };
}

// Never search by a model-supplied conversation, user, path or branch. The
// active run supplies the allowlist. Only user-visible text is readable.
export function readThread(
  database: Database.Database, userId: number, conversationId: number,
  clientMessageId: string, refs: ThreadReferences, query: string,
) {
  const match = /^(request|selection|index|[1-9]\d{0,15})(?:@([1-9]\d{0,7}))?$/.exec(query || "index");
  if (!match || (match[1] === "index" && match[2])) return;
  const [, key, start] = match, offset = Number(start ?? 0);
  const active = database.prepare(`
    SELECT u.content, u.order_index, CASE WHEN json_valid(u.metadata) THEN
      json_extract(u.metadata,'$.textSelection') END AS selection
    FROM conversation_message_reads u
      JOIN conversations c ON c.id=u.conversation_id
      JOIN conversation_messages a ON a.conversation_id=u.conversation_id AND a.client_message_id=u.client_message_id
    WHERE c.id=? AND c.user_id=? AND c.temporary=0 AND c.buzz_room_id IS NULL AND c.archived_at IS NULL
      AND u.role='user' AND u.status='complete' AND u.client_message_id=?
      AND a.role='assistant' AND a.status='pending' AND a.order_index>u.order_index
      AND ${eligibleMessageSql("u")} AND ${eligibleMessageSql("a")}`)
    .get(conversationId, userId, clientMessageId) as {content:string; order_index:number; selection:unknown} | undefined;
  if (!active || revision(active.content) !== refs.request || isSensitiveMemoryText(active.content)) return;
  let quote = "";
  if (refs.selection && typeof active.selection === "string") {
    try {
      const saved = JSON.parse(active.selection);
      const text = saved?.additionalReplies ? chatSelectionText(normalizeChatTextSelectionReference(saved)) : saved?.quote;
      if (typeof text === "string" && revision(text) === refs.selection && !isSensitiveMemoryText(text)) quote = text;
    } catch { /* An unreadable selection cannot be reopened. */ }
  }
  if (key === "request" || key === "selection") {
    return readPart(key === "request" ? active.content : quote, key, offset);
  }
  // Both halves of a completed exchange must still be eligible, present
  // and unchanged. Never reveal attachments, reasoning or unreleased drafts.
  const entries = [
    { query:"request", role:"user", characters:active.content.length, preview:active.content.slice(0, 80) },
    ...(quote ? [{query:"selection", role:"selection", characters:quote.length, preview:quote.slice(0,80)}] : []),
  ];
  const versions = new Map(refs.recent.slice(-12).map(ref => [ref.id, ref.revision]));
  if (key !== "index" && !versions.has(Number(key))) return;
  if (versions.size) {
    const pairs = database.prepare(`
      SELECT u.id AS questionId, u.content AS question, a.id AS answerId, a.content AS answer
      FROM conversation_messages a JOIN conversation_messages u
        ON u.conversation_id=a.conversation_id AND u.client_message_id=a.client_message_id
      WHERE a.id IN (${Array.from(versions.keys(), () => "?").join(",")}) AND a.conversation_id=?
        AND a.role='assistant' AND u.role='user' AND a.status='complete' AND u.status='complete'
        AND u.order_index<a.order_index AND a.order_index<?
        AND ${eligibleMessageSql("u")} AND ${eligibleMessageSql("a")}
      ORDER BY a.order_index`).all(...versions.keys(), conversationId, active.order_index) as
        {questionId:number; question:string; answerId:number; answer:string}[];
    for (const pair of pairs) {
      if (versions.get(pair.questionId) !== revision(pair.question) || versions.get(pair.answerId) !== revision(pair.answer) ||
          isSensitiveMemoryText(pair.question) || isSensitiveMemoryText(pair.answer)) continue;
      for (const [id, role, content] of [[pair.questionId, "user", pair.question], [pair.answerId, "assistant", pair.answer]] as const) {
        if (key === String(id)) return readPart(content, key, offset);
        entries.push({ query:String(id), role, characters:content.length, preview:content.slice(0,80) });
      }
    }
  }
  if (key === "index") return { entries };
}

// Opening a reference never searches the user's chats. The ID must have
// been excerpted on this run, still belong to this conversation and user,
// predate this turn and still match the exact published text.
export function readInlineReply(
  database: Database.Database, userId: number, conversationId: number,
  clientMessageId: string, references: readonly InlineReplyReference[], query: string,
) {
  const match = /^([1-9]\d{0,15})(?:@([1-9]\d{0,6}))?$/.exec(query);
  if (!match) return;
  const ref = references.find(item => item.id === Number(match[1]));
  if (!ref) return;
  // Content and eligibility flags are on the search projection. Avoid
  // decoding attachments, tool output and event logs for this lookup.
  const row = database.prepare(`
    SELECT a.content, u.content AS question FROM conversation_messages a
      JOIN conversations c ON c.id=a.conversation_id
      JOIN conversation_messages u ON u.conversation_id=a.conversation_id AND u.client_message_id=a.client_message_id
      JOIN conversation_messages q ON q.conversation_id=a.conversation_id AND q.client_message_id=?
     WHERE a.id=? AND c.id=? AND c.user_id=? AND c.temporary=0 AND c.buzz_room_id IS NULL AND c.archived_at IS NULL
       AND u.role='user' AND u.status='complete' AND a.role='assistant' AND a.status='complete' AND q.role='user'
       AND u.order_index<a.order_index AND a.order_index<q.order_index
       AND ${eligibleMessageSql("u")} AND ${eligibleMessageSql("a")}`)
    .get(clientMessageId, ref.id, conversationId, userId) as { content: string; question: string } | undefined;
  if (!row || isSensitiveMemoryText(row.content) || isSensitiveMemoryText(row.question) ||
      revision(row.content) !== ref.revision) return;
  return readPart(row.content, String(ref.id), Number(match[2] ?? 0));
}
