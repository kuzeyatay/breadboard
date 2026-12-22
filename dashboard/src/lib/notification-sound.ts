const PREFERENCE_KEY = 'breadboard:notification-sound';
const CHANGE_EVENT = 'breadboard:notification-sound-change';
const RECEIPTS_KEY = 'breadboard:notification-sound-receipts';
const MAX_RECEIPTS = 256;
let receipts: string[] = [];
let lastPlayedAt = 0;

export function notificationDeliveryReceipts(): Set<string> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(RECEIPTS_KEY) ?? '[]');
    if (Array.isArray(stored)) receipts = stored.filter((id): id is string => typeof id === 'string');
  } catch { /* Keep the local receipts when storage is unavailable. */ }
  return new Set(receipts);
}

/** Native OS alerts and in-app chimes share a single delivery receipt. */
export function recordNotificationDelivery(ids: readonly string[]): void {
  const known = notificationDeliveryReceipts();
  receipts = [...new Set([...known, ...ids])].slice(-MAX_RECEIPTS);
  try { window.localStorage.setItem(RECEIPTS_KEY, JSON.stringify(receipts)); }
  catch { /* Retain in memory for this renderer. */ }
}

export function getNotificationSoundEnabled(): boolean {
  try { return window.localStorage.getItem(PREFERENCE_KEY) !== 'false'; }
  catch { return true; }
}

export function setNotificationSoundEnabled(enabled: boolean): boolean {
  try {
    window.localStorage.setItem(PREFERENCE_KEY, String(enabled));
    window.dispatchEvent(new Event(CHANGE_EVENT));
    return true;
  } catch { return false; }
}

export function subscribeNotificationSound(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PREFERENCE_KEY) listener();
  };
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** How long a blocked or slow audio device may take before the chime is dropped. */
const CHIME_START_DEADLINE_MS = 1_500;
const CHIME_NOTES = [880, 1174.66];
const CHIME_NOTE_GAP_S = 0.1;
const CHIME_NOTE_LENGTH_S = 0.36;

/**
 * A quiet, two-note bell with a soft attack and a short decay.
 *
 * The returned function withdraws a chime that has not sounded yet. Once the
 * first note is scheduled the chime always plays to its end: the card it
 * announces can be read, replied to or retired within the same half second,
 * and cutting the sound there is heard as a click, not as a notification.
 */
function playChime(shouldStart: () => boolean, signal?: AbortSignal): () => void {
  let context: AudioContext | undefined;
  let timeout: number | undefined;
  let started = false;
  const close = () => {
    signal?.removeEventListener('abort', close);
    window.clearTimeout(timeout);
    void context?.close().catch(() => undefined);
  };
  try {
    context = new window.AudioContext();
    const audio = context;
    // Also closes suspended contexts: blocked autoplay must never queue a
    // surprise sound for the next click or leave audio resources behind.
    timeout = window.setTimeout(close, CHIME_START_DEADLINE_MS);
    signal?.addEventListener('abort', close, { once: true });
    void audio.resume().then(() => {
      if (audio.state !== 'running' || !getNotificationSoundEnabled() || !shouldStart()) {
        close();
        return;
      }
      started = true;
      signal?.removeEventListener('abort', close);
      window.clearTimeout(timeout);
      const start = audio.currentTime + 0.01;
      CHIME_NOTES.forEach((frequency, index) => {
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        const at = start + index * CHIME_NOTE_GAP_S;
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(frequency, at);
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(0.07, at + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + CHIME_NOTE_LENGTH_S - 0.01);
        oscillator.connect(gain).connect(audio.destination);
        oscillator.start(at);
        oscillator.stop(at + CHIME_NOTE_LENGTH_S);
      });
      // Measured from the moment the notes were scheduled, not from when the
      // context was created: a cold output device can take most of a second
      // to start, and a fixed deadline from creation closed it mid-note.
      const lengthMs = (0.01 + (CHIME_NOTES.length - 1) * CHIME_NOTE_GAP_S + CHIME_NOTE_LENGTH_S) * 1_000;
      timeout = window.setTimeout(close, lengthMs + 250);
    }).catch(close);
  } catch {
    close();
    // Sound is optional; notifications still arrive if audio is unavailable.
  }
  return () => { if (!started) close(); };
}

/** Coalesce bursts and remember delivery across polls, reloads, and windows. */
export function chimeForNotifications(
  ids: readonly string[],
  isVisible: (id: string) => boolean,
  signal?: AbortSignal,
): () => void {
  let cancelled = false;
  let stop: (() => void) | undefined;
  const cancel = () => { cancelled = true; stop?.(); };
  if (!ids.length || typeof window === 'undefined') return cancel;
  const deliver = () => {
    if (cancelled || signal?.aborted) return;
    const known = notificationDeliveryReceipts();
    const fresh = ids.filter(id => !known.has(id) && isVisible(id));
    if (!fresh.length) return;
    recordNotificationDelivery(fresh);
    // Muted notices are consumed too, so enabling sound never plays a backlog.
    if (!getNotificationSoundEnabled() || Date.now() - lastPlayedAt < 1_000) return;
    lastPlayedAt = Date.now();
    stop = playChime(() => !cancelled && !signal?.aborted && fresh.some(isVisible), signal);
  };
  // Every desktop window has an overlay; claim each delivery only once.
  if (navigator.locks) void navigator.locks.request(RECEIPTS_KEY, deliver).catch(() => undefined);
  else deliver();
  return cancel;
}
