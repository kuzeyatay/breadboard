import db from "../db.ts";
import type { RuntimeRunRow } from "./run-store.ts";

// Runs that only read or reason leave nothing on disk to inspect. Sending such
// a turn to "inspect the preserved files, artifacts and command/job status"
// made a pure-reasoning goal (P vs NP, 2026-11-26) spend 4 minutes and 738k
// tokens scanning folders, then report "this chat's workspace is empty" as if
// the chat were lost. Ask for that check only when the failed run changed
// something, and always carry forward the plan it had stated.
// Bookkeeping, reads and permission prompts. A command that ran, an MCP call or
// an artifact that was created or revised all count as changing something.
const READ_ONLY_RUN_EVENT = /^(?:goal_mode\.|run\.|session\.|message\.|conversation\.|task\.|watch\.|skill\.opened$|artifact\.tool\.artifact_(?:search|list|get|read)$|artifact\.required_missing$|connected_app\.tools_discovered$|terminal\.command_(?:authorized|permission_requested|denied)$)/;

const DRAFT_MIN_CHARS = 1_500;
const DRAFT_MAX_CHARS = 12_000;

export function interruptedTurnNote(
  run: Pick<RuntimeRunRow, "id" | "runtime_session_id" | "started_at" | "finished_at">,
  clientMessageId: string | undefined,
  conversationId: number,
  database: Pick<typeof db, "prepare"> = db,
): string {
  const events = database.prepare(`SELECT event_type,
      json_extract(CASE WHEN json_valid(payload) THEN payload END, '$.readOnly') AS read_only
    FROM hermes_audit_events WHERE json_extract(payload, '$.runId')=?`)
    .all(run.id) as Array<{ event_type: string; read_only?: number | null }>;
  // Workspace events carry no run id, so match them by session and time.
  const wroteFiles = database.prepare(`SELECT 1 FROM hermes_audit_events WHERE runtime_session_id=?
    AND event_type='workspace.tool_completed' AND json_extract(payload, '$.write') IN (1, 'true')
    AND julianday(created_at) BETWEEN julianday(?) AND julianday(COALESCE(?, 'now')) LIMIT 1`)
    .get(run.runtime_session_id, run.started_at, run.finished_at ?? null);
  // A terminal command the executor classified as a read changed nothing.
  const readCommand = (event: { event_type: string; read_only?: number | null }) =>
    /^terminal\.command_(?:completed|running)$/.test(event.event_type) && event.read_only === 1;
  const changedSomething = Boolean(wroteFiles) ||
    events.some(event => !READ_ONLY_RUN_EVENT.test(event.event_type) && !readCommand(event));
  const reply = clientMessageId
    ? database.prepare(`SELECT json_extract(metadata, '$.progressNotes') notes FROM conversation_messages
        WHERE conversation_id=? AND client_message_id=? AND role='assistant' ORDER BY id DESC LIMIT 1`)
        .get(conversationId, clientMessageId) as { notes: string | null } | undefined
    : undefined;
  let plan = "";
  let draft = "";
  try {
    const notes: unknown = JSON.parse(reply?.notes ?? "[]");
    if (Array.isArray(notes)) {
      const written = notes.filter((note): note is string => typeof note === "string" && Boolean(note.trim()));
      plan = String(written.at(-1) ?? "").trim();
      // A turn can draft its whole answer and then keep checking it. Cut off
      // there (Breadboard restarted), the retry used to start the research
      // again from nothing (2026-12-16: a 5.6k-character draft, 25 minutes in).
      draft = written.reduce((longest, note) => note.trim().length > longest.length ? note.trim() : longest, "");
      if (draft.length < DRAFT_MIN_CHARS || draft === plan) draft = "";
    }
  } catch { /* no saved plan */ }
  const lastPlan = (plan ? ` Its last stated plan was: "${plan.slice(0, 600)}"` : "") + (draft
    ? ` Before it was cut off it had already drafted this answer, which the person has not received as a reply. Start from it: finish or correct what the plan says, then give the complete answer; do not redo research it already covers.\n<draft>\n${draft.slice(0, DRAFT_MAX_CHARS)}\n</draft>`
    : "");
  return changedSomething
    ? "The previous runtime turn was interrupted after it had run commands or saved work. Inspect what it saved (files, artifacts, command or job status) before doing more. Resume from verified progress; do not repeat a completed experiment, download, publication or other side effect merely because its response was interrupted." + lastPlan
    : "The previous runtime turn was interrupted before it saved anything: it ran no commands and wrote no files, so there is nothing on disk to inspect and nothing is missing. This conversation's earlier answers are the record of progress; continue from them." + lastPlan;
}
