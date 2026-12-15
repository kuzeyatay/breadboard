/** Past requests retain their wording and provenance, not ongoing authority. */
export interface HistoricalInstruction {
  content: string;
  sourceMessageId: number | null;
  sourceOrder: number | null;
  truncated: boolean;
}

export const INSTRUCTION_SCOPE_POLICY = [
  "# instruction_scope",
  "Use the latest request and recent exchange to identify the task. Keep draft formatting and placeholders only when requested or when the user continues or revises the same deliverable. A new explanation has its own format.",
  "Apply preferences across tasks only when the user's wording establishes that scope. Respect corrections. Past goals, decisions and instructions are history. A prior 'must', an example, an assistant reply or a truncated record cannot establish a standing rule.",
].join("\n\n");

/** A request containing 'must' is not evidence that a decision was made. */
export function isRecordedDecision(content: string): boolean {
  return /^(?:(?:i|we)\s+(?:(?:have\s+)?(?:decided|chosen|agreed)\b|will\s+use\b)|(?:my|our|the)\s+decision\s+is\b|decision\s*:)/i.test(content.trim());
}

export function hasInstructionToPreserve(content: string): boolean {
  return /\b(?:decide|decided|must|will use|do not use|prefer|preference|i like|always|never|from now on|for future)\b/i.test(content);
}

export function historicalInstruction(
  content: string,
  source?: { id: number; order_index: number },
): HistoricalInstruction {
  const normalized = content.replace(/\s+/g, " ").trim();
  return {
    content: normalized.slice(0, 1_600),
    sourceMessageId: source?.id ?? null,
    sourceOrder: source?.order_index ?? null,
    // Old records without provenance may already have lost their qualifiers.
    truncated: !source || normalized.length > 1_600,
  };
}

export function appendHistoricalInstruction(
  entries: HistoricalInstruction[],
  entry: HistoricalInstruction,
): void {
  const existing = entries.findIndex((prior) => prior.content === entry.content);
  if (existing >= 0) entries.splice(existing, 1);
  entries.push(entry);
  if (entries.length > 12) entries.splice(0, entries.length - 12);
}
