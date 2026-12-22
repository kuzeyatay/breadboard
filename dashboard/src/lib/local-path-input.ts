import { desktopTabsBridge, sendDesktopTabsCommand, type DesktopTabsState } from "./desktop-browser-tabs.ts";

// Keep even incomplete or invalid local addresses out of search and autocomplete.
// The desktop process validates the actual path before opening anything.
export function isLocalPathInput(input: string): boolean {
  return /^["']?(?:[a-z]:[\\/]|\\\\|file:)/i.test(input.trim());
}

export type PathInputTabs = Pick<DesktopTabsState, "tabs" | "activeId" | "selfId" | "presentationRevision">;

export async function openLocalPathInput(input: string, tabs: PathInputTabs | null): Promise<string | null> {
  if (!desktopTabsBridge()) return "Open local paths in Breadboard desktop.";
  const page = tabs?.tabs.find(tab => tab.id === (tabs.selfId === undefined ? tabs.activeId : tabs.selfId));
  if (tabs && !page) return "Select this tab and press Enter to retry.";
  if (page?.browser?.private) return "Open local documents in a regular tab.";
  const opened = await sendDesktopTabsCommand({
    type: "open-local-document", input: input.trim(),
    ...(page ? { targetTabId: page.id, generation: page.generation, presentationRevision: tabs?.presentationRevision } : {}),
  });
  return opened ? null : "Couldn’t open this path. Check the local path and press Enter to retry.";
}
