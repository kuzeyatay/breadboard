import http from "node:http";
import { once } from "node:events";
import { startDashboardWatchdog } from "../../scripts/runtime-v2-dashboard-watchdog.mjs";

const server = http.createServer((request, response) => {
  if (request.url === "/active") {
    response.write("first");
    process.once("message", () => response.end("last"));
  } else {
    response.end("ok");
  }
});
// Reserve an ephemeral port to supply the watchdog before the real listen.
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
await new Promise(resolve => server.close(resolve));
startDashboardWatchdog({ port, sqlite: null });
process.once("SIGTERM", signal => {
  server.close(() => process.exit(signal === "SIGTERM" ? 143 : 1));
  process.send("closing");
});
server.listen(port, "127.0.0.1", () => process.send(port));
