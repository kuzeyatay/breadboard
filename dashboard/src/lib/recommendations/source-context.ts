import type Database from 'better-sqlite3';
import { ownerChatSql, typedByOwnerSql } from '../initiative/gate.ts';
import { initiativeTaskEvidence } from '../initiative/opportunities.ts';
import { recallTopicQuery } from './recall-context.ts';
import { cleanRecommendationText as text, type RecommendationEvidence } from './types.ts';

// Keep the request and the outcome. A correction, deadline or blocking detail
// often follows a long explanation. Never join distant fragments as one quote.
function excerpt(value: string, limit: number): string {
  const clean = text(value, value.length);
  if (clean.length <= limit) return clean;
  const start = Math.floor(limit * 0.55);
  return clean.slice(0, start).replace(/\s+\S*$/, '') + ' … ' +
    clean.slice(start + 3 - limit).replace(/^\S*\s+/, '');
}

const sensitive = /\b(?:passwords?|passcodes?|credentials?|secrets?|private[ _-]?keys?|api[ _-]?keys?|recovery[ _-]?codes?|verification code|one[- ]time code|security code|sign[- ]in code)\b|\b(?:sk-[\w-]{12,}|Bearer [\w.-]+)/i;

/** Names and the provider's preview are the only evidence. Nothing here
 * establishes what a document says or whether an action is still outstanding. */
export function mailPreview(preview: unknown, names: unknown[], hasAttachments = false) {
  const snippet = text(preview, 2_000);
  if (sensitive.test(snippet)) return null;
  const attachmentNames = [...new Set(names.flatMap(value => {
    const name = text(value, 160);
    if (!name || name.length > 120 || /[<>/\\@\p{Cf}]/u.test(name) || sensitive.test(name)) return [];
    return /\.(?:pdf|docx?|pptx?|xlsx?|od[tsp]|rtf|txt|md|csv|tsv|ipynb|zip)$/i.test(name) ? [name] : [];
  }))].slice(0, 3);
  const note = attachmentNames.length ? 'Attachment names only: ' + attachmentNames.join(', ')
    : hasAttachments ? 'Includes attachments. Contents unknown.' : '';
  return {
    summary: [excerpt(snippet, 799 - note.length), note].filter(Boolean).join(' '),
    ...(attachmentNames.length ? { attachmentNames } : {}),
  };
}

// During migrations some profiles do not yet have isolation, rooms or file
// metadata. Decide from the schema, never by retrying a failed privacy check.
function hasColumn(database: Database.Database, table: string, column: string): boolean {
  return Boolean(database.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, column));
}

export function chatEvidence(database: Database.Database, userId: number, gardenSlug?: string, includeFiles = true): RecommendationEvidence[] {
  const sealed = hasColumn(database, 'clusters', 'memory_scope');
  const rooms = hasColumn(database, 'conversations', 'buzz_room_id');
  const files = includeFiles && hasColumn(database, 'hermes_artifacts', 'cluster_id');
  // A phone mirror or background notification can update a conversation
  // months after the owner last asked about the subject.
  const askedAt = hasColumn(database, 'conversation_messages', 'created_at') ? 'u.created_at' : 'c.updated_at';
  const personal = hasColumn(database, 'conversations', 'origin_label') ? ownerChatSql() : typedByOwnerSql();
  const rows = database.prepare(`SELECT c.id, c.public_id, c.title, ${askedAt} AS asked_at, g.slug,
      CASE WHEN length(u.content)>340 THEN substr(u.content,1,190)||' … '||substr(u.content,-145) ELSE u.content END AS asked,
      CASE WHEN length(a.content)>390 THEN substr(a.content,1,200)||' … '||substr(a.content,-185) ELSE a.content END AS reply,
      ${files ? `(SELECT substr(f.title,1,120) FROM hermes_artifacts f
        WHERE f.conversation_id=c.id AND f.user_id=c.user_id AND f.cluster_id IS c.default_garden_id
        AND f.status IN ('draft','ready') AND f.updated_at>=datetime('now','-21 days')
        ORDER BY f.updated_at DESC LIMIT 1)` : 'NULL'} AS file
    FROM conversations c LEFT JOIN clusters g ON g.id=c.default_garden_id
    JOIN conversation_messages u ON u.rowid=(SELECT m.rowid FROM conversation_messages m
      WHERE m.conversation_id=c.id AND m.role='user' AND m.status='complete' AND trim(substr(m.content, 1, 300))<>''
      AND ${personal}
      AND json_extract(CASE WHEN json_valid(m.metadata) THEN m.metadata END,'$.scheduledChatReceipt') IS NULL
      ORDER BY m.order_index DESC LIMIT 1)
    LEFT JOIN conversation_messages a ON a.conversation_id=c.id AND a.client_message_id=u.client_message_id
      AND a.role='assistant' AND a.status='complete'
    WHERE c.user_id=@userId AND c.temporary=0 AND c.title<>'New chat' AND c.updated_at>=datetime('now','-21 days')
      AND ${askedAt}>=datetime('now','-21 days')
      AND (c.default_garden_id IS NULL OR g.user_id=c.user_id)
      AND (@slug IS NULL OR g.slug=@slug)
      ${sealed ? "AND (@slug IS NOT NULL OR COALESCE(g.memory_scope,'')<>'garden_only')" : ''}
      ${rooms ? 'AND c.buzz_room_id IS NULL' : ''}
    ORDER BY asked_at DESC, c.id DESC LIMIT 8`).all({ userId, slug: gardenSlug ?? null }) as Array<{
      id: number; public_id: string; title: string; asked_at: string; slug: string | null;
      asked: string; reply: string | null; file: string | null;
    }>;
  return rows.flatMap((row): RecommendationEvidence[] => {
    const title = /^(?:Telegram|WhatsApp)\s*[·:]/i.test(row.title) ? row.asked : row.title;
    if (sensitive.test(title) || sensitive.test(row.asked)) return [];
    const file = row.file && !sensitive.test(row.file) ? `File in this chat: ${row.file}` : '';
    const reply = row.reply && !sensitive.test(row.reply) ? `Last reply: ${excerpt(row.reply, 420 - file.length)}` : '';
    return [{ id: `chat:${row.id}`, source: 'chat', conversationId: row.public_id, title,
      summary: [`Last asked: ${row.asked}`, reply, file].filter(Boolean).join(' '),
      timestamp: row.asked_at, gardenSlug: row.slug ?? undefined }];
  });
}

/** Near-term commitments and recently edited work before the oldest overdue
 * checkbox. Exclude bookkeeping rows from scheduled jobs and agent runs. */
export function taskEvidence(database: Database.Database, userId: number, localDate: string, initiative = false): RecommendationEvidence[] {
  const origin = hasColumn(database, 'plan_tasks', 'source');
  const tasks: RecommendationEvidence[] = initiative ? initiativeTaskEvidence(database, userId, localDate)
    : (database.prepare(`SELECT t.id,t.title,substr(t.description,1,600) AS description,t.due_date,t.updated_at,p.name
        FROM plan_tasks t JOIN plan_projects p ON p.id=t.project_id AND p.user_id=t.user_id
        WHERE t.user_id=@userId AND p.archived=0 AND t.completed_at IS NULL
          ${origin ? "AND t.source IN ('manual','assistant')" : ''}
          AND (t.due_date BETWEEN @localDate AND date(@localDate,'+21 days')
            OR date(t.updated_at, 'localtime') BETWEEN date(@localDate,'-14 days') AND @localDate)
        ORDER BY CASE WHEN t.due_date BETWEEN @localDate AND date(@localDate,'+7 days') THEN 0
          WHEN date(t.updated_at, 'localtime')>=date(@localDate,'-7 days') THEN 1 ELSE 2 END,
          CASE WHEN t.due_date>=@localDate THEN t.due_date ELSE '9999-12-31' END,t.updated_at DESC,t.id
        LIMIT 8`).all({ userId, localDate }) as Array<{
          id: number; title: string; description: string | null; due_date: string | null; updated_at: string; name: string;
        }>).map(row => ({ id: `task:${row.id}`, source: 'task', title: row.title, timestamp: row.updated_at,
          summary: [`Project: ${row.name}.`, row.due_date && `Due ${row.due_date}.`, row.description].filter(Boolean).join(' ') }));
  if (!tasks.length || !hasColumn(database, 'plan_task_comments', 'author')) return tasks;
  const latest = database.prepare(`SELECT substr(content,1,240) AS content FROM plan_task_comments
    WHERE task_id=? AND user_id=? AND author='user' ORDER BY id DESC LIMIT 1`);
  for (const task of tasks) {
    const comment = latest.get(Number(task.id.slice('task:'.length)), userId) as { content: string } | undefined;
    if (comment?.content && !sensitive.test(comment.content)) {
      task.summary = `${excerpt(task.summary, 530)} Latest user comment: ${comment.content}`;
    }
  }
  return tasks;
}

/** One broad Recall search and at most two targeted ones. Leave room for
 * active projects when recurring events would otherwise use both queries. */
export function recallTopics(pageTitle: string | undefined, calendar: RecommendationEvidence[], local: RecommendationEvidence[]): string[] {
  const topic = (item: RecommendationEvidence) => {
    if (sensitive.test(item.title) || /[@\\]|:\/\//.test(item.title)) return '';
    const words = recallTopicQuery(item.title).split(' ');
    const code = words.find(word => word.length >= 4 && /\d/.test(word) && /\p{L}/u.test(word));
    if (code) return code;
    const useful = words.filter(word => !/^(?:prepare|review|write|draft|build|fix|debug|update|check|finish|revise|weekly|daily|lunch|dinner|commute|gym|breakfast|sleep|standup|\d+)$/.test(word));
    return useful.join(' ');
  };
  const events = calendar.filter(item => item.calendar?.kind === 'event' && item.calendar.status === 'upcoming').map(topic).filter(Boolean);
  const work = ['task', 'chat'].flatMap(source => local.filter(item => item.source === source).map(topic)).filter(Boolean);
  const queries = new Map<string, string>();
  for (const query of [pageTitle, events[0], ...work, ...events.slice(1)]) {
    if (query && !sensitive.test(query) && !queries.has(query.toLowerCase())) queries.set(query.toLowerCase(), query);
    if (queries.size === 2) break;
  }
  return [...queries.values()];
}
