import { componentPath } from "./runtime-v2-paths.mjs";
import { drainServiceHttp } from "./runtime-v2-service-stop.mjs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// Upstream exports its listening server. Keep its reviewed checkout intact and
// translate the Windows supervisor's stop request into an HTTP drain here.
if (process.env.HOST !== "127.0.0.1") throw new Error("Managed PenEcho requires a loopback host.");
const server = createRequire(import.meta.url)(componentPath(fileURLToPath(new URL("../../", import.meta.url)), "penecho", "server.js"));
const sockets = new Map();
let stopping = false;
server.on("connection", socket => {
  if (stopping) {
    socket.destroy();
    return;
  }
  sockets.set(socket, 0);
  socket.once("close", () => sockets.delete(socket));
});
server.prependListener("request", (req, res) => {
  const socket = req.socket;
  sockets.set(socket, (sockets.get(socket) ?? 0) + 1);
  const done = () => {
    res.off("finish", done);
    res.off("close", done);
    const active = sockets.get(socket);
    if (active === undefined) return;
    sockets.set(socket, active - 1);
    if (stopping && active === 1) socket.end();
  };
  res.once("finish", done);
  res.once("close", done);
});

function stop() {
  if (stopping) return;
  stopping = true;
  process.stdin.pause();
  process.stdin.unref?.();
  // Give an admitted reply time to finish. A stalled body or a long
  // provider call must still disconnect inside Runtime's four-second grace.
  void drainServiceHttp(server);
  // Node also tracks idle keep-alives. A preconnect or incomplete header has
  // no active response and may otherwise keep the process alive for a minute.
  for (const [socket, active] of sockets) if (active === 0) socket.destroy();
}

server.once("error", error => {
  process.exitCode = 1;
  console.error("[runtime-v2-penecho] HTTP server failed:", error.code ?? "SERVER_ERROR");
  stop();
});

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("error", stop);
process.stdin.on("data", chunk => {
  buffered += chunk;
  if (Buffer.byteLength(buffered) > 1024) {
    process.exitCode = 1;
    stop();
    return;
  }
  const end = buffered.indexOf("\n");
  if (end < 0) return;
  try {
    const record = JSON.parse(buffered.slice(0, end));
    if (record?.type !== "stop" || record.force !== false || Object.keys(record).length !== 2) throw Error();
  } catch {
    process.exitCode = 1;
  }
  stop();
});
process.stdin.unref?.();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
