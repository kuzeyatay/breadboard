// Kept free of imports: the chat renderer applies it to saved programs too.

export const STATE_DECLARATION = /^(\s*)\$([A-Za-z_]\w*)\s*=\s*(.+?)\s*$/;

export function isLiteralDefault(value: string): boolean {
  return /^(-?\d+(\.\d+)?|"(?:[^"\\]|\\.)*"|true|false|null)$/.test(value) || /^[[{]/.test(value);
}

/** Whether `$name` is handed straight to a component (Slider($x, …)), i.e. bound. */
function boundToComponent(program: string, name: string): boolean {
  const pattern = new RegExp(`\\$${name}\\b`, "g");
  for (const match of program.matchAll(pattern)) {
    const after = program.slice(match.index! + match[0].length).match(/^\s*([,)])/);
    if (!after) continue;
    let depth = 0;
    for (let i = match.index! - 1; i >= 0; i--) {
      const char = program[i];
      if (char === ")" || char === "]" || char === "}") depth++;
      else if (char === "(" || char === "[" || char === "{") {
        if (depth === 0) {
          if (char !== "(") break;
          const callee = program.slice(0, i).match(/(@?[A-Za-z_]\w*)\s*$/)?.[1] ?? "";
          if (/^[A-Z]/.test(callee)) return true;
          break;
        }
        depth--;
      }
    }
  }
  return false;
}

/**
 * `$x = <expression>` is state initialised once and never recomputed, so a
 * value derived from a slider (`$span = @Pow(0.01, 1 / $dims)`) freezes at
 * its first value and the slider seems to do nothing. When no component binds
 * it, the statement is made a plain one, which recomputes on every change.
 */
export function liftComputedState(program: string): string {
  const lines = program.split("\n");
  const defined = new Set(lines.map((line) => line.match(/^\s*([A-Za-z_]\w*)\s*=/)?.[1]).filter(Boolean) as string[]);
  let result = program;
  for (const line of lines) {
    const match = line.match(STATE_DECLARATION);
    if (!match || isLiteralDefault(match[3]) || boundToComponent(result, match[2])) continue;
    let plain = match[2];
    while (defined.has(plain)) plain = `${plain}_value`;
    defined.add(plain);
    result = result.replace(new RegExp(`\\$${match[2]}\\b`, "g"), plain);
  }
  return result;
}
