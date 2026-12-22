import type { BrowserDownloadCommand, BrowserDownloadsSnapshot, BrowserDownloadsView } from "../../../desktop/src/shared/ipc-contract";
export type { BrowserDownload, BrowserDownloadCommand, BrowserDownloadsSnapshot, BrowserDownloadsView } from "../../../desktop/src/shared/ipc-contract";

interface DownloadsBridge {
  getBrowserDownloads(view?: BrowserDownloadsView): Promise<BrowserDownloadsSnapshot>;
  browserDownloadCommand(command: BrowserDownloadCommand): Promise<{ ok: boolean; error?: string }>;
}

export function browserDownloadsControl(): DownloadsBridge | null {
  if (typeof window === "undefined") return null;
  const desktop = (window as Window & { breadboardDesktop?: Partial<DownloadsBridge> }).breadboardDesktop;
  if (typeof desktop?.getBrowserDownloads !== "function" || typeof desktop.browserDownloadCommand !== "function") return null;
  return {
    getBrowserDownloads: view => view ? desktop.getBrowserDownloads!(view) : desktop.getBrowserDownloads!(),
    browserDownloadCommand: (command) => desktop.browserDownloadCommand!(command),
  };
}
