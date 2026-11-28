// What of an answer's evidence a chat view actually receives.
//
// Every command-like tool an answer ran is kept as evidence with its full
// arguments and output. A long agent turn runs hundreds of them: one Mendix
// chat held 2.3 MB of evidence per answer and 17.6 MB across 82 messages, all
// of it parsed and shipped to the browser every time the chat was opened or
// refreshed. On 2026-11-28 that load (1 GB heap, the main thread inside SQLite
// for seconds) made the dashboard stop answering, the watchdog restarted it,
// and the answer being written at the time was lost.
//
// The evidence panel shows a command's title, status and timing, never its
// output, and reads sources only from a command's top-level fields. So the
// view gets a short excerpt of each output and of long arguments (patch
// bodies). `agent_launch` arguments stay whole: a reopened chat re-reads their
// brief to restore an undelivered launch. The stored row is untouched and
// still holds every byte.

/** Longest excerpt of one command's output, or of one argument, a view receives. */
export const TRANSCRIPT_COMMAND_OUTPUT_CHARS = 600;
const OUTPUT_KINDS = new Set(["command", "test"]);
const WHOLE_ARGUMENT_TOOLS = new Set(["agent_launch"]);

function excerpt(text: string): string {
  if (text.length <= TRANSCRIPT_COMMAND_OUTPUT_CHARS) return text;
  const hidden = text.length - TRANSCRIPT_COMMAND_OUTPUT_CHARS;
  return `${text.slice(0, TRANSCRIPT_COMMAND_OUTPUT_CHARS)}\n… [${hidden.toLocaleString("en-US")} more characters not shown]`;
}

/** The output as one bounded excerpt; `value` itself when already short. */
function compactOutput(value: unknown): unknown {
  if (typeof value === "string") return excerpt(value);
  if (value === null || typeof value !== "object") return value;
  let text: string;
  try { text = JSON.stringify(value); } catch { return value; }
  return text.length <= TRANSCRIPT_COMMAND_OUTPUT_CHARS ? value : excerpt(text);
}

/** Long argument strings cut, structure kept; `args` itself when nothing was. */
function compactArguments(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const next = typeof value === "string" ? excerpt(value) : compactOutput(value);
    if (next !== value) changed = true;
    out[key] = next;
  }
  return changed ? out : args;
}

/**
 * The verification summary with each command's output and long arguments cut
 * to excerpts. Returns the input itself when nothing needed cutting, so
 * ordinary answers are not copied.
 */
export function compactVerificationForTranscript<T>(verification: T): T {
  if (!verification || typeof verification !== "object" || Array.isArray(verification)) return verification;
  const evidence = (verification as { evidence?: unknown }).evidence;
  if (!Array.isArray(evidence)) return verification;
  let changed = false;
  const compacted = evidence.map((item) => {
    if (!item || typeof item !== "object") return item;
    const record = item as { kind?: unknown; details?: unknown };
    if (!OUTPUT_KINDS.has(String(record.kind)) || !record.details || typeof record.details !== "object") return item;
    const details = record.details as Record<string, unknown>;
    const result = "result" in details ? compactOutput(details.result) : undefined;
    const args = "args" in details && !WHOLE_ARGUMENT_TOOLS.has(String(details.toolName))
      ? compactArguments(details.args) : details.args;
    if (result === details.result && args === details.args) return item;
    changed = true;
    return {
      ...record,
      details: {
        ...details,
        ...("result" in details ? { result } : {}),
        ...("args" in details ? { args } : {}),
      },
    };
  });
  return changed ? { ...verification, evidence: compacted } : verification;
}
