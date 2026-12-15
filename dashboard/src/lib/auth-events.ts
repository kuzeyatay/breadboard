// Keep consumers of account-change notifications independent of the sign-in UI.
export const AUTH_CHANGED_EVENT = 'breadboard:auth-changed';

function authChannel() {
  try { return new BroadcastChannel(AUTH_CHANGED_EVENT); }
  catch { return null; }
}

// Share the port so a sender never hears its own cross-window hint.
let channel: BroadcastChannel | null = null;
const listeners = new Set<() => void>();

// Credential sign-in without a SessionProvider does not always publish a
// NextAuth storage event. Wake other same-origin windows, including an
// already-running voice companion. No account data crosses the channel.
export function notifyAuthChanged() {
  window.dispatchEvent(new Event(AUTH_CHANGED_EVENT));
  const sender = channel ?? authChannel();
  try { sender?.postMessage(null); }
  catch { /* An optional hint must never block sign-in. */ }
  finally { if (sender !== channel) sender?.close(); }
}

export function onAuthChangeHint(refresh: () => void) {
  if (!listeners.size) {
    channel = authChannel();
    if (channel) channel.onmessage = () => listeners.forEach(callback => callback());
  }
  listeners.add(refresh);
  const storage = (event: StorageEvent) => { if (event.key === "nextauth.message") refresh(); };
  window.addEventListener(AUTH_CHANGED_EVENT, refresh);
  window.addEventListener("storage", storage);
  return () => {
    listeners.delete(refresh);
    if (!listeners.size) {
      channel?.close();
      channel = null;
    }
    window.removeEventListener(AUTH_CHANGED_EVENT, refresh);
    window.removeEventListener("storage", storage);
  };
}
