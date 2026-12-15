// Count requests in the disposable benchmark without saving URLs, account
// or Garden identifiers, searches, query values, request bodies or headers.
const names = new Map([
  ["/api/clusters", "gardenList"], ["/api/chat-sessions", "chatList"],
  ["/api/documents", "documents"], ["/api/folders", "folders"],
  ["/api/chat-notifications", "notifications"], ["/api/chat-greeting", "greeting"],
  ["/api/auth/session", "session"], ["/api/hermes/artifacts", "artifacts"],
  ["/api/hermes/agency-agents", "agents"], ["/api/hermes/activity", "activity"],
]);

export function requestCategory(origin: string, value: string, method: string) {
  const url = URL.parse(value);
  if (!url || url.origin !== origin) return "external";
  const { pathname, searchParams } = url;
  if (method !== "GET") return "nonGet";
  if (pathname === "/api/chat-notifications" && searchParams.get("unread") === "1") return "unread";
  const exact = names.get(pathname);
  if (exact) return exact;
  if (pathname.startsWith("/api/gardens/")) {
    if (pathname.endsWith("/learn/status")) return "learnStatus";
    if (pathname.endsWith("/links")) return "gardenLinks";
    if (pathname.includes("/ingest-recovery")) return "ingestRecovery";
    return "gardenOther";
  }
  if (pathname.startsWith("/api/")) {
    if (pathname.endsWith("/health")) return "health";
    if (pathname.startsWith("/api/hermes/")) return "hermesOther";
    if (pathname.startsWith("/api/profile")) return "profile";
    if (pathname.startsWith("/api/voice") || pathname.startsWith("/api/speech")) return "speech";
    if (pathname.startsWith("/api/recall/")) return "recall";
    if (pathname.startsWith("/api/settings")) return "settings";
    if (pathname.startsWith("/api/notifications")) return "notifications";
    return "apiOther";
  }
  if (searchParams.has("_rsc")) return "router";
  return "pageOrAsset";
}
