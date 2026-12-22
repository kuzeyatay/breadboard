// Source files and build recipes can be reviewed as code. Generic data,
// documents, credentials and generated dependency trees do not qualify.
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|pyi?|ipy|rs|go|java|kts?|swift|[cmh]|hh|[ch]pp|cc|cxx|cs|fsx?|vb|rb|php|scala|groovy|dart|lua|pl|pm|r|jl|hs|ml[i]?|clj[cs]?|exs?|erl|hrl|lisp|el|vim|zig|nim|sol|asm|s|v|sv|vhd[l]?|ino|sh|bash|zsh|fish|ps[m]?1|cmd|bat|sql|graphql|gql|proto|html?|css|scss|sass|less|vue|svelte|astro|cmake|gradle|mk|tf|nix|cu|cuh|wasm\.wat|wat|ipynb)$/i;
const BUILD_FILE = /^(?:Dockerfile(?:\.[\w-]+)?|Containerfile|Makefile|GNUmakefile|CMakeLists\.txt|Jenkinsfile|Rakefile|Gemfile|build\.gradle\.kts|package\.json|tsconfig(?:\.[\w-]+)?\.json|Cargo\.toml|pyproject\.toml|go\.mod)$/i;

export function isReviewableCodePath(path: string): boolean {
  const segments = path.replaceAll("\\", "/").split("/");
  if (segments.some(s => /^(?:\.git|\.breadboard|node_modules|\.venv|__pycache__|\.next)$/i.test(s))) return false;
  const name = segments.at(-1) ?? "";
  return SOURCE_EXTENSION.test(name) || BUILD_FILE.test(name);
}

export interface ReviewFile {
  path: string;
  status: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  binary?: boolean;
}

export interface ChatEditFile extends ReviewFile {
  id: number;
  clientMessageId: string;
  canUndo?: boolean;
}

export interface LiveCodeChanges {
  filesChanged: number;
  additions: number | null;
  deletions: number | null;
}
