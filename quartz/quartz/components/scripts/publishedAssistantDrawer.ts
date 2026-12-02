import { dispatchMapAction, MAP_CHANGED, MAP_REQUEST } from "../../../../dashboard/src/lib/topology-assistant-bridge"
import { generatedVisualDashboardBaseUrl } from "./generatedVisualHost"

/** Embedded readers already have the Explore drawer in their parent. A published reader loads the same drawer on demand. */
export function connectAssistantDrawer(root: HTMLElement, useLegacyPanel?: () => void) {
  const embedded = window.parent !== window
  root.hidden = embedded
  const inferred = generatedVisualDashboardBaseUrl(location.href, document.referrer, location.ancestorOrigins?.[0])
  const dashboard = !embedded && root.dataset.dashboard ? new URL(root.dataset.dashboard).origin : inferred
  const toggle = root.querySelector<HTMLButtonElement>(".breadboard-ai-toggle")
  let frame: HTMLIFrameElement | undefined
  let ready = false
  let legacy = false
  let watchdog = 0
  let pending: object[] = []
  const peer = () => embedded ? window.parent : frame?.contentWindow
  const changed = () => peer()?.postMessage({ type: MAP_CHANGED }, dashboard)
  function open(message?: object) {
    if (!frame) {
      frame = document.createElement("iframe")
      frame.title = "Assistant"
      frame.className = "published-assistant-drawer"
      const url = new URL("/garden/assistant-frame", dashboard)
      url.searchParams.set("theme", document.documentElement.getAttribute("saved-theme") === "dark" ? "dark" : "light")
      frame.src = url.href
      root.append(frame)
      // Older dashboard deployments lack the shared frame. Their page-scoped API still works.
      if (useLegacyPanel) watchdog = window.setTimeout(() => {
        if (ready || !frame) return
        const wasOpen = !frame.hidden
        legacy = true
        frame.remove()
        frame = undefined
        document.documentElement.style.removeProperty("--published-drawer-space")
        if (toggle) toggle.hidden = false
        useLegacyPanel()
        if (wasOpen) toggle?.click()
      }, 15000)
    }
    frame.hidden = false
    if (toggle) { toggle.hidden = ready; toggle.setAttribute("aria-expanded", "true") }
    document.documentElement.style.setProperty("--published-drawer-space", frame.style.getPropertyValue("--published-drawer-width") || "520px")
    if (message) {
      if (ready) peer()?.postMessage(message, dashboard)
      else pending.push(message)
    }
  }
  const close = () => {
    if (frame) frame.hidden = true
    document.documentElement.style.removeProperty("--published-drawer-space")
    if (toggle) { toggle.hidden = false; toggle.setAttribute("aria-expanded", "false"); toggle.focus() }
  }
  const receive = (event: MessageEvent) => {
    if (event.source !== peer() || event.origin !== dashboard) return
    const data = event.data
    if (data?.type === MAP_REQUEST && data.action) {
      const reply = dispatchMapAction(data.action)
      event.ports[0]?.postMessage(reply)
      event.ports[0]?.close()
    }
    if (!frame) return
    if (data?.type === "breadboard:drawer-ready") {
      ready = true
      window.clearTimeout(watchdog)
      if (toggle && !frame.hidden) toggle.hidden = true
      peer()?.postMessage({ type: "breadboard:drawer-page", slug: root.dataset.page, title: root.dataset.title,
        graph: (window as Window & { __breadboardGraphContext?: unknown }).__breadboardGraphContext,
        content: document.querySelector("article")?.innerText.slice(0, 32000) }, dashboard)
      for (const item of pending) peer()?.postMessage(item, dashboard)
      pending = []
    } else if (data?.type === "breadboard:drawer-close") close()
    else if (data?.type === "breadboard:drawer-width" && Number.isFinite(data.width)) {
      const width = Math.max(480, Math.min(680, data.width)) + "px"
      frame.style.setProperty("--published-drawer-width", width)
      if (!frame.hidden) document.documentElement.style.setProperty("--published-drawer-space", width)
    } else if (data?.type === "second-brain:assistant-chat-link") {
      window.dispatchEvent(new CustomEvent("breadboard:assistant-chat-link", { detail: data }))
    }
  }
  const click = (event: Event) => {
    if (legacy) return
    event.stopImmediatePropagation()
    if (frame && !frame.hidden) close()
    else open()
  }
  const handoff = (event: Event) => {
    const detail = (event as CustomEvent).detail
    if (legacy) return
    let clientToken: string | undefined
    if (detail?.chatLink?.surface === "page") {
      try {
        const key = "breadboard-ai:" + root.dataset.garden + ":" + root.dataset.page
        const stored = JSON.parse(sessionStorage.getItem(key) || "null")
        if (stored && String(stored.sessionId) === detail.chatLink.chatId) clientToken = stored.clientToken
      } catch { /* Signed-in readers can reopen their own saved conversations. */ }
    }
    event.stopImmediatePropagation()
    open({ ...detail, clientToken, type: event.type.replace("breadboard:", "second-brain:"), pageSlug: root.dataset.page })
  }
  const events = ["breadboard:assistant-open-chat", "breadboard:assistant-ask-here", "breadboard:assistant-investigate-topology"]
  if (!embedded) {
    toggle?.addEventListener("click", click, true)
    for (const name of events) window.addEventListener(name, handoff, true)
  }
  window.addEventListener("message", receive)
  window.addEventListener(MAP_CHANGED, changed)
  window.addCleanup(() => {
    window.clearTimeout(watchdog)
    document.documentElement.style.removeProperty("--published-drawer-space")
    frame?.remove()
    toggle?.removeEventListener("click", click, true)
    for (const name of events) window.removeEventListener(name, handoff, true)
    window.removeEventListener("message", receive)
    window.removeEventListener(MAP_CHANGED, changed)
  })
}
