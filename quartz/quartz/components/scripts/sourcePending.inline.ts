// Inside Breadboard, a source note (garden/.../sources/<note>) is covered by its original: the PDF
// viewer, a player, or the Word view. This runs in <head>, before first paint, and keeps the note's
// text hidden until the dashboard opens that viewer or answers that there is none (a link source).
// It goes by the address, so pages built before this existed are covered too.
import { quartzSourceNote } from "../../../../dashboard/src/lib/quartz-source-note"

const root = document.documentElement
const embedded = window.parent !== window
if (embedded) root.classList.add("sb-embedded")
let markedPage: string | undefined
const mark = (path: string) => {
  const note = quartzSourceNote(path)
  const page = note ? `${note.cluster}/${note.slug}` : ""
  // A second visit to the current URL can morph its body. Keep the host's decision
  // to show the article if this source has no original.
  if (page !== markedPage) root.classList.toggle("sb-source-pending", embedded && Boolean(note))
  markedPage = page
}
mark(location.pathname)
// Before the next page is swapped in, so its text never shows.
document.addEventListener("prenav", event => {
  const url = (event as CustomEvent<{ url?: string }>).detail?.url
  if (url) mark(new URL(url, location.href).pathname)
})
window.addEventListener("message", event => {
  if (event.source === window.parent && event.data?.type === "second-brain:source-none" &&
      (!event.data.slug || event.data.slug === document.body?.dataset.slug)) root.classList.remove("sb-source-pending")
})
