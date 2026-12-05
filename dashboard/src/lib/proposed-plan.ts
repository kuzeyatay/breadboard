/** Codex emits at most one final, line-delimited Markdown block. Ignore
 * literal tags in fenced examples and incomplete streaming responses. */
export function proposedPlan(content: string): { preface: string; markdown: string } | null {
  if (!content.includes("<proposed_plan>")) return null;
  const lines = content.trimEnd().split(/\r?\n/);
  if (lines.at(-1)?.trim() !== "</proposed_plan>") return null;
  let start = -1;
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
    } else if (!fence && line === "<proposed_plan>") {
      if (start !== -1) return null;
      start = i;
    } else if (!fence && line === "</proposed_plan>" && i < lines.length - 1) return null;
  }
  const markdown = lines.slice(start + 1, -1).join("\n").trim();
  return start !== -1 && !fence && markdown ? { preface: lines.slice(0, start).join("\n").trim(), markdown } : null;
}

export const IMPLEMENT_PLAN_COMMAND = "/default Implement the plan.";
