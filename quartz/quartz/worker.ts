import sourceMapSupport from "source-map-support"
sourceMapSupport.install(options)
import cfg from "../quartz.config"
import { BuildCtx, WorkerSerializableBuildCtx } from "./util/ctx"
import { FilePath } from "./util/path"
import {
  createFileParser,
  createFusedParser,
  createHtmlProcessor,
  createMarkdownParser,
  createMdProcessor,
} from "./processors/parse"
import { options } from "./util/sourcemap"
import { MarkdownContent, ProcessedContent } from "./plugins/vfile"
import { storeTree, type SpilledTree } from "./processors/treeSpill"

// only called from worker thread
export async function parseMarkdown(
  partialCtx: WorkerSerializableBuildCtx,
  fps: FilePath[],
): Promise<MarkdownContent[]> {
  const ctx: BuildCtx = {
    ...partialCtx,
    cfg,
  }
  return await createFileParser(ctx, fps)(createMdProcessor(ctx))
}

// only called from worker thread: one chunk from text all the way to HTML, so
// the main thread only ever receives finished trees
export async function processChunk(
  partialCtx: WorkerSerializableBuildCtx,
  fps: FilePath[],
  target?: { directory: string; offset: number } | null,
): Promise<Array<ProcessedContent | SpilledTree>> {
  const ctx: BuildCtx = {
    ...partialCtx,
    cfg,
  }
  let sequence = target?.offset ?? 0
  return createFusedParser(ctx, fps, (page) => {
    if (target) return storeTree(target.directory, ++sequence, page)
    page[1].messages.length = 0
    return page
  })(createMdProcessor(ctx), createHtmlProcessor(ctx))
}

// only called from worker thread
export function processHtml(
  partialCtx: WorkerSerializableBuildCtx,
  mds: MarkdownContent[],
): Promise<ProcessedContent[]> {
  const ctx: BuildCtx = {
    ...partialCtx,
    cfg,
  }
  return createMarkdownParser(ctx, mds)(createHtmlProcessor(ctx))
}
