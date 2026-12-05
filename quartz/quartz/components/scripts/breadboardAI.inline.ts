import { connectAssistantDrawer } from "./publishedAssistantDrawer"
import { normalizeQuartzChatLink } from "../../../../dashboard/src/lib/quartz-chat-link"
// Client logic for the Breadboard Quartz page AI panel.
//
// Talks ONLY to the Breadboard dashboard API (never Hermes directly). Streams the
// answer over SSE, supports abort, page-scoped session continuity (persisted in
// sessionStorage), and clear error/reconnect states. No secrets, no Hermes
// URL — everything sensitive stays server-side.

import { createAssistantWidgetHost } from "./assistantWidgets"
import { replyCodeFiles } from "../../../../dashboard/src/lib/agent-edits/turn-review"
import { formatAssistantModelChangeName } from "../../../../dashboard/src/lib/ai-models"
import { mountChatLensRail } from "../../../../dashboard/src/lib/chat-lens-rail"
import { animateSentBubble } from "../../../../dashboard/src/lib/sent-message-entrance"

interface SessionState {
  sessionId: string | number | null
  clientToken: string | null
  model: string | null
  effort: string | null
  modelChanges?: Record<string, string[]>
}

interface QuartzAssistantPreferences {
  model?: unknown
  reasoningEffort?: unknown
  userPreference?: unknown
  switches?: { codeChangeWidgets?: boolean }
}

interface QuartzSessionItem {
  id: string | number
  title: string
  updatedAt: string
  active: boolean
  responseStartedAt?: string
  messages: Array<{
    role?: unknown
    content?: unknown
    status?: unknown
    createdAt?: unknown
    uiResources?: unknown[]
    clientMessageId?: string
    id?: string
    verification?: Record<string, unknown>
    metadata?: { verification?: Record<string, unknown>; modelChangeLabels?: string[]; modelChangeLabel?: string; progressNotes?: unknown }
  }>
}

interface QuartzCommandItem {
  id: string
  kind: "skill" | "mcp" | "prompt"
  slug: string
  token: string
  name: string
  description: string
  enabled?: boolean
  healthy?: boolean
  unavailableReason?: string
}

interface QuartzTextSelection {
  highlightId?: string
  text: string
}

interface QuartzTopologyInvestigationEvent {
  prompt?: unknown
}

// Mirrors the dashboard's slash-command token grammar: one or more leading
// "/token" selectors, each followed by whitespace or end of text.
const LEADING_COMMAND_RUN = /^(?:\/[a-z0-9][a-z0-9_.:-]*(?:\s+|$))+/i

function setupPanel(root: HTMLElement) {
  // The embedding dashboard owns that view's sole Assistant. Keep this root
  // fail-closed there; it is the visible entry point only on a directly opened
  // published Quartz page.
  if (window.parent !== window) return
  root.hidden = false

  const dashboard = root.dataset.dashboard || "http://localhost:3000"
  const gardenId = root.dataset.garden || ""
  const pageSlug = root.dataset.page || ""
  const pageTitle = root.dataset.title || pageSlug

  const toggle = root.querySelector<HTMLButtonElement>(".breadboard-ai-toggle")
  const panel = root.querySelector<HTMLElement>(".breadboard-ai-panel")
  const closeBtn = root.querySelector<HTMLButtonElement>(".breadboard-ai-close")
  const messages = root.querySelector<HTMLElement>(".breadboard-ai-messages")
  const rail = root.querySelector<HTMLElement>(".breadboard-ai-rail")
  const railTrack = root.querySelector<HTMLElement>(".breadboard-ai-rail-track")
  const railLabel = root.querySelector<HTMLElement>(".breadboard-ai-rail-label")
  const form = root.querySelector<HTMLFormElement>(".breadboard-ai-composer")
  const input = root.querySelector<HTMLTextAreaElement>(".breadboard-ai-input")
  const sendBtn = root.querySelector<HTMLButtonElement>(".breadboard-ai-send")
  const stopBtn = root.querySelector<HTMLButtonElement>(".breadboard-ai-stop")
  const errorBox = root.querySelector<HTMLElement>(".breadboard-ai-error")
  const commandButton = root.querySelector<HTMLButtonElement>(".breadboard-ai-command-button")
  const commandHub = root.querySelector<HTMLElement>(".breadboard-ai-command-hub")
  const commandSearch = root.querySelector<HTMLInputElement>(".breadboard-ai-command-search")
  const commandResults = root.querySelector<HTMLElement>(".breadboard-ai-command-results")
  const commandStatus = root.querySelector<HTMLElement>(".breadboard-ai-command-status")
  const commandClose = root.querySelector<HTMLButtonElement>(".breadboard-ai-command-close")
  const commandTabs = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-command-tab]"))
  const activity = root.querySelector<HTMLElement>(".breadboard-ai-activity")
  const activityTitle = root.querySelector<HTMLElement>(".breadboard-ai-activity-title")
  const activityToggle = root.querySelector<HTMLButtonElement>(".breadboard-ai-activity-toggle")
  const activityList = root.querySelector<HTMLOListElement>(".breadboard-ai-activity-list")
  const permissionBox = root.querySelector<HTMLElement>(".breadboard-ai-permission")
  const evidenceBox = root.querySelector<HTMLDetailsElement>(".breadboard-ai-evidence")
  const evidenceBody = root.querySelector<HTMLElement>(".breadboard-ai-evidence-body")
  const pageName = root.querySelector<HTMLElement>(".breadboard-ai-page-name")
  const newChatBtn = root.querySelector<HTMLButtonElement>(".breadboard-ai-new")
  const temporaryToggle = root.querySelector<HTMLButtonElement>(".breadboard-ai-temporary")
  const temporaryCheck = root.querySelector<SVGPathElement>(".breadboard-ai-temporary-check")
  const temporaryBanner = root.querySelector<HTMLElement>(".breadboard-ai-temporary-banner")
  const historyToggle = root.querySelector<HTMLButtonElement>(".breadboard-ai-history-toggle")
  const historyBox = root.querySelector<HTMLElement>(".breadboard-ai-history")
  const historyStatus = root.querySelector<HTMLElement>(".breadboard-ai-history-status")
  const historyList = root.querySelector<HTMLUListElement>(".breadboard-ai-history-list")
  const intelligence = root.querySelector<HTMLElement>(".breadboard-ai-intelligence")
  const modelSelect = root.querySelector<HTMLSelectElement>(".breadboard-ai-model")
  const effortSelect = root.querySelector<HTMLSelectElement>(".breadboard-ai-effort")
  const selectionContext = root.querySelector<HTMLElement>(".breadboard-ai-selection-context")
  const selectionQuote = root.querySelector<HTMLElement>(".breadboard-ai-selection-quote")
  const selectionCancel = root.querySelector<HTMLButtonElement>(".breadboard-ai-selection-cancel")
  if (!toggle || !panel || !messages || !form || !input || !sendBtn || !stopBtn || !errorBox) return

  if (pageName) pageName.textContent = pageTitle

  const storageKey = `breadboard-ai:${gardenId}:${pageSlug}`
  const state: SessionState = loadState()
  let temporaryChat = false
  let chatBeforeTemporary: SessionState | null = null
  let abortController: AbortController | null = null
  let commandItems: QuartzCommandItem[] = []
  let activeCommandIndex = 0
  let activeCommandTab: QuartzCommandItem["kind"] = "skill"
  let intelligenceLoaded = false
  let codeChangeWidgets = false
  let preferencesRequest: Promise<QuartzAssistantPreferences | null> | undefined
  let modelChangeWrites: Promise<unknown> = Promise.resolve()
  let activeTextSelection: QuartzTextSelection | null = null
  // Every async viewer belongs to the page/session selection that created it.
  // Quartz SPA navigation replaces the DOM without stopping server work, so a
  // generation prevents the old viewer from repainting the new page when its
  // next buffered event arrives.
  let viewGeneration = 0
  let disposed = false
  const suggestions = root.querySelector<HTMLElement>(".breadboard-ai-suggestions")
  let suggestionRequest: AbortController | undefined
  let suggestionTimer: number | undefined
  function clearSuggestions() {
    window.clearTimeout(suggestionTimer)
    suggestionRequest?.abort()
    if (suggestions) { suggestions.replaceChildren(); suggestions.hidden = true }
  }
  function refreshSuggestions() {
    clearSuggestions()
    if (!suggestions || temporaryChat || panel!.hidden || document.hidden || disposed || activeTextSelection) return
    const draft = input!.value
    if (draft ? draft.trim().length < 4 : messages!.childElementCount > 0) return
    const controller = new AbortController()
    suggestionRequest = controller
    suggestionTimer = window.setTimeout(async () => {
      try {
        const response = await fetch(dashboard+"/api/quartz-ai/chat",{method:"POST",credentials:"include",signal:controller.signal,
          headers:{"Content-Type":"application/json"},body:JSON.stringify({suggestionsOnly:true,draft,context:{gardenId,pageSlug,pageTitle,
            visiblePageContent:(document.querySelector("article")?.textContent || "").slice(0,12000)}})})
        if (!response.ok) return
        const data = await response.json()
        if (controller.signal.aborted || disposed || temporaryChat || panel!.hidden || input!.value!==draft) return
        const items:unknown[] = draft ? [data.completion] : Array.isArray(data.prompts) ? data.prompts : []
        for (const item of items) {
          if (typeof item!=="string" || !item.trim()) continue
          const button=document.createElement("button")
          button.type="button"
          button.textContent=item
          button.addEventListener("click",()=>{
            input!.value=draft+item
            clearSuggestions()
            input!.focus()
          })
          suggestions.append(button)
        }
        suggestions.hidden=suggestions.childElementCount===0
      } catch { /* A suggestion is optional while the page is open. */ }
    },draft?700:100)
  }
  input.addEventListener("input",refreshSuggestions)
  document.addEventListener("visibilitychange",refreshSuggestions)
  const activityEntries = new Map<string, { label: string; detail?: string; status: string }>()

  function loadState(): SessionState {
    const defaults: SessionState = { sessionId: null, clientToken: null, model: null, effort: null }
    let restored = defaults
    try {
      const raw = sessionStorage.getItem(storageKey)
      if (raw) restored = { ...defaults, ...(JSON.parse(raw) as Partial<SessionState>) }
    } catch {
      /* ignore */
    }
    return restored
  }
  function saveState() {
    try {
      if (temporaryChat) {
        // Like Terminal, a temporary chat leaves no restore pointer behind.
        sessionStorage.removeItem(storageKey)
        return
      }
      sessionStorage.setItem(storageKey, JSON.stringify(state))
      if (state.sessionId !== null) {
        sessionStorage.setItem(
          `${storageKey}:chat:${state.sessionId}`,
          JSON.stringify({ model: state.model, effort: state.effort, modelChanges: state.modelChanges }),
        )
      }
    } catch {
      /* ignore */
    }
  }

  function syncTemporaryChrome() {
    refreshSuggestions()
    if (temporaryChat) root.dataset.temporaryChat = "true"
    else delete root.dataset.temporaryChat
    if (temporaryBanner) temporaryBanner.hidden = !temporaryChat
    if (temporaryToggle) {
      temporaryToggle.hidden = messages!.childElementCount > 0
      temporaryToggle.setAttribute("aria-pressed", String(temporaryChat))
      temporaryToggle.setAttribute(
        "aria-label",
        temporaryChat ? "Turn off temporary chat" : "Turn on temporary chat",
      )
      temporaryToggle.title = temporaryChat
        ? "Temporary chat is on — click to return. This chat is not in your history and is not used or saved as memory."
        : "Temporary chat: start a chat kept out of your history and memory, both ways"
    }
    temporaryCheck?.toggleAttribute("hidden", !temporaryChat)
  }

  function openPanel() {
    panel!.hidden = false
    refreshSuggestions()
    toggle!.hidden = true
    toggle!.setAttribute("aria-expanded", "true")
    if (!intelligenceLoaded) {
      intelligenceLoaded = true
      void loadIntelligence()
    }
    // A transcript restored while the panel was hidden has no layout, so every
    // message reported the same position. Now there is something to measure.
    markActiveTick()
    input!.focus()
  }
  function closePanel() {
    clearSuggestions()
    panel!.hidden = true
    toggle!.hidden = false
    toggle!.setAttribute("aria-expanded", "false")
  }
  toggle.addEventListener("click", () => (panel.hidden ? openPanel() : closePanel()))
  closeBtn?.addEventListener("click", closePanel)

  // â”€â”€ Selected-text questions â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  //
  // The shared Quartz highlighter owns selection capture and the durable mark.
  // This panel keeps its own copy of the excerpt because focusing a textarea
  // collapses the browser selection before Send is clicked.
  function clearSelectionQuestion() {
    activeTextSelection = null
    if (selectionContext) selectionContext.hidden = true
    if (selectionQuote) selectionQuote.textContent = ""
    input!.placeholder = "Ask about this pageâ€¦"
  }

  const onAskHere = (event: Event) => {
    const detail = (event as CustomEvent<{ text?: unknown; highlightId?: unknown }>).detail
    const text = typeof detail?.text === "string" ? detail.text.trim().slice(0, 2_000) : ""
    if (!text) return
    activeTextSelection = { text, ...(typeof detail.highlightId === "string" ? { highlightId: detail.highlightId } : {}) }
    if (selectionQuote) selectionQuote.textContent = text
    if (selectionContext) selectionContext.hidden = false
    if (panel!.hidden) openPanel()
    input!.placeholder = "Ask about selected textâ€¦"
    input!.focus()
  }
  window.addEventListener("breadboard:assistant-ask-here", onAskHere)
  window.addCleanup(() => window.removeEventListener("breadboard:assistant-ask-here", onAskHere))
  const onOpenChatQuestion = async (event: Event) => {
    const link = normalizeQuartzChatLink((event as CustomEvent).detail?.chatLink)
    if (!link || link.surface !== "page") return
    openPanel()
    closeHistory()
    if (String(state.sessionId) !== link.chatId) {
      if (stopBtn && !stopBtn.hidden) { showError("Stop the current response before opening another chat."); return }
      viewGeneration++
      state.sessionId = link.chatId
      state.clientToken = null
      restoreChatIntelligence(state.sessionId)
      saveState()
      await restoreTranscript()
    }
    const question = messages!.querySelector<HTMLElement>(`.breadboard-ai-user[data-client-message-id="${CSS.escape(link.selectionId)}"]`)
    if (!question) { showError("This question is no longer available."); return }
    question.scrollIntoView({ block: "center" })
    question.tabIndex = -1
    question.focus({ preventScroll: true })
    question.setAttribute("data-chat-question-target", "")
    window.setTimeout(() => question.removeAttribute("data-chat-question-target"), 2500)
  }
  window.addEventListener("breadboard:assistant-open-chat", onOpenChatQuestion)
  window.addCleanup(() => window.removeEventListener("breadboard:assistant-open-chat", onOpenChatQuestion))
  const onTopologyInvestigation = (event: Event) => {
    const detail = (event as CustomEvent<QuartzTopologyInvestigationEvent>).detail
    const prompt = typeof detail?.prompt === "string" ? detail.prompt.trim().slice(0, 1_600) : ""
    if (!prompt) return
    if (panel!.hidden) openPanel()
    input!.value = prompt
    syncCommandTint()
    input!.focus()
    input!.setSelectionRange(prompt.length, prompt.length)
  }
  window.addEventListener("breadboard:assistant-investigate-topology", onTopologyInvestigation)
  window.addCleanup(() =>
    window.removeEventListener(
      "breadboard:assistant-investigate-topology",
      onTopologyInvestigation,
    ),
  )
  selectionCancel?.addEventListener("click", () => {
    clearSelectionQuestion()
    input!.focus()
  })

  function formatModelName(modelId: string): string {
    if (modelId === "gpt-5.6-sol" || modelId === "gpt-5.6") return "GPT-5.6 Sol"
    if (modelId === "gpt-5.6-terra") return "GPT-5.6 Terra"
    if (modelId === "gpt-5.6-luna") return "GPT-5.6 Luna"
    return modelId.replace(/^gpt-/i, "GPT-")
  }

  function effortLabel(effort: string): string {
    const labels: Record<string, string> = {
      low: "Light",
      medium: "Medium",
      high: "High",
      xhigh: "Extra high",
      max: "Ultra",
    }
    return labels[effort] ?? effort
  }

  function loadAssistantPreferences() {
    preferencesRequest ??= fetch(`${dashboard}/api/assistant-preferences`, {
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    }).then(response => response.ok ? response.json() as Promise<QuartzAssistantPreferences> : null)
      .catch(() => null)
      .finally(() => { preferencesRequest = undefined })
    return preferencesRequest
  }

  // Populate the same intelligence picker (model + reasoning effort) the
  // dashboard terminal offers. If the runtime is off or unreachable the picker
  // stays hidden and the server's defaults apply.
  async function loadIntelligence() {
    if (!intelligence || !modelSelect || !effortSelect) return
    try {
      const [response, preference] = await Promise.all([
        fetch(`${dashboard}/api/quartz-ai/models`, { credentials: "include" }),
        loadAssistantPreferences(),
      ])
      if (!response.ok) return
      const data = (await response.json()) as {
        models?: unknown
        defaultModel?: unknown
        reasoningEfforts?: unknown
        defaultReasoningEffort?: unknown
      }
      const models = Array.isArray(data.models)
        ? data.models.filter((value): value is string => typeof value === "string")
        : []
      const efforts = Array.isArray(data.reasoningEfforts)
        ? data.reasoningEfforts.filter((value): value is string => typeof value === "string")
        : []
      if (!models.length || !efforts.length) return
      const option = (value: string, label: string) => {
        const el = document.createElement("option")
        el.value = value
        el.textContent = label
        return el
      }
      effortSelect.replaceChildren(...efforts.map((id) => option(id, effortLabel(id))))
      let defaultModel = typeof data.defaultModel === "string" ? data.defaultModel : models[0]
      let defaultEffort =
        typeof data.defaultReasoningEffort === "string" ? data.defaultReasoningEffort : efforts[0]
      if (preference?.userPreference === true) {
        if (typeof preference.model === "string") defaultModel = preference.model
        if (typeof preference.reasoningEffort === "string") {
          defaultEffort = preference.reasoningEffort
        }
      }
      // Provider models may be the profile fallback even when the static Quartz list omits them.
      for (const model of [state.model, defaultModel]) {
        if (model && !models.includes(model)) models.push(model)
      }
      modelSelect.replaceChildren(...models.map((id) => option(id, formatModelName(id))))
      modelSelect.value =
        state.model && models.includes(state.model)
          ? state.model
          : models.includes(defaultModel)
            ? defaultModel
            : models[0]
      effortSelect.value =
        state.effort && efforts.includes(state.effort)
          ? state.effort
          : efforts.includes(defaultEffort)
            ? defaultEffort
            : efforts[0]
      intelligence.hidden = false
    } catch {
      /* picker stays hidden; server defaults apply */
    }
  }

  // Explicit picks belong to this chat. Unselected controls use the profile fallback.
  modelSelect?.addEventListener("change", () => {
    const answer = Array.from(messages!.querySelectorAll<HTMLElement>(".breadboard-ai-assistant")).at(-1)
    if (answer && state.model !== modelSelect.value) {
      const anchor = answer.dataset.modelChangeAnchor!
      const label = formatAssistantModelChangeName(modelSelect.value)
      state.modelChanges = { ...state.modelChanges, [anchor]: [...(state.modelChanges?.[anchor] ?? []), label].slice(-50) }
      renderModelChanges(answer)
      if (typeof state.sessionId === "string" && answer.dataset.clientMessageId) {
        const sessionId = state.sessionId
        const body = JSON.stringify({ surface: "quartz_ai", model: modelSelect.value, afterClientMessageId: answer.dataset.clientMessageId })
        modelChangeWrites = modelChangeWrites.catch(() => undefined).then(() => fetch(`${dashboard}/api/hermes/sessions/${encodeURIComponent(sessionId)}/model-change`, {
          method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body,
        })).catch(() => undefined)
      }
    }
    state.model = modelSelect.value
    saveState()
  })
  effortSelect?.addEventListener("change", () => {
    state.effort = effortSelect.value
    saveState()
  })

  function restoreChatIntelligence(sessionId: string | number | null) {
    state.model = null
    state.effort = null
    state.modelChanges = {}
    if (sessionId !== null) {
      try {
        const saved = JSON.parse(
          sessionStorage.getItem(`${storageKey}:chat:${sessionId}`) || "{}",
        ) as Partial<SessionState>
        if (typeof saved.model === "string") state.model = saved.model
        if (typeof saved.effort === "string") state.effort = saved.effort
        if (saved.modelChanges && typeof saved.modelChanges === "object") state.modelChanges = saved.modelChanges
      } catch {
        /* An unconfigured chat follows the profile. */
      }
    }
    if (intelligenceLoaded) void loadIntelligence()
  }

  function filteredCommands(): QuartzCommandItem[] {
    const query = commandSearch?.value.trim().toLowerCase() || ""
    const tabItems = commandItems.filter((item) => item.kind === activeCommandTab)
    return query
      ? tabItems.filter((item) =>
          `${item.name} ${item.slug} ${item.description}`.toLowerCase().includes(query),
        )
      : tabItems
  }

  function insertCommand(item: QuartzCommandItem) {
    if (item.enabled === false || item.healthy === false) return
    const start = input!.selectionStart
    const token = `/${item.token} `
    const replaceInitialSlash = input!.value === "/"
    input!.value = replaceInitialSlash ? token : `${token}${input!.value}`
    const cursor = replaceInitialSlash ? token.length : token.length + start
    closeCommands()
    input!.focus()
    input!.setSelectionRange(cursor, cursor)
    syncCommandTint()
  }

  function syncCommandTint() {
    // Tint only while the draft is nothing but command tokens; once arguments
    // follow, the single-color input goes back to normal ink (the transcript
    // still tints the full submitted invocation).
    const run = input!.value.match(LEADING_COMMAND_RUN)?.[0]
    input!.classList.toggle(
      "breadboard-ai-input-command",
      Boolean(run) && run!.length === input!.value.length,
    )
  }

  function renderCommands() {
    if (!commandResults) return
    commandResults.replaceChildren()
    const items = filteredCommands()
    if (!items.length) {
      const empty = document.createElement("p")
      empty.className = "breadboard-ai-command-empty"
      empty.textContent = "No capabilities match this search."
      commandResults.appendChild(empty)
      return
    }
    activeCommandIndex = Math.min(activeCommandIndex, items.length - 1)
    for (const kind of [activeCommandTab] as const) {
      const group = items.filter((item) => item.kind === kind)
      if (!group.length) continue
      const heading = document.createElement("h4")
      heading.textContent =
        kind === "mcp" ? "Connections" : `${kind[0].toUpperCase()}${kind.slice(1)}s`
      commandResults.appendChild(heading)
      for (const item of group) {
        const button = document.createElement("button")
        const index = items.indexOf(item)
        button.type = "button"
        button.className = `breadboard-ai-command-item${index === activeCommandIndex ? " active" : ""}`
        button.disabled = item.enabled === false || item.healthy === false
        button.dataset.commandIndex = String(index)
        const title = document.createElement("span")
        title.textContent = item.name
        const description = document.createElement("small")
        description.textContent = button.disabled
          ? item.unavailableReason || "Unavailable"
          : item.description
        button.append(title, description)
        button.addEventListener("mouseenter", () => {
          activeCommandIndex = index
          for (const candidate of commandResults!.querySelectorAll<HTMLElement>(
            ".breadboard-ai-command-item",
          )) {
            candidate.classList.toggle("active", candidate.dataset.commandIndex === String(index))
          }
        })
        button.addEventListener("click", () => insertCommand(item))
        commandResults.appendChild(button)
      }
    }
  }

  async function openCommands() {
    if (!commandHub || !commandButton || !commandSearch || !commandStatus) return
    commandHub.hidden = false
    commandButton.setAttribute("aria-expanded", "true")
    commandStatus.textContent = "Loading capabilities."
    commandSearch.focus()
    try {
      const response = await fetch(`${dashboard}/api/quartz-ai/commands`, {
        credentials: "include",
      })
      if (!response.ok) throw new Error("Capabilities are unavailable.")
      const payload = (await response.json()) as { groups?: Record<string, QuartzCommandItem[]> }
      commandItems = [
        ...(payload.groups?.skills || []),
        ...(payload.groups?.mcp || []),
        ...(payload.groups?.prompts || []),
      ]
      commandStatus.textContent = ""
      activeCommandIndex = 0
      renderCommands()
    } catch (error) {
      commandStatus.textContent =
        error instanceof Error ? error.message : "Capabilities are unavailable."
    }
  }

  function closeCommands() {
    if (!commandHub || !commandButton) return
    commandHub.hidden = true
    commandButton.setAttribute("aria-expanded", "false")
  }

  commandButton?.addEventListener("click", () =>
    commandHub?.hidden ? void openCommands() : closeCommands(),
  )
  commandClose?.addEventListener("click", () => {
    closeCommands()
    input!.focus()
  })
  for (const tab of commandTabs) {
    tab.addEventListener("click", () => {
      const value = tab.dataset.commandTab
      if (value !== "skill" && value !== "mcp" && value !== "prompt") return
      activeCommandTab = value
      activeCommandIndex = 0
      for (const candidate of commandTabs) {
        candidate.setAttribute("aria-selected", String(candidate === tab))
      }
      renderCommands()
    })
  }
  commandSearch?.addEventListener("input", () => {
    activeCommandIndex = 0
    renderCommands()
  })
  commandSearch?.addEventListener("keydown", (event) => {
    const items = filteredCommands()
    if (event.key === "Escape") {
      event.preventDefault()
      closeCommands()
      input!.focus()
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      const direction = event.key === "ArrowDown" ? 1 : -1
      activeCommandIndex = items.length
        ? (activeCommandIndex + direction + items.length) % items.length
        : 0
      renderCommands()
    } else if (event.key === "Enter" && items[activeCommandIndex]) {
      event.preventDefault()
      insertCommand(items[activeCommandIndex])
    }
  })

  function addMessage(role: "user" | "assistant", text: string): HTMLElement {
    const el = document.createElement("div")
    el.className = `breadboard-ai-message breadboard-ai-${role}`
    el.dataset.modelChangeAnchor = `row:${messages!.querySelectorAll(".breadboard-ai-message").length}`
    // A command invocation tints the whole message, arguments included.
    if (role === "user" && LEADING_COMMAND_RUN.test(text)) {
      el.classList.add("breadboard-ai-command-text")
    }
    if (role === "user") {
      // Escape first, then autolink: the only markup here is the anchors
      // autolinkBareUrls generates, so a pasted link is clickable and nothing
      // the user typed can inject HTML.
      el.innerHTML = autolinkBareUrls(escapeHtml(text))
      // Chats are page-scoped, so every question was asked about this page;
      // say so the way the PDF assistant labels its page.
      const chip = document.createElement("span")
      chip.className = "breadboard-ai-page-chip"
      chip.textContent = `Viewing ${pageTitle}`
      chip.title = pageTitle
      messages!.appendChild(chip)
    } else {
      el.textContent = text
    }
    messages!.appendChild(el)
    messages!.scrollTop = messages!.scrollHeight
    if (role === "user") refreshRail()
    syncTemporaryChrome()
    return el
  }

  function renderModelChanges(answer: HTMLElement) {
    let next = answer.nextElementSibling
    while (next?.classList.contains("breadboard-ai-model-change")) {
      const previous = next
      next = next.nextElementSibling
      previous.remove()
    }
    if (answer.dataset.pending === "true") return
    let after: Element = answer
    const labels = state.modelChanges?.[answer.dataset.modelChangeAnchor ?? ""]
    for (const name of Array.isArray(labels) ? labels : []) {
      if (typeof name !== "string" || !name.trim()) continue
      const separator = document.createElement("div")
      separator.className = "breadboard-ai-model-change"
      separator.setAttribute("role", "separator")
      const label = `Switched to ${name.slice(0, 160)}`
      separator.setAttribute("aria-label", label)
      const wave = () => {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
        svg.setAttribute("viewBox", "0 0 2000 8")
        svg.setAttribute("preserveAspectRatio", "xMinYMid slice")
        svg.setAttribute("aria-hidden", "true")
        const path = document.createElementNS(svg.namespaceURI, "path")
        path.setAttribute("d", `M 0 4 ${"q 4 -4 8 0 t 8 0 ".repeat(125)}`)
        path.setAttribute("fill", "none")
        path.setAttribute("stroke", "currentColor")
        path.setAttribute("stroke-width", "1")
        path.setAttribute("vector-effect", "non-scaling-stroke")
        svg.appendChild(path)
        return svg
      }
      const text = document.createElement("span")
      text.textContent = label
      separator.append(wave(), text, wave())
      after.after(separator)
      after = separator
    }
  }

  // ── The rail of sent messages ─────────────────────────────────────────────
  //
  // A tick per message the reader sent, down the right edge of the transcript,
  // in the order they sent them. It answers what the scrollbar cannot: not how
  // far down the conversation they are, but which of the things they asked they
  // are looking at, and how to get back to the second one. Only sent messages
  // get a tick — answers are what the reader scrolls *through*, their own
  // questions are the landmarks they remember a conversation by.
  //
  // An empty transcript has nothing to point at, so it draws no rail at all.

  /** How far below the top of the transcript a message still counts as the one being read. */
  const RAIL_ACTIVE_TOLERANCE = 20
  // Roughly what the chip's three wrapped lines hold; kept in step with the
  // dashboard rail's own limit.
  const RAIL_LABEL_LIMIT = 160

  /**
   * The sent messages and the ticks that name them, in the same order. Held
   * rather than re-queried because the active tick is recomputed on every
   * scroll frame, and a rebuild is the only thing that can invalidate it.
   */
  let railPairs: Array<{ target: HTMLElement; tick: HTMLButtonElement }> = []
  /**
   * Raised while a whole transcript is being laid out. Restoring a session
   * appends its messages one at a time, and each one would otherwise throw the
   * rail away and build it again.
   */
  let railSuspended = false

  function railSummary(text: string): string {
    const collapsed = text.replace(/\s+/g, " ").trim()
    if (!collapsed) return "Empty message"
    return collapsed.length > RAIL_LABEL_LIMIT
      ? `${collapsed.slice(0, RAIL_LABEL_LIMIT - 1)}…`
      : collapsed
  }

  function showRailLabel(tick: HTMLElement, text: string) {
    if (!railLabel || !rail) return
    const tickBox = tick.getBoundingClientRect()
    railLabel.textContent = text
    railLabel.style.top = `${tickBox.top - rail.getBoundingClientRect().top + tickBox.height / 2}px`
    railLabel.dataset.visible = "true"
  }

  function hideRailLabel() {
    if (railLabel) railLabel.dataset.visible = "false"
  }

  const lensRail = rail && railTrack ? mountChatLensRail({
    root: rail,
    track: railTrack,
    onHover: (index, tick) => {
      if (index === null || !tick) hideRailLabel()
      else showRailLabel(tick, railSummary(railPairs[index]?.target.textContent ?? ""))
    },
  }) : null

  function refreshRail() {
    if (!rail || !railTrack || railSuspended) return
    const sent = Array.from(messages!.querySelectorAll<HTMLElement>(".breadboard-ai-user"))
    railPairs = []
    railTrack.replaceChildren()
    hideRailLabel()
    // One tick is worth drawing: a single question under a very long answer is
    // the commonest shape, and it is the only landmark there is. Only an empty
    // transcript, with nothing to point at, draws no rail.
    rail.hidden = sent.length < 1
    if (rail.hidden) { lensRail?.refresh(); return }

    sent.forEach((target, index) => {
      const summary = railSummary(target.textContent ?? "")
      const tick = document.createElement("button")
      tick.type = "button"
      tick.className = "breadboard-ai-rail-tick bb-chat-lens-item"
      const mark = document.createElement("span")
      mark.className = "bb-chat-lens-mark"
      tick.appendChild(mark)
      tick.setAttribute("aria-label", `Go to message ${index + 1} of ${sent.length}: ${summary}`)
      tick.addEventListener("click", () => {
        const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        const start =
          target.getBoundingClientRect().top -
          messages!.getBoundingClientRect().top +
          messages!.scrollTop
        messages!.scrollTo({
          top: Math.max(start - 8, 0),
          behavior: reduceMotion ? "auto" : "smooth",
        })
      })
      tick.addEventListener("pointerenter", () => showRailLabel(tick, summary))
      tick.addEventListener("focus", () => showRailLabel(tick, summary))
      railTrack!.appendChild(tick)
      railPairs.push({ target, tick })
    })
    lensRail?.refresh()
    markActiveTick()
  }

  function markActiveTick() {
    if (!rail || rail.hidden || railPairs.length === 0) return

    const top = messages!.scrollTop
    // The question nearest to what the reader is looking at, not the last one
    // they scrolled past: one answer here is routinely several screens tall, and
    // "last passed" would leave the highlight frozen for the whole of it. The
    // handover falls around the midpoint of a long answer, where the next
    // question genuinely is the closer landmark.
    //
    // Measured against the top of the viewport, except at the end of the
    // transcript: there the scroller runs out of travel, so the last question
    // can never reach the top and could never win. The line slides down the
    // viewport as the remaining scroll runs out, reaching the bottom exactly
    // when the scroller does.
    const remaining = Math.max(0, messages!.scrollHeight - messages!.clientHeight - top)
    const runway = Math.max(messages!.clientHeight, 1)
    const closing = 1 - Math.min(1, remaining / runway)
    const line = top + RAIL_ACTIVE_TOLERANCE + Math.max(runway - RAIL_ACTIVE_TOLERANCE, 0) * closing
    // One read of the container for the whole sweep, rather than one per tick.
    const containerTop = messages!.getBoundingClientRect().top

    let active = 0
    let best = Number.POSITIVE_INFINITY
    for (let index = 0; index < railPairs.length; index += 1) {
      const start = railPairs[index].target.getBoundingClientRect().top - containerTop + top
      const distance = Math.abs(start - line)
      // Messages are in document order, so once the distance starts growing
      // again nothing later can beat it.
      if (distance > best) break
      best = distance
      active = index
    }
    railPairs.forEach(({ tick }, index) => {
      if (index === active) tick.setAttribute("aria-current", "true")
      else tick.removeAttribute("aria-current")
    })

    lensRail?.setActive(active)
  }

  let railFrame: number | null = null
  messages.addEventListener(
    "scroll",
    () => {
      if (railFrame !== null) return
      railFrame = window.requestAnimationFrame(() => {
        railFrame = null
        markActiveTick()
      })
    },
    { passive: true },
  )
  rail?.addEventListener("pointerleave", hideRailLabel)
  railTrack?.addEventListener("focusout", (event) => {
    if (!railTrack.contains(event.relatedTarget as Node | null)) hideRailLabel()
  })

  function escapeHtml(value: string): string {
    return value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
  }

  // GFM-style autolinking of bare URLs, matching what react-markdown does on
  // the dashboard: "https://…" and "www.…" become links, trailing sentence
  // punctuation stays outside them. Input is already HTML-escaped; the split
  // keeps tags — and the anchors the markdown-link pass just wrote — untouched.
  const BARE_URL = /(^|[^A-Za-z0-9@._%+-])((?:https?:\/\/|www\.)[^\s<]+)/gi
  const URL_TRAILING_PUNCTUATION = /[.,;:!?'")\]}]+$/

  function autolinkBareUrls(html: string): string {
    return html
      .split(/(<a\b[^>]*>[\s\S]*?<\/a>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]*>)/g)
      .map((chunk, index) => {
        if (index % 2 === 1) return chunk
        return chunk.replace(BARE_URL, (match, prefix: string, candidate: string) => {
          const url = candidate.replace(URL_TRAILING_PUNCTUATION, "")
          // A host needs a dot-separated label that could be a TLD.
          if (!/^(?:https?:\/\/)?(?:[^\s/.]+\.)+[A-Za-z]{2,}(?:[/:?#]|$)/i.test(url)) return match
          const href = /^https?:\/\//i.test(url) ? url : `https://${url}`
          const rest = candidate.slice(url.length)
          return `${prefix}<a href="${href}" target="_blank" rel="noopener noreferrer">${url}</a>${rest}`
        })
      })
      .join("")
  }

  function inlineMarkdown(value: string): string {
    return autolinkBareUrls(
      value
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
        .replace(
          /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
          '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
        ),
    )
  }

  // Minimal, safe markdown for assistant answers (the dashboard surfaces render
  // full markdown; this mirrors the common cases). The input is fully
  // HTML-escaped before any tags are introduced, so the only markup in the
  // output is generated below.
  function markdownToHtml(text: string): string {
    return escapeHtml(text)
      .split(/^```.*$/m)
      .map((segment, index) => {
        if (index % 2 === 1) {
          return `<pre><code>${segment.replace(/^\n|\n$/g, "")}</code></pre>`
        }
        return segment
          .split(/\n{2,}/)
          .map((block) => {
            const trimmed = block.trim()
            if (!trimmed) return ""
            const heading = trimmed.match(/^(#{1,4})\s+(.*)$/)
            if (heading && !trimmed.includes("\n")) {
              return `<p class="breadboard-ai-md-heading">${inlineMarkdown(heading[2])}</p>`
            }
            const lines = trimmed.split("\n")
            if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
              const items = lines
                .map((line) => `<li>${inlineMarkdown(line.replace(/^\s*[-*]\s+/, ""))}</li>`)
                .join("")
              return `<ul>${items}</ul>`
            }
            if (lines.every((line) => /^\s*\d+[.)]\s+/.test(line))) {
              const items = lines
                .map((line) => `<li>${inlineMarkdown(line.replace(/^\s*\d+[.)]\s+/, ""))}</li>`)
                .join("")
              return `<ol>${items}</ol>`
            }
            return `<p>${inlineMarkdown(trimmed).replace(/\n/g, "<br>")}</p>`
          })
          .join("")
      })
      .join("")
  }

  const widgetHost = createAssistantWidgetHost(
    dashboard,
    (text) => {
      if (sendBtn!.disabled) {
        input!.value = [input!.value.trim(), text].filter(Boolean).join("\n\n")
        input!.focus()
        return
      }
      void send(text)
    },
    messages,
  )
  const messageResources = new WeakMap<HTMLElement, unknown[]>()
  function widgetResources(value: unknown): Array<{ id: string }> {
    return Array.isArray(value)
      ? value.filter((resource): resource is { id: string } =>
          Boolean(resource && typeof resource === "object" && typeof resource.id === "string"),
        )
      : []
  }
  // Settings → Intermediate responses: while a turn runs, Bread's progress
  // notes are drawn in the transcript above its answer, Codex-style. When the
  // answer is in they move into the activity panel (see setBusy). The live
  // stream says per note whether the setting is on.
  function insertProgressNote(answerEl: HTMLElement, text: string) {
    if (!text.trim() || !answerEl.parentElement) return
    const note = document.createElement("div")
    note.className = "breadboard-ai-progress-note breadboard-ai-markdown"
    note.innerHTML = markdownToHtml(text)
    answerEl.parentElement.insertBefore(note, answerEl)
  }

  function renderAssistantContent(el: HTMLElement, text: string, resources?: unknown[], completedRequest?: string) {
    if (resources) messageResources.set(el, widgetResources(resources))
    el.classList.add("breadboard-ai-markdown")
    if (
      widgetHost.render(el, {
        content: text,
        codeWidgetRequest: completedRequest && replyCodeFiles(completedRequest, text).length ? completedRequest : undefined,
        uiResources: messageResources.get(el) ?? [],
        conversationPublicId: typeof state.sessionId === "string" ? state.sessionId : null,
      })
    )
      return
    el.innerHTML = markdownToHtml(text)
  }

  function renderAnswerAttribution(el: HTMLElement, verification?: Record<string, unknown>) {
    el.querySelector("[data-fallback-note]")?.remove()
    if (verification?.usedFallback !== true) return
    const note = document.createElement("p")
    note.dataset.fallbackNote = "true"
    note.textContent = "Answered by the fallback model*"
    el.appendChild(note)
  }

  function renderTranscript(entries: QuartzSessionItem["messages"]) {
    clearSelectionQuestion()
    messages!.replaceChildren()
    // One rail build for the whole transcript rather than one per message.
    railSuspended = true
    try {
      let request = ""
      for (const entry of entries) {
        const role = entry.role === "user" ? "user" : "assistant"
        const content = typeof entry.content === "string" ? entry.content : ""
        if (role === "user") request = content
        const pending = role === "assistant" && entry.status === "pending"
        const resources =
          role === "assistant" && Array.isArray(entry.uiResources) ? entry.uiResources : []
        if (!content && !pending && !resources.length) continue
        const el = addMessage(role, content || "…")
        if (entry.clientMessageId) {
          el.dataset.clientMessageId = entry.clientMessageId
          el.dataset.modelChangeAnchor = `turn:${entry.clientMessageId}`
        }
        if (role === "assistant") {
          const stored = entry.metadata?.modelChangeLabels ?? (entry.metadata?.modelChangeLabel ? [entry.metadata.modelChangeLabel] : [])
          const local = state.modelChanges?.[el.dataset.modelChangeAnchor!] ?? []
          if (Array.isArray(stored) && stored.length > local.length) {
            state.modelChanges = { ...state.modelChanges, [el.dataset.modelChangeAnchor!]: stored }
          }
          el.dataset.pending = String(pending)
          renderModelChanges(el)
        }
        if (role === "assistant" && (content || resources.length)) {
          renderAssistantContent(el, content, resources,
            codeChangeWidgets && !pending && !["failed", "aborted", "interrupted"].includes(String(entry.status)) ? request : undefined)
          renderAnswerAttribution(el, entry.verification ?? entry.metadata?.verification)
        }
      }
    } finally {
      railSuspended = false
    }
    messages!.scrollTop = messages!.scrollHeight
    refreshRail()
    syncTemporaryChrome()
  }

  function sessionQuery(): string {
    const params = new URLSearchParams({ gardenId, pageSlug })
    if (state.sessionId) params.set("sessionId", String(state.sessionId))
    if (state.clientToken) params.set("clientToken", state.clientToken)
    return params.toString()
  }

  async function fetchSessions(): Promise<QuartzSessionItem[]> {
    const [response, preference] = await Promise.all([
      fetch(`${dashboard}/api/quartz-ai/sessions?${sessionQuery()}`, { credentials: "include" }),
      loadAssistantPreferences(),
    ])
    codeChangeWidgets = preference?.switches?.codeChangeWidgets === true
    if (!response.ok) throw new Error("History is unavailable.")
    const data = (await response.json()) as { sessions?: unknown }
    return (Array.isArray(data.sessions) ? data.sessions : []).flatMap((item) => {
      const record = (item ?? {}) as Record<string, unknown>
      return Number.isInteger(record.id) ||
        (typeof record.id === "string" && record.id.startsWith("conv_"))
        ? [
            {
              id: record.id as string | number,
              title: typeof record.title === "string" ? record.title : "New chat",
              updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
              active: record.active === true,
              responseStartedAt:
                typeof record.responseStartedAt === "string" ? record.responseStartedAt : undefined,
              messages: Array.isArray(record.messages)
                ? (record.messages as QuartzSessionItem["messages"])
                : [],
            },
          ]
        : []
    })
  }

  // Terminal-style session continuity: after a reload the persisted transcript
  // for the page session comes back from the dashboard.
  async function restoreTranscript() {
    if (!state.sessionId) return
    const generation = viewGeneration
    try {
      const sessions = await fetchSessions()
      if (disposed || generation !== viewGeneration) return
      const current = sessions.find((item) => String(item.id) === String(state.sessionId))
      if (!current) {
        // Older builds could persist an unrelated Terminal/Garden id here
        // because the Quartz history endpoint returned every conversation.
        // Drop that stale pointer instead of sending the next page question
        // into a conversation the server now correctly refuses.
        state.sessionId = null
        state.clientToken = null
        restoreChatIntelligence(null)
        saveState()
        return
      }
      if (current.messages.length) renderTranscript(current.messages)
      if (current.active) void reconnectActiveSession(current, generation)
    } catch {
      /* keep the empty view */
    }
  }

  function closeHistory() {
    if (!historyBox || !historyToggle) return
    historyBox.hidden = true
    historyToggle.setAttribute("aria-expanded", "false")
  }

  async function openHistory() {
    if (!historyBox || !historyToggle || !historyList || !historyStatus) return
    historyBox.hidden = false
    historyToggle.setAttribute("aria-expanded", "true")
    historyStatus.textContent = "Loading history."
    historyList.replaceChildren()
    try {
      const sessions = await fetchSessions()
      if (!sessions.length) {
        historyStatus.textContent = "No past chats on this page."
        return
      }
      historyStatus.textContent = ""
      for (const item of sessions) {
        const entry = document.createElement("li")
        const button = document.createElement("button")
        button.type = "button"
        const title = document.createElement("span")
        title.textContent = item.title
        const when = document.createElement("small")
        const date = new Date(item.updatedAt)
        when.textContent = Number.isNaN(date.getTime())
          ? ""
          : date.toLocaleDateString([], { month: "short", day: "numeric" })
        button.append(title, when)
        button.addEventListener("click", () => {
          viewGeneration += 1
          abortController?.abort()
          abortController = null
          temporaryChat = false
          chatBeforeTemporary = null
          state.sessionId = item.id
          restoreChatIntelligence(item.id)
          saveState()
          renderTranscript(item.messages)
          clearError()
          closeHistory()
          if (item.active) void reconnectActiveSession(item, viewGeneration)
        })
        entry.appendChild(button)
        historyList.appendChild(entry)
      }
    } catch (error) {
      historyStatus.textContent = error instanceof Error ? error.message : "History is unavailable."
    }
  }

  function startNewChat() {
    viewGeneration += 1
    // Detach this page's SSE viewer only. The dashboard's detached event pump
    // remains the owner of the run and will persist its answer in the old chat.
    abortController?.abort()
    abortController = null
    temporaryChat = false
    chatBeforeTemporary = null
    state.sessionId = null
    state.clientToken = null
    restoreChatIntelligence(null)
    saveState()
    clearSelectionQuestion()
    messages!.replaceChildren()
    refreshRail()
    clearError()
    if (activity) activity.hidden = true
    setBusy(false)
    syncTemporaryChrome()
    closeHistory()
  }

  function toggleTemporaryChat() {
    if (sendBtn!.disabled) return
    viewGeneration += 1
    abortController?.abort()
    abortController = null

    if (temporaryChat) {
      const previous = chatBeforeTemporary
      temporaryChat = false
      chatBeforeTemporary = null
      state.sessionId = previous?.sessionId ?? null
      state.clientToken = previous?.clientToken ?? null
      state.model = previous?.model ?? null
      state.effort = previous?.effort ?? null
    } else {
      chatBeforeTemporary = { ...state }
      temporaryChat = true
      state.sessionId = null
      state.clientToken = null
      state.model = null
      state.effort = null
    }

    restoreChatIntelligence(state.sessionId)
    saveState()
    clearSelectionQuestion()
    messages!.replaceChildren()
    refreshRail()
    clearError()
    if (activity) activity.hidden = true
    setBusy(false)
    syncTemporaryChrome()
    closeHistory()
    if (!temporaryChat && state.sessionId) void restoreTranscript()
  }

  newChatBtn?.addEventListener("click", startNewChat)
  temporaryToggle?.addEventListener("click", toggleTemporaryChat)
  historyToggle?.addEventListener("click", () =>
    historyBox?.hidden ? void openHistory() : closeHistory(),
  )

  function showError(message: string, onRetry?: () => void) {
    errorBox!.replaceChildren(document.createTextNode(message))
    if (onRetry) {
      const retry = document.createElement("button")
      retry.type = "button"
      retry.className = "breadboard-ai-retry"
      retry.textContent = "Retry"
      retry.addEventListener("click", () => {
        clearError()
        onRetry()
      })
      errorBox!.appendChild(retry)
    }
    errorBox!.hidden = false
    if (activityTitle) activityTitle.textContent = "Stopped with an error"
  }
  function clearError() {
    errorBox!.hidden = true
  }

  function setBusy(busy: boolean) {
    sendBtn!.disabled = busy
    stopBtn!.hidden = !busy
    if (temporaryToggle) temporaryToggle.disabled = busy
    const answer = Array.from(messages!.querySelectorAll<HTMLElement>(".breadboard-ai-assistant")).at(-1)
    if (answer) {
      answer.dataset.pending = String(busy)
      renderModelChanges(answer)
    }
    if (!activity || !activityTitle || !activityList) return
    if (busy) {
      activity.hidden = false
      activity.classList.remove("collapsed")
      activityTitle.textContent = "Working"
      delete activityTitle.dataset.usage
      activityEntries.clear()
      activityEntries.set("reasoning", { label: "Thinking", status: "running" })
      if (permissionBox) permissionBox.hidden = true
      if (evidenceBox) evidenceBox.hidden = true
      renderActivity()
    } else if (!abortController?.signal.aborted) {
      const usageNote = activityTitle.dataset.usage
      activityTitle.textContent =
        activityTitle.textContent === "Stopped with an error"
          ? activityTitle.textContent
          : usageNote
            ? `Completed · ${usageNote}`
            : "Completed"
      for (const entry of activityEntries.values())
        if (entry.status === "running") entry.status = "completed"
      const notes = Array.from(messages!.querySelectorAll<HTMLElement>(".breadboard-ai-progress-note"))
      notes.forEach((note, index) => {
        const text = note.textContent?.trim()
        if (text) activityEntries.set(`note-${index}-${Date.now()}`, { label: text, status: "note" })
        note.remove()
      })
      renderActivity()
      window.setTimeout(() => {
        activity.classList.add("collapsed")
        if (activityToggle) activityToggle.textContent = "View activity"
      }, 900)
    }
  }

  function lowerFirst(value: string): string {
    return value ? `${value.charAt(0).toLowerCase()}${value.slice(1)}` : value
  }

  function activityStatusSentence(entry: { label: string; status: string }): string {
    const rawLabel = entry.label.trim().replace(/[.!?]+$/, "")
    const phrase = rawLabel === "Writing answer" ? "Writing the answer" : rawLabel || "Working"

    if (entry.status === "note") return entry.label.trim()
    if (entry.status === "permission_required") return "Permission is required."
    if (entry.status === "denied") return "Permission was denied."
    if (entry.status === "failed") return `${phrase} failed.`
    if (entry.status === "cancelled") return `${phrase} was cancelled.`
    if (entry.status === "running") return `${phrase}.`
    if (phrase === "Thinking") return "Done thinking."
    if (phrase === "Writing the answer") return "Finished writing the answer."
    if (phrase === "Requesting permission") return "Permission was granted."
    return `Finished ${lowerFirst(phrase)}.`
  }

  function renderActivity() {
    if (!activityList) return
    activityList.replaceChildren()
    for (const entry of activityEntries.values()) {
      const item = document.createElement("li")
      const text = document.createElement("span")
      text.textContent = entry.detail
        ? `${activityStatusSentence(entry)} ${entry.detail}`
        : activityStatusSentence(entry)
      item.appendChild(text)
      activityList.appendChild(item)
    }
  }

  activityToggle?.addEventListener("click", () => {
    if (!activity) return
    const collapsed = activity.classList.toggle("collapsed")
    activityToggle.textContent = collapsed ? "View activity" : "Hide activity"
  })

  function renderPermission(payload: Record<string, unknown>) {
    if (!permissionBox) return
    permissionBox.replaceChildren()
    permissionBox.hidden = false
    const requestId = typeof payload.requestId === "string" ? payload.requestId : ""
    const description = document.createElement("p")
    description.textContent =
      typeof payload.description === "string"
        ? payload.description
        : "The agent requested permission."
    permissionBox.appendChild(description)
    if (typeof payload.command === "string") {
      const command = document.createElement("code")
      command.textContent = payload.command
      permissionBox.appendChild(command)
    }
    const paths = Array.isArray(payload.affectedPaths)
      ? payload.affectedPaths.filter((value): value is string => typeof value === "string")
      : []
    if (paths.length) {
      const list = document.createElement("ul")
      for (const value of paths) {
        const item = document.createElement("li")
        item.textContent = value
        list.appendChild(item)
      }
      permissionBox.appendChild(list)
    }
    const actions = document.createElement("div")
    const decisions: Array<{ value: "once" | "always" | "reject"; label: string }> = [
      { value: "once", label: "Allow once" },
      ...(payload.allowSession === true
        ? [{ value: "always" as const, label: "Allow similar for session" }]
        : []),
      { value: "reject", label: "Deny" },
    ]
    for (const decision of decisions) {
      const button = document.createElement("button")
      button.type = "button"
      button.textContent = decision.label
      button.addEventListener("click", async () => {
        button.disabled = true
        const response = await fetch(
          `${dashboard}/api/hermes/permissions/${encodeURIComponent(requestId)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ sessionId: state.sessionId, decision: decision.value }),
          },
        )
        if (!response.ok) {
          showError(
            response.status === 401
              ? "Sign in to approve this action."
              : "The permission response failed.",
          )
          button.disabled = false
          return
        }
        permissionBox.hidden = true
        const entry = activityEntries.get(`permission-${requestId}`)
        if (entry) entry.status = decision.value === "reject" ? "denied" : "completed"
        renderActivity()
      })
      actions.appendChild(button)
    }
    permissionBox.appendChild(actions)
  }

  function renderEvidence(payload: Record<string, unknown>) {
    if (!evidenceBox || !evidenceBody) return
    evidenceBody.replaceChildren()
    evidenceBox.hidden = false
    const stateLabel = document.createElement("p")
    stateLabel.textContent = `Verification: ${String(payload.state || "unverified").replaceAll("_", " ")}`
    evidenceBody.appendChild(stateLabel)
    const model = document.createElement("p")
    model.textContent = typeof payload.answerModel === "string" ? `Answered by ${payload.answerModel}`
      : payload.answerModel === null ? "No completed model reply" : "Answering model not recorded"
    evidenceBody.appendChild(model)
    const records = Array.isArray(payload.evidence) ? payload.evidence : []
    if (records.length) {
      const list = document.createElement("ul")
      for (const record of records) {
        if (!record || typeof record !== "object") continue
        const item = document.createElement("li")
        const location =
          typeof (record as any).location === "string" ? ` · ${(record as any).location}` : ""
        item.textContent = `${String((record as any).title || "Tool evidence")}${location} — ${(record as any).success === false ? "failed" : "succeeded"}`
        list.appendChild(item)
      }
      evidenceBody.appendChild(list)
    }
    const unsupported = Array.isArray(payload.unsupportedClaims) ? payload.unsupportedClaims : []
    for (const claim of unsupported) {
      const item = document.createElement("p")
      item.textContent = String(claim)
      item.className = "breadboard-ai-evidence-warning"
      evidenceBody.appendChild(item)
    }
  }

  async function streamEvents(
    sessionId: string | number,
    assistantEl: HTMLElement,
    dispatch: (() => Promise<void>) | undefined,
    generation: number,
    request: string,
  ) {
    const controller = new AbortController()
    abortController = controller
    const preference = loadAssistantPreferences()
    const params = new URLSearchParams({ sessionId: String(sessionId) })
    if (state.clientToken) params.set("clientToken", state.clientToken)
    const response = await fetch(`${dashboard}/api/quartz-ai/events?${params.toString()}`, {
      method: "GET",
      headers: { Accept: "text/event-stream" },
      credentials: "include",
      signal: controller.signal,
    })
    if (!response.ok || !response.body) throw new Error("Could not open the AI stream.")
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let text = ""
    let completedRequest: string | undefined
    let dispatched = dispatch === undefined
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (disposed || generation !== viewGeneration) {
        controller.abort()
        return
      }
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split("\n\n")
      buffer = frames.pop() || ""
      for (const frame of frames) {
        if (frame.split("\n").some((line) => line.trim() === ": connected")) {
          if (!dispatched) {
            dispatched = true
            try {
              await dispatch!()
            } catch (error) {
              controller.abort()
              throw error
            }
          }
          continue
        }
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .join("")
        if (!data) continue
        let event: any
        try {
          event = JSON.parse(data)
        } catch {
          continue
        }
        if (event.type === "assistant.delta") {
          // A live draft (intermediate responses). It is provisional: a tool
          // boundary reclassifies it below, and the final answer replaces it.
          text += event.payload?.text ?? ""
          renderAssistantContent(assistantEl, text)
          messages!.scrollTop = messages!.scrollHeight
        } else if (event.type === "assistant.segment") {
          // The draft so far was narration before a tool call, not the answer.
          if (event.payload?.streamed === true && text) {
            text = ""
            renderAssistantContent(assistantEl, text)
          }
          if (event.payload?.inline !== false && typeof event.payload?.text === "string") {
            insertProgressNote(assistantEl, event.payload.text)
            messages!.scrollTop = messages!.scrollHeight
          }
        } else if (event.type === "assistant.completed") {
          if (typeof event.payload?.replacementText === "string") {
            text = event.payload.replacementText
          }
          completedRequest = (await preference)?.switches?.codeChangeWidgets === true ? request : undefined
          if (disposed || generation !== viewGeneration || controller.signal.aborted) return
          renderAssistantContent(assistantEl, text, undefined, completedRequest)
          messages!.scrollTop = messages!.scrollHeight
          const usage = event.payload?.usage
          const total = Number(usage?.totalTokens ?? usage?.total_tokens)
          if (activityTitle && Number.isFinite(total) && total > 0) {
            activityTitle.dataset.usage = `${Math.trunc(total)} tokens`
          }
        } else if (event.type === "reasoning.status") {
          const entry = activityEntries.get("reasoning")
          if (entry && entry.status === "running") {
            entry.label = String(event.payload?.label ?? "Thinking")
            renderActivity()
          }
        } else if (event.type === "error") {
          showError(String(event.payload?.message ?? "The assistant reported an error."))
        } else if (event.type === "tool.started" || event.type === "tool.completed") {
          const payload = event.payload || {}
          if (event.type === "tool.completed" && Array.isArray(payload.uiResources)) {
            const resources = widgetResources(payload.uiResources)
            const prior = widgetResources(messageResources.get(assistantEl))
            renderAssistantContent(assistantEl, text, [
              ...prior.filter((current) => !resources.some((next) => next.id === current.id)),
              ...resources,
            ], completedRequest)
          }
          const id = String(payload.toolCallId || payload.toolName || activityEntries.size)
          activityEntries.set(`tool-${id}`, {
            label: String(payload.summary || payload.toolName || "Using tool"),
            detail: String(payload.toolName || ""),
            status:
              event.type === "tool.started"
                ? "running"
                : payload.success === false
                  ? "failed"
                  : "completed",
          })
          renderActivity()
        } else if (event.type === "permission.requested") {
          const payload = event.payload || {}
          const requestId = String(payload.requestId || "permission")
          activityEntries.set(`permission-${requestId}`, {
            label: String(payload.description || "Permission required"),
            status: "permission_required",
          })
          renderPermission(payload)
          renderActivity()
        } else if (event.type === "verification.updated") {
          renderEvidence(event.payload || {})
          renderAnswerAttribution(assistantEl, event.payload)
        } else if (event.type === "cancelled") {
          if (activityTitle) activityTitle.textContent = "Cancelled"
          for (const entry of activityEntries.values())
            if (entry.status === "running" || entry.status === "permission_required")
              entry.status = "cancelled"
          renderActivity()
        } else if (event.type === "done") {
          return
        }
      }
    }
  }

  /** Reattach a replaced/reloaded Quartz page to its server-owned run. */
  async function reconnectActiveSession(session: QuartzSessionItem, generation: number) {
    if (
      disposed ||
      generation !== viewGeneration ||
      state.sessionId !== session.id ||
      !session.active
    )
      return
    let assistantEl = messages!.querySelector<HTMLElement>(".breadboard-ai-assistant:last-of-type")
    if (!assistantEl) assistantEl = addMessage("assistant", "…")
    setBusy(true)
    clearError()
    try {
      // No dispatch callback: the durable turn already exists. This viewer is
      // only replaying/continuing its event stream.
      const request = session.messages.slice().reverse().find(entry => entry.role === "user")?.content
      await streamEvents(session.id, assistantEl, undefined, generation, typeof request === "string" ? request : "")
    } catch (error) {
      if ((error as Error).name !== "AbortError" && generation === viewGeneration) {
        showError(
          error instanceof Error ? error.message : "The assistant stream could not reconnect.",
          () => void restoreTranscript(),
        )
      }
    } finally {
      if (!disposed && generation === viewGeneration) {
        abortController = null
        // The persisted transcript is authoritative for the terminal frame —
        // it also covers a run that finished between the history read and SSE
        // attachment without emitting another delta to this viewer.
        try {
          const sessions = await fetchSessions()
          if (generation === viewGeneration) {
            const current = sessions.find((item) => String(item.id) === String(state.sessionId))
            if (current?.messages.length) renderTranscript(current.messages)
          }
        } catch {
          /* the next open/restore retries the authoritative read */
        }
        if (generation === viewGeneration) setBusy(false)
      }
    }
  }

  async function send(
    promptText: string,
    clientMessageId = crypto.randomUUID(),
    retry = false,
    selectedTextOverride?: string,
  ) {
    const trimmed = promptText.trim()
    if (!trimmed) return
    const generation = ++viewGeneration
    const selectedHighlightId = activeTextSelection?.highlightId
    const selectedText = selectedTextOverride ?? activeTextSelection?.text
    if (activeTextSelection) clearSelectionQuestion()
    clearError()
    const userEl = addMessage("user", trimmed)
    userEl.dataset.clientMessageId = clientMessageId
    if (!retry) animateSentBubble(userEl)
    const assistantEl = addMessage("assistant", "…")
    assistantEl.dataset.clientMessageId = clientMessageId
    assistantEl.dataset.modelChangeAnchor = `turn:${clientMessageId}`
    setBusy(true)
    try {
      const turn = {
        clientMessageId,
        text: trimmed,
        sessionId: state.sessionId,
        clientToken: state.clientToken,
        model: state.model || undefined,
        reasoningEffort: state.effort || undefined,
        retry,
        temporary: temporaryChat,
        context: {
          gardenId,
          pageSlug,
          pageTitle,
          visiblePageContent: (document.querySelector("article")?.textContent || "").slice(
            0,
            12000,
          ),
          selectedText,
          graph: (window as Window & { __breadboardGraphContext?: unknown })
            .__breadboardGraphContext,
        },
      }
      const response = await fetch(`${dashboard}/api/quartz-ai/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ ...turn, prepareOnly: true }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || "The assistant is unavailable.")
      if (disposed || generation !== viewGeneration) return
      state.sessionId = data.sessionId ?? state.sessionId
      if (data.clientToken) state.clientToken = data.clientToken
      saveState()
      assistantEl.textContent = ""
      // Dispatch reserves the user + pending assistant rows and starts the
      // server-owned event pump before this viewer attaches. A Quartz page can
      // now navigate away at any point after this response without losing the
      // prompt or cancelling its answer.
      const dispatchResponse = await fetch(`${dashboard}/api/quartz-ai/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          ...turn,
          sessionId: state.sessionId,
          clientToken: state.clientToken,
        }),
      })
      const dispatchData = await dispatchResponse.json().catch(() => ({}))
      if (!dispatchResponse.ok || dispatchData.accepted === false) {
        throw new Error(
          dispatchData.error ||
            (dispatchData.blocked
              ? "The assistant needs permission before it can continue."
              : "The assistant could not accept the message."),
        )
      }
      if (disposed || generation !== viewGeneration) return
      if (selectedHighlightId && state.sessionId !== null) window.dispatchEvent(new CustomEvent("breadboard:assistant-chat-link", {
        detail: { highlightId: selectedHighlightId, pageSlug,
          chatLink: { chatId: String(state.sessionId), selectionId: clientMessageId, surface: "page" } },
      }))
      await streamEvents(state.sessionId!, assistantEl, undefined, generation, trimmed)
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        if (generation !== viewGeneration || disposed) return
        assistantEl.textContent = assistantEl.textContent || "(stopped)"
      } else {
        showError(
          error instanceof Error ? error.message : "The assistant is unavailable.",
          () => void send(trimmed, clientMessageId, true, selectedText),
        )
        assistantEl.remove()
      }
    } finally {
      if (!disposed && generation === viewGeneration) {
        setBusy(false)
        abortController = null
      }
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault()
    const value = input.value
    input.value = ""
    syncCommandTint()
    void send(value)
  })
  input.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && !event.shiftKey && !event.isComposing && input.value && !suggestions?.hidden) {
      const completion = suggestions?.querySelector("button")
      if (completion) { event.preventDefault(); completion.click(); return }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      if (sendBtn.disabled) return
      const value = input.value
      if (!value.trim()) return
      input.value = ""
      syncCommandTint()
      void send(value)
    }
  })
  input.addEventListener("input", () => {
    if (input.value === "/") void openCommands()
    syncCommandTint()
  })
  stopBtn.addEventListener("click", () => {
    abortController?.abort()
    if (activityTitle) activityTitle.textContent = "Cancelled"
    for (const entry of activityEntries.values()) {
      if (entry.status === "running" || entry.status === "permission_required")
        entry.status = "cancelled"
    }
    renderActivity()
    if (!state.sessionId) return
    void fetch(`${dashboard}/api/quartz-ai/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ sessionId: state.sessionId, clientToken: state.clientToken }),
    }).catch(() => undefined)
  })

  for (const btn of Array.from(
    root.querySelectorAll<HTMLButtonElement>(".breadboard-ai-actions button"),
  )) {
    btn.addEventListener("click", () => {
      if (panel.hidden) openPanel()
      void send(btn.dataset.prompt || btn.textContent || "")
    })
  }

  // Quartz's SPA swaps the page body in place. Release only this viewer when
  // that happens; the dashboard event pump deliberately keeps the task alive
  // and the next instance reconnects from sessionStorage. Without this cleanup
  // every visited page retained a stream closure and its detached DOM tree.
  window.addCleanup(() => {
    disposed = true
    document.removeEventListener("visibilitychange",refreshSuggestions)
    clearSuggestions()
    lensRail?.destroy()
    if (railFrame !== null) window.cancelAnimationFrame(railFrame)
    widgetHost.dispose()
    viewGeneration += 1
    abortController?.abort()
    abortController = null
  })

  // Restore the persisted transcript of the page session after a reload.
  syncTemporaryChrome()
  if (state.sessionId) void restoreTranscript()
}

function notifyDashboardQuartzReady() {
  if (window.parent === window) return

  const postReady = () => {
    // Run after the iframe's load event so the dashboard has installed its
    // publication-gap watchdog before this successful document cancels it.
    window.setTimeout(() => {
      window.parent.postMessage(
        {
          type: "second-brain:quartz-ready",
          path: window.location.pathname,
        },
        "*",
      )
    }, 0)
  }

  if (document.readyState === "complete") postReady()
  else window.addEventListener("load", postReady, { once: true })
}

document.addEventListener("nav", () => {
  notifyDashboardQuartzReady()
  for (const root of Array.from(document.querySelectorAll<HTMLElement>(".breadboard-ai"))) {
    if (root.dataset.wired === "1") continue
    root.dataset.wired = "1"
    connectAssistantDrawer(root, () => setupPanel(root))
  }
})
