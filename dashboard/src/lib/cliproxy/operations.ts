const shared = globalThis as typeof globalThis & {
  __breadboardCliproxyOperations?: Map<string, Promise<unknown>>;
};

/** Route bundles in the same dashboard share the proxy and its credential files. */
export async function serializeCliproxyOperation<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const operations = shared.__breadboardCliproxyOperations ??= new Map();
  const previous = operations.get(key);
  const current = (previous ?? Promise.resolve()).catch(() => undefined).then(operation);
  operations.set(key, current);
  try {
    return await current;
  } finally {
    if (operations.get(key) === current) operations.delete(key);
  }
}
