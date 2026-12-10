import { generatedVisualDashboardBaseUrl } from "./generatedVisualHost"
import {
  countWords, MAX_READING_SECTIONS, READING_FLUSH_MS, READING_IDLE_MS, shareVisibleTime,
} from "../../../../dashboard/src/lib/reading-dwell"

// Reading time per section of a Garden page, for Breadboard's guess at what
// the reader has already met. Time counts while the page is visible and the
// reader moved, scrolled, selected or typed in it within READING_IDLE_MS, and
// goes to the sections on screen in proportion to their visible words.
const SKIP = new Set(["index", "tags", "404", "static"])
const HEADINGS = "h1, h2, h3, h4"
const IGNORED = ".katex-mathml, script, style, noscript, button, .bb-page-understanding, .popover, [data-reading-ignore]"
const INPUTS = ["pointermove", "pointerdown", "wheel", "keydown", "touchstart", "scroll"] as const

interface Section { key: string; heading: string; words: number; start: Element | null }

function embeddedOrLocal(): boolean {
  if (window.self !== window.top) return true
  return /^(localhost|127(?:\.\d+){3}|\[::1\])$/i.test(window.location.hostname)
}

function mainArticle(): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>("article.popover-hint")].find(article => !article.closest(".popover")) ?? null
}

function readSections(article: HTMLElement): Section[] {
  const intro: Section = { key: "", heading: "", words: 0, start: null }
  const sections = [intro]
  let current = intro
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: node => node instanceof Element && node.matches(IGNORED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof HTMLElement && node.matches(HEADINGS)) {
      const heading = (node.textContent ?? "").replace(/\s+/g, " ").trim()
      current = { key: (node.id || `${node.tagName.toLowerCase()}-${sections.length}`).slice(0, 300), heading: heading.slice(0, 300), words: 0, start: node }
      sections.push(current)
    } else if (node.nodeType === Node.TEXT_NODE) {
      current.words += countWords(node.nodeValue ?? "")
    }
  }
  return intro.words > 0 ? sections : sections.slice(1)
}

/** Sections overlapping the viewport, found by binary search so book-length
 * pages measure a handful of headings per tick rather than all of them. */
function visibleSections(article: HTMLElement, sections: Section[]) {
  if (!sections.length) return []
  const box = article.getBoundingClientRect()
  const viewBottom = window.innerHeight
  const topOf = (index: number) => sections[index].start?.getBoundingClientRect().top ?? box.top
  let first = 0
  for (let low = 0, high = sections.length - 1; low <= high;) {
    const middle = (low + high) >> 1
    if (topOf(middle) <= 0) { first = middle; low = middle + 1 } else high = middle - 1
  }
  const visible: Array<Section & { visibleFraction: number }> = []
  for (let index = first; index < sections.length; index++) {
    const top = topOf(index)
    if (top >= viewBottom) break
    const bottom = index + 1 < sections.length ? topOf(index + 1) : box.bottom
    const height = bottom - top
    const overlap = Math.min(bottom, viewBottom) - Math.max(top, 0)
    if (height > 0 && overlap > 0) visible.push({ ...sections[index], visibleFraction: Math.min(1, overlap / height) })
  }
  return visible
}

document.addEventListener("nav", () => {
  const fullSlug = document.body.dataset.slug ?? ""
  const [gardenSlug, ...parts] = fullSlug.split("/")
  if (!gardenSlug || SKIP.has(gardenSlug) || !embeddedOrLocal()) return
  const source = `${gardenSlug}/${parts.join("/") || "index"}`
  const dashboard = generatedVisualDashboardBaseUrl(
    window.location.href, document.referrer, window.location.ancestorOrigins?.[0],
  )
  const pending = new Map<string, { heading: string; words: number; ms: number }>()
  let sections: Section[] | null = null
  let sectionsFor: HTMLElement | null = null
  let lastInput = Date.now()
  let lastTick = Date.now()
  let lastFlush = Date.now()
  let stopped = false

  const onInput = () => { lastInput = Date.now() }
  for (const type of INPUTS) window.addEventListener(type, onInput, { passive: true, capture: true })
  document.addEventListener("selectionchange", onInput)

  function flush() {
    lastFlush = Date.now()
    const report = [...pending].map(([key, entry]) => ({ key, heading: entry.heading, words: entry.words, ms: Math.round(entry.ms) }))
      .filter(section => section.ms >= 1)
    pending.clear()
    if (stopped || !report.length) return
    const title = document.querySelector("article.popover-hint h1")?.textContent?.trim() || document.title
    for (let start = 0; start < report.length; start += MAX_READING_SECTIONS) {
      void fetch(`${dashboard}/api/reading-dwell`, {
        method: "POST", credentials: "include", cache: "no-store", keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "garden", source, title, sections: report.slice(start, start + MAX_READING_SECTIONS) }),
      }).then(response => {
        // Signed out, or a Garden this reader cannot open: stop for this page.
        if ([401, 403, 404].includes(response.status)) stopped = true
      }).catch(() => {})
    }
  }

  const timer = window.setInterval(() => {
    const now = Date.now()
    const elapsed = Math.min(2_000, now - lastTick)
    lastTick = now
    if (document.visibilityState === "visible" && now - lastInput <= READING_IDLE_MS) {
      const article = mainArticle()
      if (article) {
        if (!sections || sectionsFor !== article) {
          sections = readSections(article)
          sectionsFor = article
        }
        for (const { section, ms } of shareVisibleTime(visibleSections(article, sections), elapsed)) {
          const entry = pending.get(section.key) ?? { heading: section.heading, words: section.words, ms: 0 }
          entry.ms += ms
          entry.words = section.words
          pending.set(section.key, entry)
        }
      }
    }
    if (now - lastFlush >= READING_FLUSH_MS) flush()
  }, 1_000)

  // Canonical refreshes replace the article's children without a navigation.
  const observer = new MutationObserver(changes => {
    if (changes.some(change => !(change.target as Element).closest?.(".bb-page-understanding, .popover"))) sections = null
  })
  const article = mainArticle()
  if (article) observer.observe(article, { childList: true, subtree: true, characterData: true })
  const onHide = () => { if (document.visibilityState === "hidden") flush() }
  document.addEventListener("visibilitychange", onHide)
  window.addEventListener("pagehide", flush)

  window.addCleanup(() => {
    flush()
    stopped = true
    window.clearInterval(timer)
    observer.disconnect()
    for (const type of INPUTS) window.removeEventListener(type, onInput, { capture: true })
    document.removeEventListener("selectionchange", onInput)
    document.removeEventListener("visibilitychange", onHide)
    window.removeEventListener("pagehide", flush)
  })
})
