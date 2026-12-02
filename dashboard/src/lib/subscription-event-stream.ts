/** Own the subscription and heartbeat for as long as the HTTP reader is attached. */
export function subscriptionEventStream(
  signal: AbortSignal,
  heartbeat: string,
  intervalMs: number,
  subscribe: (send: (record: string) => void, end: () => void) => () => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let release = () => {};
  return new ReadableStream({
    start(controller) {
      if (signal.aborted) { controller.close(); return; }
      let open = true;
      let unsubscribe: (() => void) | undefined;
      let timer: ReturnType<typeof setInterval> | undefined;
      const end = () => { if (open) { release(); controller.close(); } };
      release = () => {
        if (!open) return;
        open = false;
        signal.removeEventListener("abort", end);
        clearInterval(timer);
        unsubscribe?.();
      };
      const send = (record: string) => { if (open) controller.enqueue(encoder.encode(record)); };
      signal.addEventListener("abort", end, { once: true });
      try {
        unsubscribe = subscribe(send, end);
        // A subscriber may replay its terminal event before returning the disposer.
        if (!open) { unsubscribe(); return; }
        timer = setInterval(() => { if ((controller.desiredSize ?? 0) > 0) send(heartbeat); }, intervalMs);
      } catch (error) {
        release();
        throw error;
      }
    },
    cancel() { release(); },
  });
}
