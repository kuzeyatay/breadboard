import esbuild from "esbuild"
import remarkParse from "remark-parse"
import remarkRehype from "remark-rehype"
import { Processor, unified } from "unified"
import { Root as MDRoot } from "mdast"
import { Root as HTMLRoot } from "hast"
import { MarkdownContent, ProcessedContent } from "../plugins/vfile"
import { PerfTimer } from "../util/perf"
import { read } from "to-vfile"
import { FilePath, QUARTZ, slugifyFilePath } from "../util/path"
import path from "path"
import fs from "fs"
import { aliasSlugsFromSource } from "../plugins/transformers/frontmatter"
import { rehypeNeutralizeInvalidTagNames } from "./sanitizeTagNames"
import { createTreeSpill, openTree, type SpilledTree } from "./treeSpill"
import workerpool, { Promise as WorkerPromise } from "workerpool"
import { QuartzLogger } from "../util/log"
import { trace } from "../util/trace"
import { BuildCtx, SlugIndex, WorkerSerializableBuildCtx } from "../util/ctx"
import { styleText } from "util"

export type QuartzMdProcessor = Processor<MDRoot, MDRoot, MDRoot>
export type QuartzHtmlProcessor = Processor<undefined, MDRoot, HTMLRoot>

type MutableMdNode = {
  type: string
  value?: unknown
  children?: MutableMdNode[]
}

function readableRawHtmlText(value: string): string {
  return value
    .replace(
      /<\s*\/\s*(?:td|th)\s*>\s*<\s*(?:td|th)\b[^>]*>/gi,
      " | ",
    )
    .replace(/<\s*br\b[^>]*\/?\s*>/gi, "\n")
    .replace(
      /<\s*\/\s*(?:address|article|blockquote|div|figcaption|figure|footer|h[1-6]|header|li|main|nav|ol|p|pre|section|table|tbody|tfoot|thead|tr|ul)\s*>/gi,
      "\n",
    )
    // The final alternative deliberately consumes an unterminated trailing tag
    // such as `</t`, which can occur in bounded document-extraction output.
    .replace(/<[^>]*(?:>|$)/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/** Replace raw HTML nodes with readable text for a one-file recovery retry.
 * The normal render path is unchanged. This fallback prevents one malformed
 * extracted table or truncated closing tag from aborting the global garden
 * publication while retaining the source's visible text. */
export function degradeRawHtmlNodesForRetry(tree: MDRoot): number {
  let degraded = 0
  const visitNode = (node: MutableMdNode): void => {
    if (!Array.isArray(node.children)) return
    node.children = node.children.map((child) => {
      if (child.type === "html" && typeof child.value === "string") {
        degraded += 1
        return {
          type: "text",
          value: readableRawHtmlText(child.value),
        }
      }
      visitNode(child)
      return child
    })
  }
  visitNode(tree as MutableMdNode)
  return degraded
}

export function createMdProcessor(ctx: BuildCtx): QuartzMdProcessor {
  const transformers = ctx.cfg.plugins.transformers

  return (
    unified()
      // base Markdown -> MD AST
      .use(remarkParse)
      // MD AST -> MD AST transforms
      .use(
        transformers.flatMap((plugin) => plugin.markdownPlugins?.(ctx) ?? []),
      ) as unknown as QuartzMdProcessor
    //  ^ sadly the typing of `use` is not smart enough to infer the correct type from our plugin list
  )
}

export function createHtmlProcessor(ctx: BuildCtx): QuartzHtmlProcessor {
  const transformers = ctx.cfg.plugins.transformers
  return (
    unified()
      // MD AST -> HTML AST
      .use(remarkRehype, { allowDangerousHtml: true })
      // HTML AST -> HTML AST transforms
      .use(transformers.flatMap((plugin) => plugin.htmlPlugins?.(ctx) ?? []))
      // Guarantee every element can be rendered, whatever raw HTML produced.
      .use(rehypeNeutralizeInvalidTagNames)
  )
}

function* chunks<T>(arr: T[], n: number) {
  for (let i = 0; i < arr.length; i += n) {
    yield arr.slice(i, i + n)
  }
}

async function transpileWorkerScript() {
  // transpile worker script
  const cacheFile = "./.quartz-cache/transpiled-worker.mjs"
  const fp = "./quartz/worker.ts"
  return esbuild.build({
    entryPoints: [fp],
    outfile: path.join(QUARTZ, cacheFile),
    bundle: true,
    keepNames: true,
    platform: "node",
    format: "esm",
    packages: "external",
    sourcemap: true,
    sourcesContent: false,
    plugins: [
      {
        name: "css-and-scripts-as-text",
        setup(build) {
          build.onLoad({ filter: /\.scss$/ }, (_) => ({
            contents: "",
            loader: "text",
          }))
          build.onLoad({ filter: /\.inline\.(ts|js)$/ }, (_) => ({
            contents: "",
            loader: "text",
          }))
        },
      },
    ],
  })
}

/** Text -> Markdown AST for one file, or `undefined` when it failed to parse. */
async function parseMarkdownFile(
  ctx: BuildCtx,
  processor: QuartzMdProcessor,
  fp: FilePath,
): Promise<MarkdownContent | undefined> {
  const { argv, cfg } = ctx
  try {
    const perf = new PerfTimer()
    const file = await read(fp)

    // strip leading and trailing whitespace
    file.value = file.value.toString().trim()

    // Text -> Text transforms
    for (const plugin of cfg.plugins.transformers.filter((p) => p.textTransform)) {
      file.value = plugin.textTransform!(ctx, file.value.toString())
    }

    // base data properties that plugins may use
    file.data.filePath = file.path as FilePath
    file.data.relativePath = path.posix.relative(argv.directory, file.path) as FilePath
    file.data.slug = slugifyFilePath(file.data.relativePath)

    const ast = processor.parse(file)
    const newAst = await processor.run(ast, file)

    if (argv.verbose) {
      console.log(`[markdown] ${fp} -> ${file.data.slug} (${perf.timeSince()})`)
    }
    return [newAst, file]
  } catch (err) {
    trace(`\nFailed to process markdown \`${fp}\``, err as Error)
    return undefined
  }
}

/** Markdown AST -> HTML AST for one file, or `undefined` when rendering failed. */
async function renderMarkdownFile(
  ctx: BuildCtx,
  processor: QuartzHtmlProcessor,
  [ast, file]: MarkdownContent,
): Promise<ProcessedContent | undefined> {
  try {
    const perf = new PerfTimer()
    const fileDataBeforeRender = structuredClone(file.data)
    const messageCountBeforeRender = file.messages.length
    let newAst: HTMLRoot
    try {
      // HTML transformers are allowed to mutate their input. Keep the
      // Markdown tree pristine so a malformed raw fragment can be retried
      // without any partial mutations from the failed first pass.
      newAst = await processor.run(structuredClone(ast) as MDRoot, file)
    } catch (initialError) {
      file.data = fileDataBeforeRender
      file.messages.length = messageCountBeforeRender
      const fallbackAst = structuredClone(ast) as MDRoot
      const degradedRawNodeCount = degradeRawHtmlNodesForRetry(fallbackAst)
      if (degradedRawNodeCount === 0) throw initialError
      try {
        newAst = await processor.run(fallbackAst, file)
        console.warn(
          `[quartz] Recovered malformed raw HTML in ${file.data.filePath ?? file.path} ` +
            `by rendering ${degradedRawNodeCount} raw node(s) as text.`,
        )
      } catch (fallbackError) {
        throw new AggregateError(
          [initialError, fallbackError],
          "HTML rendering failed before and after the malformed-raw-HTML fallback.",
        )
      }
    }

    if (ctx.argv.verbose) {
      console.log(`[html] ${file.data.slug} (${perf.timeSince()})`)
    }
    return [newAst, file]
  } catch (err) {
    trace(`\nFailed to process html \`${file.data.filePath}\``, err as Error)
    return undefined
  }
}

export function createFileParser(ctx: BuildCtx, fps: FilePath[]) {
  return async (processor: QuartzMdProcessor) => {
    const res: MarkdownContent[] = []
    for (const fp of fps) {
      const parsed = await parseMarkdownFile(ctx, processor, fp)
      if (parsed) res.push(parsed)
    }

    return res
  }
}

export function createMarkdownParser(ctx: BuildCtx, mdContent: MarkdownContent[]) {
  return async (processor: QuartzHtmlProcessor) => {
    const res: ProcessedContent[] = []
    for (const content of mdContent) {
      const rendered = await renderMarkdownFile(ctx, processor, content)
      if (rendered) res.push(rendered)
    }

    return res
  }
}

async function readAliasSlugs(fp: FilePath) {
  // Only the opening front matter contributes aliases. A scoped build
  // can include thousands of out-of-scope documents, some many MiB long.
  const file = await fs.promises.open(fp, "r")
  try {
    const bytes = Buffer.allocUnsafe(4096)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    const prefix = bytes.subarray(0, bytesRead)
    if (bytesRead >= 6 && !/^\uFEFF?---/.test(prefix.toString("utf8", 0, 6))) return []
    // gray-matter's default closing delimiter is a newline followed by
    // three dashes. For long, unterminated or short-read headers use the
    // original parser on the entire file. Positional reads kept offset 0.
    const close = prefix.indexOf("\n---")
    return aliasSlugsFromSource(close < 0 ? await file.readFile() : prefix.subarray(0, close + 4))
  } finally {
    await file.close()
  }
}

/**
 * Add the alias and permalink slugs declared by these files to `ctx.allSlugs`
 * without parsing them. The FrontMatter transformer does the same as each
 * file is parsed; this lets links resolve against files parsed later, or not
 * parsed at all in a scoped build.
 */
export async function registerAliasSlugs(ctx: BuildCtx, fps: FilePath[]) {
  const index = ctx.slugIndex = new SlugIndex(ctx.allSlugs)
  // Bound outstanding reads and retain deterministic input order even if
  // files complete out of order. Unreadable files are reported at parse time.
  for (const batch of chunks(fps, 8)) {
    const aliases = await Promise.all(batch.map(fp => readAliasSlugs(fp).catch(() => [])))
    for (const group of aliases) for (const slug of group) index.add(slug)
  }
}

/** Take one file all the way to HTML before reading the next. Save its
 * metadata immediately so a worker need not retain a chunk of trees. */
export function createFusedParser<T>(ctx: BuildCtx, fps: FilePath[], save: (page: ProcessedContent) => T) {
  return async (mdProcessor: QuartzMdProcessor, htmlProcessor: QuartzHtmlProcessor) => {
    const res: T[] = []
    for (const fp of fps) {
      const parsed = await parseMarkdownFile(ctx, mdProcessor, fp)
      if (!parsed) continue
      const rendered = await renderMarkdownFile(ctx, htmlProcessor, parsed)
      if (rendered) res.push(save(rendered))
    }

    return res
  }
}

const clamp = (num: number, min: number, max: number) =>
  Math.min(Math.max(Math.round(num), min), max)

// Math-heavy pages can still run to a few hundred megabytes.
const WORKER_MAX_OLD_SPACE_MB = 2048

// Starting a parser also compiles a worker and loads the transformer set.
// For up to three chunks the existing fused parser is cheaper. Scale up
// gradually on larger publications, respecting the configured upper bound.
const CHUNK_SIZE = 32
const FILES_PER_PARSER = 3 * CHUNK_SIZE

export function parserConcurrency(files: number, requested?: number): number {
  const limit = requested ?? clamp(files / 128, 1, 4)
  return Math.max(1, Math.min(limit, Math.ceil(files / FILES_PER_PARSER)))
}

export async function parseMarkdown(ctx: BuildCtx, fps: FilePath[]): Promise<ProcessedContent[]> {
  const { argv } = ctx
  const perf = new PerfTimer()
  const log = new QuartzLogger(argv.verbose)

  // Pool workers stay warm across chunks. Each chunk must be large
  // enough to amortise transferring the common build context.
  const concurrency = parserConcurrency(fps.length, ctx.argv.concurrency)

  const spill = createTreeSpill(ctx)
  ctx.treeSpill = spill ?? undefined

  let res: ProcessedContent[] = []
  log.start(`Parsing input files using ${concurrency} threads`)
  if (concurrency === 1) {
    try {
      res = await createFusedParser(
        ctx,
        fps,
        (page) => spill ? spill.stash(page) : page,
      )(createMdProcessor(ctx), createHtmlProcessor(ctx))
    } catch (error) {
      log.end()
      throw error
    }
  } else {
    await transpileWorkerScript()
    const pool = workerpool.pool("./quartz/bootstrap-worker.mjs", {
      minWorkers: "max",
      maxWorkers: concurrency,
      workerType: "thread",
      workerThreadOpts: {
        resourceLimits: { maxOldGenerationSizeMb: WORKER_MAX_OLD_SPACE_MB },
      },
    })
    const errorHandler = (err: any) => {
      console.error(err)
      process.exit(1)
    }

    const serializableCtx: WorkerSerializableBuildCtx = {
      buildId: ctx.buildId,
      argv: ctx.argv,
      allSlugs: ctx.allSlugs,
      allFiles: ctx.allFiles,
      incremental: ctx.incremental,
    }

    // The worker writes each page as soon as it is rendered. Assign
    // disjoint ranges up front, preserving the original input order even
    // when workers finish out of order or a file fails to parse.
    const chunkPromises: WorkerPromise<Array<ProcessedContent | SpilledTree>>[] = []
    let processedFiles = 0
    for (const chunk of chunks(fps, CHUNK_SIZE)) {
      const target = spill ? { directory: spill.directory, offset: chunkPromises.length * CHUNK_SIZE } : null
      chunkPromises.push(pool.exec("processChunk", [serializableCtx, chunk, target]))
    }

    const results: ProcessedContent[][] = await Promise.all(
      chunkPromises.map(async (promise) => {
        const result = await promise
        processedFiles += result.length
        log.updateText(`text->html ${styleText("gray", `${processedFiles}/${fps.length}`)}`)
        return result.map((page) => {
          if (Array.isArray(page)) return page
          if (!spill) throw new Error("Unexpected spilled page during watch mode")
          return openTree(spill.directory, page)
        })
      }),
    ).catch(errorHandler)

    res = results.flat()
    await pool.terminate()
  }

  // With --expose-gc the figure below is what the emitters actually inherit.
  ;(globalThis as { gc?: () => void }).gc?.()
  const memory = process.memoryUsage()
  const megabytes = (bytes: number) => `${Math.round(bytes / 1_048_576)} MB`
  log.end(
    `Parsed ${res.length} Markdown files in ${perf.timeSince()} ` +
      `(heap ${megabytes(memory.heapUsed)}, rss ${megabytes(memory.rss)}` +
      (spill ? `, trees spilled to ${spill.directory}` : "") +
      ")",
  )
  return res
}
