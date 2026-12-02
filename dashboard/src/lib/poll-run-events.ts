type RunEvent = { sequenceNumber: number; type: string };

/** A disconnected subscriber releases its timer without stopping the durable run. */
export function pollRunEvents(
  signal: AbortSignal,
  since: number,
  read: (cursor: number) => readonly RunEvent[],
  terminal: () => boolean,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let interval: ReturnType<typeof setInterval> | undefined;
  let abort: (() => void) | undefined;
  const release = () => {
    if (interval !== undefined) clearInterval(interval);
    if (abort) signal.removeEventListener("abort", abort);
    interval = undefined;
    abort = undefined;
  };
  return new ReadableStream({
    start(controller) {
      const close = () => { release(); controller.close(); };
      if (signal.aborted) { close(); return; }
      const flush = () => {
        for (const event of read(since)) {
          controller.enqueue(encoder.encode(`id: ${event.sequenceNumber}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
          since = event.sequenceNumber;
        }
        return terminal();
      };
      // The first read also enforces run ownership before the route sends headers.
      if (flush()) { close(); return; }
      abort = close;
      signal.addEventListener("abort", abort, { once: true });
      interval = setInterval(() => {
        if ((controller.desiredSize ?? 0) <= 0) return;
        try {
          if (flush()) close();
          else controller.enqueue(encoder.encode(": ping\n\n"));
        } catch { close(); }
      }, 600);
    },
    cancel: release,
  });
}
