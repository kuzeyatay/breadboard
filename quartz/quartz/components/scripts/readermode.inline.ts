let isReaderMode = false

const notifyReaderMode = (targetOrigin = "*") => {
  if (window.parent === window) return
  window.parent.postMessage(
    { type: "second-brain:reader-mode", enabled: isReaderMode },
    targetOrigin,
  )
}

const emitReaderModeChangeEvent = (mode: "on" | "off") => {
  const event: CustomEventMap["readermodechange"] = new CustomEvent("readermodechange", {
    detail: { mode },
  })
  document.dispatchEvent(event)
  for (const button of document.getElementsByClassName("readermode")) {
    button.setAttribute("aria-pressed", String(mode === "on"))
  }
  notifyReaderMode()
}

// Answer again after host hydration or a full iframe load, when the initial
// navigation announcement may have preceded the dashboard's listener.
window.addEventListener("message", (event: MessageEvent) => {
  if (window.parent === window || event.source !== window.parent) return
  if (event.data?.type === "second-brain:reader-mode-request") notifyReaderMode(event.origin)
})

// The book button lives inside the explorer, which reader mode tucks away but reveals while it is
// hovered or holds keyboard focus. Right after the button turns reader mode on, both are still true,
// so the tree would stay out and nothing would visibly change. Tuck it anyway until the reader
// deliberately comes back: the pointer re-enters after leaving, or focus moves elsewhere.
const tuckExplorer = (button: Element) => {
  const sidebar = button.closest<HTMLElement>(".sidebar.left")
  if (!sidebar) return
  sidebar.dataset.readerTucked = ""
  let left = false
  const release = () => {
    delete sidebar.dataset.readerTucked
    sidebar.removeEventListener("pointerleave", onLeave)
    sidebar.removeEventListener("pointerenter", onEnter)
    sidebar.removeEventListener("focusin", onFocus)
    sidebar.removeEventListener("focusout", onFocusOut)
  }
  const onLeave = () => (left = true)
  const onEnter = () => left && release()
  const onFocus = (event: FocusEvent) => event.target !== button && release()
  const onFocusOut = (event: FocusEvent) => !sidebar.contains(event.relatedTarget as Node | null) && release()
  sidebar.addEventListener("pointerleave", onLeave)
  sidebar.addEventListener("pointerenter", onEnter)
  sidebar.addEventListener("focusin", onFocus)
  sidebar.addEventListener("focusout", onFocusOut)
  window.addCleanup(release)
}

document.addEventListener("nav", () => {
  const switchReaderMode = (event: Event) => {
    isReaderMode = !isReaderMode
    const newMode = isReaderMode ? "on" : "off"
    for (const sidebar of document.querySelectorAll<HTMLElement>(".sidebar.left[data-reader-tucked]")) delete sidebar.dataset.readerTucked
    if (isReaderMode && event.currentTarget instanceof Element) tuckExplorer(event.currentTarget)
    document.documentElement.setAttribute("reader-mode", newMode)
    emitReaderModeChangeEvent(newMode)
  }

  for (const readerModeButton of document.getElementsByClassName("readermode")) {
    readerModeButton.addEventListener("click", switchReaderMode)
    window.addCleanup(() => readerModeButton.removeEventListener("click", switchReaderMode))
  }

  // Set initial state
  document.documentElement.setAttribute("reader-mode", isReaderMode ? "on" : "off")
  emitReaderModeChangeEvent(isReaderMode ? "on" : "off")
})
