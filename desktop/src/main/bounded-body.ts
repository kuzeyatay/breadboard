export type BoundedBody = { parts: Uint8Array<ArrayBuffer>[]; size: number };

/** Finish checking the size before opening the upstream request. A rejected
 * upload must never reach the service, even in part. */
export async function readBoundedBody(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  limit: number,
): Promise<BoundedBody | null> {
  const reader = body.getReader();
  const parts: BoundedBody["parts"] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      if (part.value.byteLength) parts.push(part.value);
    }
  } finally { reader.releaseLock(); }
  return { parts, size };
}

/** Consume this private, one-use upload in order. Passing a whole recording
 * as a BufferSource makes fetch duplicate it again. Keep the known length
 * and let the transport pull each validated chunk as it needs it. */
export function uploadInit(data: BoundedBody | undefined, headers: Headers): RequestInit & { duplex?: "half" } {
  if (!data) return {};
  const { parts, size } = data;
  if (size === 0) return { body: new ArrayBuffer(0) };
  if (parts.length === 1 && size <= 64 * 1024) return { body: parts[0] };
  headers.set("Content-Length", String(size));
  parts.reverse();
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      controller.enqueue(parts.pop()!);
      if (parts.length === 0) controller.close();
    },
    cancel() { parts.length = 0; },
  });
  return { body, duplex: "half" };
}
