import { DICTATION_WORKLET_SOURCE } from './dictation-worklet';

export type BufferedDictationAudio = {
  stream: MediaStream;
  /** The level meter can borrow this context until the live buffer closes. */
  context?: AudioContext;
  ready?: Promise<void>;
  start(): void;
  stopCapture(): void;
  /** Time of the last audible frame sent, or zero for a silent recording. */
  finish(): Promise<number>;
  close(): void;
};

type CaptureContext = { context: AudioContext; loaded: Promise<void>; waking?: Promise<void> };
let standby: CaptureContext | undefined;

function createCaptureContext(suspend: boolean): CaptureContext {
  const context = new AudioContext();
  const loaded = (async () => {
    const url = URL.createObjectURL(new Blob([DICTATION_WORKLET_SOURCE], { type: 'text/javascript' }));
    try {
      await Promise.all([suspend ? context.suspend() : context.resume(), context.audioWorklet.addModule(url)]);
    } finally { URL.revokeObjectURL(url); }
  })();
  return { context, loaded };
}

/** Compile the capture worklet locally. No media device, RTC peer, or provider
 * session is acquired. Each hold consumes its own context and audio queue. */
export function prepareDictationCapture() {
  // A cancelled or denied permission request can leave an unused context
  // waking up. Retire that context instead of leaving audio running at idle.
  if (standby?.waking) closeDictationCapture();
  if (standby || typeof AudioContext === 'undefined') return;
  try {
    const prepared = standby = createCaptureContext(true);
    void prepared.loaded.catch(() => {
      if (standby === prepared) closeDictationCapture();
    });
  } catch { /* The recorder can still use its complete MediaRecorder backup. */ }
}

/** Wake only the local audio graph while Windows opens the microphone. */
export function wakeDictationCapture() {
  const prepared = standby;
  if (!prepared || prepared.waking) return;
  prepared.waking = prepared.loaded.then(() => prepared.context.resume());
  void prepared.waking.catch(() => {
    if (standby === prepared) closeDictationCapture();
  });
}

export function closeDictationCapture() {
  const prepared = standby; standby = undefined;
  if (prepared) void prepared.context.close().catch(() => {});
}

/** Capture and queue on the audio thread so provider setup cannot drop speech. */
export function bufferDictationAudio(microphone: MediaStream): BufferedDictationAudio {
  const prepared = standby; standby = undefined;
  const { context, loaded } = prepared ?? createCaptureContext(false);
  const source = context.createMediaStreamSource(microphone);
  const destination = context.createMediaStreamDestination();
  const sink = context.createGain(); sink.gain.value = 0;
  const createdAt = performance.now();
  let processor: AudioWorkletNode | undefined;
  let started = false, capturing = true, closed = false, startupMs = 0;
  let processingError: Error | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let drain: Promise<number> | undefined, resolveDrain: ((lastAudioAt: number) => void) | undefined, rejectDrain: ((error: Error) => void) | undefined;
  const connect = async () => {
    await loaded;
    if (closed || !capturing) throw new DOMException('Audio buffer closed', 'AbortError');
    processor = new AudioWorkletNode(context, 'breadboard-dictation-buffer', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    processor.port.onmessage = event => {
      if (event.data?.type !== 'drained') return;
      clearTimeout(drainTimer);
      resolveDrain?.(Math.max(0, Date.now() - event.data.trailingMs));
      resolveDrain = rejectDrain = undefined;
    };
    processor.onprocessorerror = () => {
      processingError = new Error('Dictation audio stopped processing');
      rejectDrain?.(processingError);
    };
    processor.connect(destination); processor.connect(sink); sink.connect(context.destination);
    source.connect(processor);
    if (started) processor.port.postMessage('start');
    if (prepared) await (prepared.waking ?? context.resume());
  };
  // A stalled worklet load or context resume must not strand the complete
  // MediaRecorder backup behind an unresolved live connection.
  let cancelSetup: (() => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Dictation audio did not initialize')), 3000);
    cancelSetup = () => { clearTimeout(timer); reject(new DOMException('Audio buffer closed', 'AbortError')); };
    void connect().then(resolve, reject).finally(() => { clearTimeout(timer); cancelSetup = undefined; });
  });
  void ready.catch(() => {});
  return {
    stream: destination.stream, context, ready,
    start() {
      if (closed || started) return;
      startupMs = performance.now() - createdAt;
      started = true; processor?.port.postMessage('start');
    },
    stopCapture() { capturing = false; processor?.port.postMessage('stop'); source.disconnect(); },
    finish() {
      if (closed) return Promise.reject(new DOMException('Audio buffer closed', 'AbortError'));
      if (processingError) return Promise.reject(processingError);
      capturing = false; source.disconnect();
      if (!drain) {
        drain = new Promise<number>((resolve, reject) => { resolveDrain = resolve; rejectDrain = reject; });
        void ready.then(() => { if (!closed) processor?.port.postMessage('finish'); }, error => rejectDrain?.(error));
        // Once playback starts it drains at least as fast as capture. A long
        // hold should not add minutes of delay when an audio thread stalls.
        drainTimer = setTimeout(() => rejectDrain?.(new Error('Dictation audio stopped processing')), startupMs + 3000);
      }
      return drain;
    },
    close() {
      if (closed) return;
      closed = true; capturing = false; clearTimeout(drainTimer); cancelSetup?.();
      rejectDrain?.(new DOMException('Audio buffer closed', 'AbortError'));
      source.disconnect(); processor?.disconnect(); processor?.port.close(); sink.disconnect();
      destination.stream.getTracks().forEach(track => track.stop());
      void context.close().catch(() => {});
    },
  };
}
