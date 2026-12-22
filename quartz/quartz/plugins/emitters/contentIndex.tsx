import { Root } from "hast"
import { Readable } from "node:stream"
import { GlobalConfiguration } from "../../cfg"
import { getDate } from "../../components/Date"
import { escapeHTML } from "../../util/escape"
import { FilePath, FullSlug, SimpleSlug, joinSegments, simplifySlug } from "../../util/path"
import { QuartzEmitterPlugin } from "../types"
import { toHtml } from "hast-util-to-html"
import { write } from "./helpers"
import { i18n } from "../../i18n"
import { isScopedBuild } from "../../util/scope"
import { fileOf } from "../../processors/treeSpill"
import { publicationMetadata } from "../../util/publicationMeta"

export type ContentIndexMap = Map<FullSlug, ContentDetails>
export type ContentDetails = {
  slug: FullSlug
  filePath: FilePath
  title: string
  links: SimpleSlug[]
  tags: string[]
  knowledgeType?: string
  breadboardType?: string
  generatedNoteType?: string
  sourceType?: string
  sourceFile?: string
  sourceDocument?: string
  flagColor?: string
  locations?: string[]
  content: string
  wordCount?: number
  readingTimeMs?: number
  richContent?: string
  date?: Date
  description?: string
  /** Runtime-only authenticated library entries; never emitted into the static index. */
  gardenFileId?: string
  gardenFileKind?: "file" | "folder"
  /** The Garden file a generated text note stands for (Spaces documents); the file is what opens. */
  gardenFileMirror?: string
}

// Serialize in the same property order as JSON.stringify, including
// integer-like slugs. Keep at most a small batch plus one note in memory
// instead of materializing a library-sized JSON string and UTF-8 Buffer.
function indexStream(index: Record<string, ContentDetails>, metadata: boolean) {
  function* chunks() {
    let batch = "{"
    let comma = ""
    for (const slug of Object.keys(index)) {
      const item = index[slug]
      let value = item
      if (metadata) {
        const { content, richContent: _html, ...details } = item
        const { words, readingTimeMs } = publicationMetadata([content])
        value = { ...details, content: "", wordCount: words, readingTimeMs }
      }
      batch += comma + JSON.stringify(slug) + ":" + JSON.stringify(value)
      comma = ","
      if (batch.length >= 128 * 1024) {
        yield Buffer.from(batch)
        batch = ""
      }
    }
    yield Buffer.from(batch + "}")
  }
  return Readable.from(chunks(), { objectMode: false })
}

interface Options {
  enableSiteMap: boolean
  enableRSS: boolean
  rssLimit?: number
  rssFullHtml: boolean
  rssSlug: string
  includeEmptyFiles: boolean
}

const defaultOptions: Options = {
  enableSiteMap: true,
  enableRSS: true,
  rssLimit: 10,
  rssFullHtml: false,
  rssSlug: "index",
  includeEmptyFiles: true,
}

function generateSiteMap(cfg: GlobalConfiguration, idx: ContentIndexMap): string {
  const base = cfg.baseUrl ?? ""
  const createURLEntry = (slug: SimpleSlug, content: ContentDetails): string => `<url>
    <loc>https://${joinSegments(base, encodeURI(slug))}</loc>
    ${content.date && `<lastmod>${content.date.toISOString()}</lastmod>`}
  </url>`
  const urls = Array.from(idx)
    .map(([slug, content]) => createURLEntry(simplifySlug(slug), content))
    .join("")
  return `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${urls}</urlset>`
}

function generateRSSFeed(cfg: GlobalConfiguration, idx: ContentIndexMap, limit?: number): string {
  const base = cfg.baseUrl ?? ""

  const createURLEntry = (slug: SimpleSlug, content: ContentDetails): string => `<item>
    <title>${escapeHTML(content.title)}</title>
    <link>https://${joinSegments(base, encodeURI(slug))}</link>
    <guid>https://${joinSegments(base, encodeURI(slug))}</guid>
    <description><![CDATA[ ${content.richContent ?? content.description} ]]></description>
    <pubDate>${content.date?.toUTCString()}</pubDate>
  </item>`

  const items = Array.from(idx)
    .sort(([_, f1], [__, f2]) => {
      if (f1.date && f2.date) {
        return f2.date.getTime() - f1.date.getTime()
      } else if (f1.date && !f2.date) {
        return -1
      } else if (!f1.date && f2.date) {
        return 1
      }

      return f1.title.localeCompare(f2.title)
    })
    .map(([slug, content]) => createURLEntry(simplifySlug(slug), content))
    .slice(0, limit ?? idx.size)
    .join("")

  return `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0">
    <channel>
      <title>${escapeHTML(cfg.pageTitle)}</title>
      <link>https://${base}</link>
      <description>${!!limit ? i18n(cfg.locale).pages.rss.lastFewNotes({ count: limit }) : i18n(cfg.locale).pages.rss.recentNotes} on ${escapeHTML(
        cfg.pageTitle,
      )}</description>
      <generator>Quartz -- quartz.jzhao.xyz</generator>
      ${items}
    </channel>
  </rss>`
}

export const ContentIndex: QuartzEmitterPlugin<Partial<Options>> = (opts) => {
  opts = { ...defaultOptions, ...opts }
  return {
    name: "ContentIndex",
    async *emit(ctx, content) {
      const cfg = ctx.cfg.configuration
      const linkIndex: ContentIndexMap = new Map()
      const toStringArray = (value: unknown): string[] =>
        Array.isArray(value)
          ? value.filter((item): item is string => typeof item === "string")
          : typeof value === "string" && value.length > 0
            ? [value]
            : []

      for (const entry of content) {
        const file = fileOf(entry)
        const slug = file.data.slug!
        const relativePath = String(file.data.relativePath ?? "").replace(/\\/g, "/")
        const pathSegments = relativePath.split("/").filter(Boolean)
        if (pathSegments.includes(".breadboard")) continue
        const date = getDate(ctx.cfg.configuration, file.data) ?? new Date()
        const fm = file.data.frontmatter as Record<string, unknown> | undefined
        if (opts?.includeEmptyFiles || (file.data.text && file.data.text !== "")) {
          linkIndex.set(slug, {
            slug,
            filePath: file.data.relativePath!,
            title: file.data.frontmatter?.title!,
            links: file.data.links ?? [],
            tags: file.data.frontmatter?.tags ?? [],
            knowledgeType: typeof fm?.knowledge_type === "string" ? fm.knowledge_type : undefined,
            breadboardType:
              typeof fm?.breadboardType === "string"
                ? fm.breadboardType
                : typeof fm?.breadboard_type === "string"
                  ? fm.breadboard_type
                  : undefined,
            generatedNoteType:
              typeof fm?.generated_note_type === "string" ? fm.generated_note_type : undefined,
            sourceType: typeof fm?.source_type === "string" ? fm.source_type : undefined,
            sourceFile: typeof fm?.source_file === "string" ? fm.source_file : undefined,
            sourceDocument:
              typeof fm?.source_document === "string" ? fm.source_document : undefined,
            flagColor: typeof fm?.flag_color === "string" ? fm.flag_color : undefined,
            gardenFileMirror: typeof fm?.garden_file_id === "string" ? fm.garden_file_id : undefined,
            locations: toStringArray(fm?.locations),
            content: file.data.text ?? "",
            richContent: opts?.rssFullHtml
              ? escapeHTML(toHtml(entry[0] as Root, { allowDangerousHtml: true }))
              : undefined,
            date: date,
            description: file.data.description ?? "",
          })
        }
      }

      // A scoped build indexes only its own pages. The publisher merges this
      // partial index into the previous site-wide one; the sitemap and feed
      // have no such merge, so they are carried over unchanged.
      const scoped = isScopedBuild(ctx.argv.scope)
      if (opts?.enableSiteMap && !scoped) {
        yield write({
          ctx,
          content: generateSiteMap(cfg, linkIndex),
          slug: "sitemap" as FullSlug,
          ext: ".xml",
        })
      }

      if (opts?.enableRSS && !scoped) {
        yield write({
          ctx,
          content: generateRSSFeed(cfg, linkIndex, opts.rssLimit),
          slug: (opts?.rssSlug ?? "index") as FullSlug,
          ext: ".xml",
        })
      }

      const fp = joinSegments("static", "contentIndex") as FullSlug
      const simplifiedIndex = Object.fromEntries(
        Array.from(linkIndex).map(([slug, content]) => {
          // remove description and from content index as nothing downstream
          // actually uses it. we only keep it in the index as we need it
          // for the RSS feed
          delete content.description
          delete content.date
          return [slug, content]
        }),
      )

      yield write({
        ctx,
        content: indexStream(simplifiedIndex, false),
        slug: fp,
        ext: ".json",
      })
      // Browsing the explorer needs metadata, not every note's full text.
      // Keep the full index above for on-demand search and older publications.
      yield write({
        ctx,
        content: indexStream(simplifiedIndex, true),
        slug: "static/contentMetadata" as FullSlug,
        ext: ".json",
      })
    },
    externalResources: (ctx) => {
      if (opts?.enableRSS) {
        return {
          additionalHead: [
            <link
              rel="alternate"
              type="application/rss+xml"
              title="RSS Feed"
              href={`https://${ctx.cfg.configuration.baseUrl}/index.xml`}
            />,
          ],
        }
      }
    },
  }
}
