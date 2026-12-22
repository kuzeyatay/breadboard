// A server-owned event pump outlives any one browser SSE connection. Route
// handlers attach lightweight viewers to it; navigating away only removes that
// viewer while the upstream runtime stream keeps running and being persisted.

// Only complete, public speech snapshots are replaceable. A matching chat
// draft is additive. Everything else seals the current snapshot in order.
type ReplayHint = { voiceSnapshot: string } | "draft";
type Frame = Uint8Array | (() => Uint8Array);
type AnswerOnStop = (conversationId: number, clientMessageId: string) => string | undefined;
// A stalled viewer reads from the shared replay log once its live queue
// reaches this size. One complete event can straddle the high water mark.
const LIVE_BYTES = 256 * 1024;

export interface DetachedEventPumpSink {
  emit(chunk: Frame, replay?: ReplayHint): void;
  markConnected(): void;
  reuseWhile(check: () => boolean): void;
  answerOnStop(read: AnswerOnStop): void;
  close(): void;
}

type Subscriber = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  next: number;
  signal: AbortSignal;
  onAbort: () => void;
};

type DrivePump = (sink: DetachedEventPumpSink) => Promise<void>;

class DetachedEventPump {
  readonly key: string;
  private readonly drive: DrivePump;
  private readonly chunks: (Frame | undefined)[] = [];
  private voice?: { key: string; index: number };
  private readonly subscribers = new Set<Subscriber>();
  private connected = false;
  private closed = false;
  private started = false;
  private reusable: () => boolean = () => true;
  private answer?: AnswerOnStop;
  private readonly settledPromise: Promise<void>;
  private resolveSettled!: () => void;

  constructor(key: string, drive: DrivePump) {
    this.key = key;
    this.drive = drive;
    this.settledPromise = new Promise((resolve) => {
      this.resolveSettled = resolve;
    });
  }

  start(onSettled: () => void): void {
    if (this.started) return;
    this.started = true;
    const settle = () => {
      this.close();
      onSettled();
      this.resolveSettled();
    };
    let driving: Promise<void>;
    try {
      driving = this.drive({
        emit: (chunk, replay) => this.emit(chunk, replay),
        markConnected: () => this.markConnected(),
        reuseWhile: (check) => { this.reusable = check; },
        answerOnStop: (read) => { this.answer = read; },
        close: () => this.close(),
      });
    } catch (error) {
      // Session setup can throw before the driver returns its promise.
      // Release the registry entry before the caller handles the failure.
      settle();
      throw error;
    }
    void driving
      .catch(() => {
        // The runtime-specific driver emits and audits its own error before it
        // settles. This guard still guarantees that attached responses close.
      })
      .finally(settle);
  }

  /** Join the server-owned driver without attaching an SSE viewer. */
  settled(): Promise<void> {
    return this.settledPromise;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get canReuse(): boolean {
    return !this.closed && this.reusable();
  }

  answerAtStop(conversationId: number, clientMessageId: string) {
    if (!this.closed) return this.answer?.(conversationId, clientMessageId);
  }

  /** Stop replay immediately when the owning turn is cancelled, even if the
   * upstream iterator is still unwinding. Its cleanup remains joinable. */
  retire(terminalFrame?: Uint8Array): void {
    if (terminalFrame) this.emit(terminalFrame);
    this.close();
    this.chunks.length = 0;
  }

  response(
    signal: AbortSignal,
    extraHeaders: Record<string, string>,
  ): Response {
    let subscriber: Subscriber | null = null;
    const readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (signal.aborted) {
          controller.close();
          return;
        }
        const onAbort = () => {
          if (!subscriber) return;
          this.detach(subscriber);
          subscriber = null;
          controller.close();
        };
        subscriber = { controller, next: 0, signal, onAbort };

        if (this.connected) {
          controller.enqueue(new TextEncoder().encode(": connected\n\n"));
        }
        this.flush(subscriber);

        if (this.closed) {
          controller.close();
          subscriber = null;
          return;
        }

        this.subscribers.add(subscriber);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      },
      pull: () => {
        if (subscriber) this.flush(subscriber);
      },
      cancel: () => {
        if (subscriber) this.detach(subscriber);
        subscriber = null;
      },
    }, { highWaterMark: LIVE_BYTES, size: chunk => chunk.byteLength });

    return new Response(readable, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        ...extraHeaders,
      },
    });
  }

  publish(chunk: Uint8Array): void {
    this.emit(chunk);
  }

  // Use one cursor per reader, so reconnects and slow readers share the same
  // ordering and never need a second growing list of pending snapshots.
  private flush(subscriber: Subscriber): void {
    const { controller } = subscriber;
    while (subscriber.next < this.chunks.length && (this.closed || (controller.desiredSize ?? 0) > 0)) {
      const index = subscriber.next++;
      const frame = this.chunks[index];
      if (!frame) continue;
      if (typeof frame === "function") {
        const bytes = frame();
        this.chunks[index] = bytes;
        controller.enqueue(bytes);
      } else {
        controller.enqueue(frame);
      }
    }
  }

  private emit(chunk: Frame, replay?: ReplayHint): void {
    if (this.closed) return;
    if (replay && replay !== "draft") {
      if (this.voice?.key === replay.voiceSnapshot) {
        // Keep the new snapshot at its actual position relative to draft
        // deltas, without shifting the rest of the replay buffer on each word.
        if (this.voice.index === this.chunks.length - 1) {
          this.chunks.pop();
          // A fast reader has already passed this slot. Deliver its new
          // snapshot as usual, while blocked readers keep their earlier place.
          for (const subscriber of this.subscribers) {
            if (subscriber.next > this.voice.index) subscriber.next = this.voice.index;
          }
        } else this.chunks[this.voice.index] = undefined;
      }
      this.voice = { key: replay.voiceSnapshot, index: this.chunks.length };
    } else if (replay !== "draft") {
      this.voice = undefined;
    }
    this.chunks.push(chunk);
    for (const subscriber of this.subscribers) {
      try {
        this.flush(subscriber);
      } catch {
        this.detach(subscriber);
      }
    }
  }

  private markConnected(): void {
    if (this.closed || this.connected) return;
    this.connected = true;
    const frame = new TextEncoder().encode(": connected\n\n");
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber.controller.enqueue(frame);
      } catch {
        this.detach(subscriber);
      }
    }
  }

  private detach(subscriber: Subscriber): void {
    if (!this.subscribers.delete(subscriber)) return;
    subscriber.signal.removeEventListener("abort", subscriber.onAbort);
    // Deliberately do not stop the driver. The Hermes run belongs to the
    // durable conversation, not to whichever React page happens to be open.
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.answer = undefined;
    for (const subscriber of [...this.subscribers]) {
      subscriber.signal.removeEventListener("abort", subscriber.onAbort);
      try {
        // The last snapshot and every control/draft event must reach an
        // attached viewer before retirement clears replay for the next turn.
        this.flush(subscriber);
        subscriber.controller.close();
      } catch {
        // A browser can disappear between the terminal frame and close().
      }
    }
    this.subscribers.clear();
  }
}

type PumpRegistryGlobal = typeof globalThis & {
  __breadboardDetachedEventPumps?: Map<string, DetachedEventPump>;
  __breadboardSettlingEventPumps?: Set<DetachedEventPump>;
  __breadboardGoalContinuationPromises?: Map<number, Promise<void>>;
  __breadboardTaskRecoveryPromises?: Map<string, Promise<void>>;
  __breadboardChatCoordinationPromises?: Map<number, Promise<void>>;
};

function registry(): Map<string, DetachedEventPump> {
  const root = globalThis as PumpRegistryGlobal;
  root.__breadboardDetachedEventPumps ??= new Map();
  return root.__breadboardDetachedEventPumps;
}

function settlingPumps(): Set<DetachedEventPump> {
  const root = globalThis as PumpRegistryGlobal;
  root.__breadboardSettlingEventPumps ??= new Set();
  return root.__breadboardSettlingEventPumps;
}

// The producer holds the open answer separately from tool narration. Read
// that buffer once when Stop seals the row, before retiring the producer.
// No per-token persistence, replay parsing or reliance on a connected viewer.
export function pendingAnswerAtStop(conversationId: number, clientMessageId: string): string {
  for (const pump of registry().values()) {
    try {
      const text = pump.answerAtStop?.(conversationId, clientMessageId);
      if (text?.trim()) return text;
    } catch {
      // Stop must still seal the row if the producer has lost its binding.
    }
  }
  return "";
}

/** Capture the current producer before asynchronous cancellation. A newer
 * turn can replace it while cleanup waits; never retire that replacement. */
export function captureEventPumpRetirement(key: string): (terminalFrame?: Uint8Array) => void {
  const pump = registry().get(key);
  return (terminalFrame) => pump?.retire(terminalFrame);
}

/** Append a frame to a live pump, so attached viewers and every later replay
 * see it. Used when a decision for the turn arrives outside the runtime stream
 * (a question answered from a notification). No-op without an open pump. */
export function publishToEventPump(key: string, chunk: Uint8Array): void {
  const pump = registry().get(key);
  if (pump && !pump.isClosed) pump.publish(chunk);
}

export function acquireDetachedEventPump(
  key: string,
  drive: DrivePump,
): DetachedEventPump {
  const pumps = registry();
  const existing = pumps.get(key);
  // A terminal frame closes the viewers before upstream iterator cleanup
  // finishes. A quick follow-up needs a fresh pump, not the preceding answer's
  // replay buffer. Live reconnects still share the current pump.
  if (existing?.canReuse) return existing;
  existing?.retire();

  const created = new DetachedEventPump(key, drive);
  pumps.set(key, created);
  settlingPumps().add(created);
  created.start(() => {
    if (pumps.get(key) === created) pumps.delete(key);
    settlingPumps().delete(created);
  });
  return created;
}

/**
 * Wait until every pump currently owned by this process has settled.
 *
 * Runtime V2 finite workers use this after dispatching unattended turns. The
 * old coordinator could return from a tick while its process-global pump kept
 * running; a disposable worker must explicitly join that same durable work
 * before its native owner lets the process exit.
 */
export async function waitForDetachedEventPumps(): Promise<void> {
  const goals = () => (globalThis as PumpRegistryGlobal).__breadboardGoalContinuationPromises;
  const recoveries = () => (globalThis as PumpRegistryGlobal).__breadboardTaskRecoveryPromises;
  const coordination = () => (globalThis as PumpRegistryGlobal).__breadboardChatCoordinationPromises;
  while (registry().size > 0 || settlingPumps().size > 0 || goals()?.size || recoveries()?.size || coordination()?.size) {
    await Promise.allSettled([
      // A replaced terminal pump may still schedule a goal or task recovery
      // during cleanup. Finite workers must keep joining that work too.
      ...[...new Set([...registry().values(), ...settlingPumps()])].map((pump) => pump.settled()),
      ...[...(goals()?.values() ?? [])],
      ...[...(recoveries()?.values() ?? [])],
      ...[...(coordination()?.values() ?? [])],
    ]);
  }
}
