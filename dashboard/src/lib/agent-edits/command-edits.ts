import { externalRuntimeFilesystem as fs } from "../external-runtime-filesystem.ts";
import { externalRuntimePath as path } from "../external-runtime-path.ts";
import { isReviewableCodePath } from "./code-files.ts";
import type { FileChange } from "./chat-edit-store.ts";

const FILE_LIMIT = 2 * 1024 * 1024;
const TREE_LIMIT = 8 * 1024 * 1024;

// Inspect regular files only, including their ancestors. Unknown/unreadable
// is distinct from absent, so a failed read cannot manufacture an addition.
function readSource(file: string, root: string): string | null | undefined {
  const rel = path.relative(root, file);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel) || !isReviewableCodePath(rel)) return;
  try {
    let current = root;
    if (fs.lstatSync(root).isSymbolicLink()) return;
    for (const part of rel.split(path.sep)) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) return;
    }
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > FILE_LIMIT || stat.nlink > 1) return;
    const bytes = fs.readFileSync(file);
    if (!bytes.includes(0)) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
}

// Only the isolated conversation directory can be inventoried. A shared
// working directory (which can even be HOME) must use literal write targets.
function workspaceSources(root: string) {
  if (fs.lstatSync(root).isSymbolicLink()) return;
  const files = new Map<string, string | undefined>();
  const stack = [root];
  let entries = 0, bytes = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (++entries > 2_000) return;
      if (item.name.startsWith(".") || /^(?:node_modules|__pycache__|dist|build|target|venv)$/i.test(item.name)) continue;
      const file = path.join(dir, item.name);
      if (item.isDirectory()) stack.push(file);
      if (!isReviewableCodePath(file)) continue;
      const content = item.isFile() ? readSource(file, root) : undefined;
      bytes += (content?.length ?? 0) * 2;
      if (bytes > TREE_LIMIT) return;
      files.set(file, content ?? undefined);
    }
  }
  return files;
}

// Tokenize literals without evaluating shell expressions. Quoted output text
// containing a command or '>' is one token and cannot create a write target.
export function commandWriteTargets(command: string): string[] {
  // Providers often report a shell invocation around the actual command.
  const shell = /^\s*(?:"[^"]*[\\/](?:powershell|pwsh|bash|sh)(?:\.exe)?"|(?:[^\s"']*[\\/])?(?:powershell|pwsh|bash|sh)(?:\.exe)?)\s+(?:(?:-NoProfile|-NoLogo|-NonInteractive)\s+)*(?:-Command|-l?c)\s+(["'])([\s\S]*)\1\s*$/i.exec(command);
  const body = shell?.[2] ?? command;
  // The text of a here-document is input, never a sequence of shell writes.
  const blocks = /<<-?\s*['"]?(\w+)['"]?([^\n]*)\n[\s\S]*?^[\t ]*\1[\t ]*$/gm;
  const tokens = body.replace(blocks, "$2").match(/"[^"]*"|'[^']*'|(?:^|(?<=\s))#[^\n]*|>>?|[|;&\n]|[^\s|;&>'"]+/g) ?? [];
  const paths = new Set<string>();
  const add = (value?: string) => {
    const literal = value?.replace(/^(['"])(.*)\1$/s, "$2");
    if (literal && !/[$`*?\r\n]/.test(literal) && isReviewableCodePath(literal)) paths.add(literal);
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === ">" || token === ">>") add(tokens[i + 1]);
    if (i && !/^[|;&\n]$/.test(tokens[i - 1])) continue;
    const gitMove = token === "git" && tokens[i + 1] === "mv";
    if (!gitMove && !/^(?:Set-Content|Add-Content|Out-File|Remove-Item|New-Item|rm|touch|tee|cp|mv|sed|Copy-Item|Move-Item)$/i.test(token)) continue;
    const args = tokens.slice(i + (gitMove ? 2 : 1));
    const end = args.findIndex(arg => /^[|;&\n>]$|^>>$/.test(arg));
    if (end >= 0) args.length = end;
    const flag = args.findIndex(arg => /^-(?:literalpath|path|filepath)$/i.test(arg));
    const positional = args.filter(arg => !arg.startsWith("-"));
    if (token === "sed") { if (args.some(arg => /^-i|^--in-place(?:=|$)/.test(arg))) positional.slice(1).forEach(add); }
    else if (/^(?:rm|touch|tee)$/.test(token) || gitMove || token === "mv") positional.forEach(add);
    else if (/^(?:cp|Copy-Item|Move-Item)$/i.test(token)) {
      const dest = args.findIndex(arg => /^-Destination$/i.test(arg));
      add(dest < 0 ? positional.at(-1) : args[dest + 1]);
      if (/^Move-Item$/i.test(token)) add(flag < 0 ? positional[0] : args[flag + 1]);
    }
    else add(flag < 0 ? positional[0] : args[flag + 1]);
  }
  return [...paths];
}

export function beginCommandEdits(command: string, cwd: string, privateWorkspace: string, authorizedRoots: readonly string[], record: (change: FileChange) => void) {
  try {
    const canonical = (dir: string) => fs.realpathSync.native(dir);
    const root = canonical(cwd);
    const isolated = path.relative(root, canonical(privateWorkspace)) === "";
    const roots = [root, ...authorizedRoots.flatMap(dir => { try { return [canonical(dir)]; } catch { return []; } })];
    const targets = new Map<string, string>();
    for (const candidate of commandWriteTargets(command)) {
      const file = path.resolve(root, candidate);
      const allowed = roots.find(dir => {
        const rel = path.relative(dir, file);
        return rel && !path.isAbsolute(rel) && !rel.startsWith(".." + path.sep) && rel !== "..";
      });
      if (allowed) targets.set(file, allowed);
    }
    const before = isolated ? workspaceSources(root) : undefined;
    const explicit = [...targets].map(([file, dir]) => ({ file, dir, before: readSource(file, dir) }));
    return () => {
      try {
        const save = (file: string, old: string | null | undefined, updated: string | null | undefined) => {
          if (old === undefined || updated === undefined || old === updated) return;
          record({ path: path.relative(root, file).split(path.sep).join("/"), before: old, after: updated });
        };
        for (const target of explicit) save(target.file, target.before, readSource(target.file, target.dir));
        const after = before && workspaceSources(root);
        if (before && after) for (const file of new Set([...before.keys(), ...after.keys()])) {
          if (!targets.has(file)) save(file, before.has(file) ? before.get(file) : null, after.has(file) ? after.get(file) : null);
        }
      } catch { /* The directory may have gone away after execution. */ }
    };
  } catch { return undefined; }
}
