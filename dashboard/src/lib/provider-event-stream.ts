/** Tie a request-owned model stream to both ways an HTTP consumer can disconnect. */
export function providerEventStream(
  signal: AbortSignal,
  upstream: AbortController,
  produce: (send: (record: string) => void) => Promise<void>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let open = true;
  let onAbort: (() => void) | undefined;
  const stop = () => {
    if (!open) return;
    open = false;
    if (onAbort) signal.removeEventListener("abort", onAbort);
    upstream.abort();
  };
  return new ReadableStream({
    async start(controller) {
      onAbort = () => { if (open) { stop(); controller.close(); } };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await produce(record => {
          if (open) controller.enqueue(encoder.encode(record));
        });
        if (open) controller.close();
      } catch (error) {
        if (open) { stop(); controller.error(error); }
      } finally {
        open = false;
        signal.removeEventListener("abort", onAbort);
      }
    },
    cancel: stop,
  });
}
