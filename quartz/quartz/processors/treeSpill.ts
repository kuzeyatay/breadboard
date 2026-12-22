import fs from "fs"
import path from "path"
import { Root as HTMLRoot } from "hast"
import { ProcessedContent } from "../plugins/vfile"
import { BuildCtx } from "../util/ctx"

/**
 * Rendered HTML trees are by far the largest thing a build holds: a
 * KaTeX-heavy page expands to megabytes of nodes, and a garden of several
 * thousand such pages does not fit in one V8 heap. Only the page emitter needs
 * a file's own tree, and only while it renders that page; every other consumer
 * reads `vfile.data`. So once a file is parsed its tree is written to disk and
 * the in-memory entry keeps just the VFile. Index 0 of the entry is an
 * accessor that reads the tree back on demand, which keeps `[tree, file]`
 * destructuring working unchanged wherever a tree is genuinely needed.
 */
export interface TreeSpill {
  readonly directory: string
  stash(content: ProcessedContent): ProcessedContent
  dispose(): void
}

export const SPILL_DIRECTORY_NAME = ".quartz-tree-spill"

/** Only metadata crosses the worker boundary. Each input chunk owns a
 * disjoint range of sequence numbers in the private publication directory. */
export interface SpilledTree {
  sequence: number
  file: ProcessedContent[1]
  hasHtmlAst: boolean
}

export function storeTree(directory: string, sequence: number, content: ProcessedContent): SpilledTree {
  const [tree, file] = content
  const serialized = JSON.stringify(tree)
  fs.writeFileSync(path.join(directory, `${sequence}.json`), serialized)
  if (process.env.QUARTZ_MEMORY_DEBUG) {
    const keys = Object.entries(file.data as Record<string, unknown>)
      .filter(([key]) => key !== "htmlAst")
      .map(([key, value]) => `${key}=${JSON.stringify(value)?.length ?? 0}`)
      .join(" ")
    const fileKeys = Object.entries(file as unknown as Record<string, unknown>)
      .filter(([key]) => key !== "data" && key !== "value")
      .map(([key, value]) => {
        try {
          return `${key}=${JSON.stringify(value)?.length ?? 0}`
        } catch {
          return `${key}=?`
        }
      })
      .join(" ")
    console.log(
      `[memory] ${file.data.slug}: tree ${serialized.length} B, ` +
        `source ${String(file.value).length} B, messages ${file.messages.length} | ${keys} | ${fileKeys}`,
    )
  }
  // Math errors retain paths to the root and Obsidian keeps a second
  // reference for transclusion. Both would copy the tree back to the parent.
  const hasHtmlAst = !!file.data.htmlAst
  if (hasHtmlAst) Reflect.deleteProperty(file.data, "htmlAst")
  file.messages.length = 0
  return { sequence, file, hasHtmlAst }
}

export function openTree(directory: string, { sequence, file, hasHtmlAst }: SpilledTree): ProcessedContent {
  const treePath = path.join(directory, `${sequence}.json`)
  const load = (): HTMLRoot => JSON.parse(fs.readFileSync(treePath, "utf8")) as HTMLRoot
  const entry = [undefined, file] as unknown as ProcessedContent
  Object.defineProperty(entry, 0, { enumerable: true, configurable: true, get: load })
  // ObsidianFlavoredMarkdown keeps the same tree on `data.htmlAst` for
  // transclusion; that reference would pin the tree in memory regardless.
  if (hasHtmlAst) {
    Object.defineProperty(file.data, "htmlAst", {
      enumerable: true,
      configurable: true,
      get: load,
    })
  }
  return entry
}

export function createTreeSpill(ctx: BuildCtx): TreeSpill | null {
  const { argv } = ctx
  // Watch mode keeps trees resident: partial rebuilds hand them straight back
  // to the emitters and never hold a whole large garden.
  if (argv.watch || argv.serve) return null
  const directory = path.join(argv.output, SPILL_DIRECTORY_NAME)
  fs.rmSync(directory, { recursive: true, force: true })
  fs.mkdirSync(directory, { recursive: true })
  let sequence = 0
  return {
    directory,
    stash(content) {
      return openTree(directory, storeTree(directory, ++sequence, content))
    },
    dispose() {
      fs.rmSync(directory, { recursive: true, force: true })
    },
  }
}

/** The VFile half of an entry without touching (and possibly loading) its tree. */
export function fileOf(content: ProcessedContent) {
  return content[1]
}
