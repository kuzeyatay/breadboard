/** Browser-owned parts of the Chromium WebExtensions API. The preload and
 * the IPC dispatcher use the same contract. Other native APIs (scripting,
 * offscreen, webRequest, declarativeNetRequest, alarms, etc.) stay native. */
export interface BrowserApi {
  methods: string[];
  events: string[];
  permission?: string;
}

export const browserApis: Record<string, BrowserApi> = {
  action: {
    methods: ["setTitle", "getTitle", "setBadgeText", "getBadgeText", "setPopup", "getPopup", "enable", "disable", "isEnabled", "openPopup", "getUserSettings"],
    events: ["onClicked", "onUserSettingsChanged"],
  },
  bookmarks: {
    permission: "bookmarks", methods: ["get", "getTree", "getSubTree", "getChildren", "getRecent", "search", "create", "move", "update", "remove", "removeTree"],
    events: ["onCreated", "onChanged", "onMoved", "onRemoved", "onChildrenReordered", "onImportBegan", "onImportEnded"],
  },
  commands: { methods: ["getAll"], events: ["onCommand"] },
  contextMenus: { permission: "contextMenus", methods: ["create", "update", "remove", "removeAll"], events: ["onClicked"] },
  cookies: { permission: "cookies", methods: ["get", "getAll", "set", "remove", "getAllCookieStores"], events: ["onChanged"] },
  debugger: { permission: "debugger", methods: ["getTargets", "attach", "detach", "sendCommand"], events: ["onDetach", "onEvent"] },
  downloads: {
    permission: "downloads", methods: ["download", "search", "erase", "pause", "resume", "cancel", "show", "open", "showDefaultFolder", "getFileIcon"],
    events: ["onCreated", "onChanged", "onErased"],
  },
  history: { permission: "history", methods: ["search", "getVisits"], events: ["onVisited", "onVisitRemoved"] },
  identity: { permission: "identity", methods: ["launchWebAuthFlow"], events: ["onSignInChanged"] },
  notifications: {
    permission: "notifications", methods: ["create", "update", "clear", "getAll", "getPermissionLevel"],
    events: ["onClicked", "onButtonClicked", "onClosed", "onPermissionLevelChanged"],
  },
  permissions: { methods: ["contains", "getAll", "request", "remove"], events: ["onAdded", "onRemoved"] },
  runtime: { methods: ["openOptionsPage", "getBrowserContexts", "answerScript"], events: ["onInstalled", "onStartup", "onScriptMessage"] },
  scripting: { permission: "scripting", methods: ["executeScript", "insertCSS", "removeCSS"], events: [] },
  search: { permission: "search", methods: ["query"], events: [] },
  sessions: { permission: "sessions", methods: ["getRecentlyClosed", "restore"], events: ["onChanged"] },
  sidePanel: {
    permission: "sidePanel", methods: ["getOptions", "setOptions", "open", "close", "setPanelBehavior", "getPanelBehavior", "getLayout"],
    events: ["onOpened", "onClosed"],
  },
  storage: {
    permission: "storage", methods: ["sync.get", "sync.getBytesInUse", "sync.getKeys", "sync.set", "sync.remove", "sync.clear"],
    events: ["onChanged", "onSyncChanged"],
  },
  tabGroups: { permission: "tabGroups", methods: ["get", "query", "update", "move"], events: ["onCreated", "onMoved", "onRemoved", "onUpdated"] },
  tabs: {
    methods: ["get", "getCurrent", "query", "create", "update", "remove", "move", "group", "ungroup", "highlight", "captureVisibleTab", "sendMessage",
      "reload", "duplicate", "goBack", "goForward", "getZoom", "setZoom", "getZoomSettings", "detectLanguage"],
    events: ["onActivated", "onAttached", "onCreated", "onDetached", "onHighlighted", "onMoved", "onRemoved", "onReplaced", "onUpdated", "onZoomChange"],
  },
  topSites: { permission: "topSites", methods: ["get"], events: [] },
  webNavigation: {
    permission: "webNavigation", methods: ["getAllFrames", "getFrame"],
    events: ["onBeforeNavigate", "onCommitted", "onCompleted", "onDOMContentLoaded", "onErrorOccurred",
      "onHistoryStateUpdated", "onReferenceFragmentUpdated", "onCreatedNavigationTarget", "onTabReplaced"],
  },
  windows: {
    methods: ["get", "getAll", "getCurrent", "getLastFocused", "create", "update", "remove"],
    events: ["onFocusChanged", "onCreated", "onRemoved"],
  },
};
