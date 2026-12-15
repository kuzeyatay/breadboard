// Local, aggregate-only replay. No messages, IDs or embeddings leave the process.
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { getEncoding } from 'js-tiktoken';
import { replyKind, replyDepthPolicy } from '../../src/lib/hermes/explanation-turn.ts';

const { values } = parseArgs({ options: { db: { type: 'string' }, user: { type: 'string' } } });
if (!values.db || !/^\d+$/.test(values.user || '')) throw new Error('Provide --db <brain.db> --user <numeric id>');
const db = new Database(values.db, { readonly: true, fileMustExist: true });
const rows = db.prepare(`
  SELECT m.conversation_id, m.surface, m.role, m.content
  FROM conversation_messages m JOIN conversations c ON m.conversation_id=c.id
  WHERE c.user_id=? AND c.temporary=0 AND c.scheduled_chat_job_id IS NULL AND c.hook_id IS NULL
    AND m.surface IN ('dashboard_terminal', 'garden_chat')
  ORDER BY m.conversation_id, m.order_index, m.id
`);
const fresh = () => ({
  turns: 0, answers: 0, short: 0, shortAnswers: 0, longAfterShort: 0,
  changedWithContext: 0, cues: {}, tokens: 0, sameOpener: 0, repairs: 0,
});
const counts = { dashboard_terminal: fresh(), garden_chat: fresh(), combined: fresh() };
const enc = getEncoding('o200k_base');
const costs = new Map();
let chat, prev, opener, short, pending, chats = 0;
try {
  for (const { conversation_id, surface, role, content } of rows.iterate(Number(values.user))) {
    if (chat !== conversation_id) {
      chat = conversation_id;
      chats++;
      prev = [];
      opener = '';
      pending = false;
    }
    const text = content?.trim();
    if (!text) continue;
    const both = [counts[surface], counts.combined];
    if (role === 'assistant') {
      const words = text.toLowerCase().split(/\s+/);
      const lead = words.slice(0, 5).join(' ');
      for (const group of both) {
        group.answers++;
        if (words.length < 40) group.shortAnswers++;
        if (words.length > 200 && pending && short) group.longAfterShort++;
        if (words.length >= 5 && lead === opener) group.sameOpener++;
      }
      pending = false;
      opener = lead;
    } else if (role === 'user') {
      const kind = replyKind(text, prev);
      const isolated = replyKind(text);
      const cue = replyDepthPolicy(text, prev);
      if (!costs.has(cue)) costs.set(cue, enc.encode(cue).length);
      short = text.split(/\s+/).length <= 6;
      const repair = /\b(?:i (?:still )?(?:don'?t|do not) (?:get|understand|follow)|i'?m confused|what do you mean|i meant|explain .{0,30}again)\b/i.test(text);
      for (const group of both) {
        group.turns++;
        if (short) group.short++;
        if (repair) group.repairs++;
        if (kind !== isolated) group.changedWithContext++;
        group.cues[kind] = (group.cues[kind] || 0) + 1;
        group.tokens += costs.get(cue);
      }
      pending = true;
      prev = [...prev.slice(-3), text];
    }
  }
} finally {
  db.close();
}
for (const group of Object.values(counts)) {
  group.meanCueTokens = Number((group.tokens / Math.max(group.turns, 1)).toFixed(2));
}
console.log(JSON.stringify({ chats, ...counts }, null, 2));
