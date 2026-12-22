// Runtime owns this one-way pipe. Its only command is one line containing
// {"type":"stop","force":false}. Bad records also request an orderly stop.
// Count bytes without retaining untrusted input. Never turn a field in a
// malformed record into a force kill or interpret a terminal as a command.
export function watchServiceStop(stop, { input = process.stdin, keepAlive = false } = {}) {
  if (input.isTTY) return () => {};
  let bytes = 0;
  let closed = false;
  function detach() {
    if (closed) return;
    closed = true;
    input.off("data", data);
    input.off("error", finish);
    input.pause();
  }
  function finish() {
    if (closed) return;
    detach();
    stop();
  }
  function data(chunk) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > 1024 || chunk.includes("\n")) finish();
  }
  input.on("error", finish);
  input.on("data", data);
  // A wrapper must exit when its target dies even if Runtime keeps stdin
  // open. Gateways instead hold the pipe through their async cleanup.
  if (!keepAlive) input.unref?.();
  return detach;
}

// An incomplete HTTP header or body can otherwise outlive the shortest
// supervisor grace period (five seconds). Let active replies finish first.
export function drainServiceHttp(server) {
  return new Promise((resolve) => {
    const deadline = setTimeout(() => server.closeAllConnections(), 2_000);
    deadline.unref();
    server.close(() => {
      clearTimeout(deadline);
      resolve();
    });
  });
}
