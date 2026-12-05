import { playSpeechBlob, playSubscriptionText, stopSpeechPlayback } from './playback';
import { speechRequest } from './request-client';
import { speakableText } from './voice-conversation';

export async function speakNotification(text: string, signal: AbortSignal, requireCompletion = false): Promise<void> {
  text = await speakableText(text, signal);
  if (!text || signal.aborted) {
    if (requireCompletion) throw new Error("There is no suggestion to read.");
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => { signal.removeEventListener('abort', stop); if (error) reject(error); else resolve(); };
    const stop = () => { stopSpeechPlayback(); finish(); };
    signal.addEventListener('abort', stop, { once: true });
    void (async () => {
      if (await playSubscriptionText(text, finish, signal, requireCompletion)) return;
      signal.throwIfAborted();
      const response = await speechRequest('/api/speech/synthesize', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal });
      if (!response.ok) { const body = await response.json().catch(() => null); throw new Error(body?.error || 'The selected voice could not read this notification.'); }
      const blob = await response.blob(); signal.throwIfAborted();
      await playSpeechBlob(blob, finish, undefined, requireCompletion);
    })().catch(error => finish(signal.aborted ? undefined : error));
  });
}
