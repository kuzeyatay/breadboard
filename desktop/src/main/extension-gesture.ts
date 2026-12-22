import { WebContentsView, type Extension, type Session } from "electron";

/** Electron IPC does not preserve Chromium's transient user activation.
 * Deliver a single, browser-authorized click via native extension messaging
 * so scripts run with the same activation as the toolbar button. The document
 * is the extension's own JSON manifest. It is never attached to a window
 * and only relays a single-use token. Tab data stays on authenticated IPC.
 */
export async function forwardExtensionGesture(session: Session, extension: Extension, token: string) {
  const view = new WebContentsView({ webPreferences: {
    session, sandbox: true, contextIsolation: true, nodeIntegration: false,
    webviewTag: false, disableDialogs: true, backgroundThrottling: false,
  } });
  view.setVisible(false);
  const page = view.webContents;
  const close = () => { if (!page.isDestroyed()) page.close({ waitForBeforeUnload: false }); };
  const timer = setTimeout(close, 2500);
  try {
    page.setAudioMuted(true);
    page.setWindowOpenHandler(() => ({ action: "deny" }));
    page.on("will-navigate", event => event.preventDefault());
    page.on("will-redirect", event => event.preventDefault());
    const url = extension.url + "manifest.json";
    await page.loadURL(url);
    if (!page.isDestroyed() && page.getURL() === url && session.extensions.getExtension(extension.id)) {
      await page.executeJavaScript("chrome.runtime.sendMessage(" + JSON.stringify(token) + ")", true);
    }
  } finally {
    clearTimeout(timer);
    close();
  }
}
