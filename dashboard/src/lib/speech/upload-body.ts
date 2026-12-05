import { RouteError } from "@/lib/server-auth";

// Bound the whole multipart message while leaving room for its headers and fields.
export const SPEECH_MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

export async function readSpeechUpload<T>(
  request: Request,
  maxBytes: number,
  tooLargeMessage: string,
  read: (body: Response) => Promise<T>,
): Promise<T> {
  if (Number(request.headers.get("content-length")) > maxBytes) throw new RouteError(413, tooLargeMessage);
  let received = 0;
  const cap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > maxBytes) throw new RouteError(413, tooLargeMessage);
      controller.enqueue(chunk);
    },
  });
  try {
    request.signal.throwIfAborted();
    const stream = request.body?.pipeThrough(cap, { signal: request.signal });
    return await read(new Response(stream, { headers: request.headers }));
  } catch (error) {
    if (request.signal.aborted) throw new RouteError(499, "The speech upload was cancelled.");
    if (error instanceof RouteError) throw error;
    throw new RouteError(400, "The speech upload could not be read.");
  }
}
