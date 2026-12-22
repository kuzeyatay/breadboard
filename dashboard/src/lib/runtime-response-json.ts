/** A malformed or oversized service reply. Transport errors and aborts retain their original cause. */
export class RuntimeResponseFormatError extends Error {}

/** Bound the decoded body as well as the declared length. Cancellation is
 * best effort and must never hold a service's startup or lease open. */
export async function readRuntimeResponseBytes(response: Response, maximumBytes: number, service: string): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  const tooLarge = () => new RuntimeResponseFormatError(`${service} response exceeds the ${maximumBytes}-byte limit.`);
  if (declared !== null) {
    const length = Number(declared);
    const valid = /^\d+$/.test(declared) && Number.isSafeInteger(length);
    if (!valid || length > maximumBytes) {
      void response.body?.cancel().catch(() => undefined);
      if (valid) throw tooLarge();
      throw new RuntimeResponseFormatError(`${service} returned an invalid Content-Length header.`);
    }
  }
  if (!response.body) return new Uint8Array(0);

  const reader = response.body.getReader();
  let bytes = new Uint8Array(0);
  let used = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const needed = used + value.byteLength;
      if (needed > maximumBytes) throw tooLarge();
      if (needed > bytes.length) {
        const capacity = Math.min(maximumBytes, Math.max(4096, bytes.length * 2, needed));
        const larger = new Uint8Array(capacity);
        larger.set(bytes.subarray(0, used));
        bytes = larger;
      }
      bytes.set(value, used);
      used = needed;
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally { reader.releaseLock(); }
  return bytes.subarray(0, used);
}

export async function readRuntimeResponseJson(response: Response, maximumBytes: number, service: string): Promise<unknown> {
  const bytes = await readRuntimeResponseBytes(response, maximumBytes, service);
  if (!bytes.length) throw new RuntimeResponseFormatError(`${service} returned an empty response body.`);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new RuntimeResponseFormatError(`${service} returned invalid UTF-8.`); }
  try { return JSON.parse(text) as unknown; }
  catch { throw new RuntimeResponseFormatError(`${service} returned invalid JSON.`); }
}
