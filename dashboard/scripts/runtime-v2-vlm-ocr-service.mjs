import { spawn } from "node:child_process";
import { watchServiceStop } from "./runtime-v2-service-stop.mjs";

const MAX_CHILD_RESTARTS = 3;
const CHILD_RESTART_BACKOFF_MS = [1_000, 2_000, 4_000];
const STABLE_CHILD_UPTIME_MS = 5 * 60_000;
// The Vulkan-backed llama.cpp child retains native graph allocations across a
// long sequence of unrelated page images. Keep that growth inside the service
// lease by recycling only the native child after a bounded amount of useful
// work. The parent stays alive, so Runtime V2 keeps the lease and endpoint.
const MAX_CHILD_COMPLETED_REQUESTS = 192;
const CHILD_RECYCLE_DELAY_MS = 1_000;
const SLOT_RELEASE_MARKER = "slot      release:";

function fail(message) {
  throw new Error(message);
}

function boundedText(value, fallback, maximum = 4_096) {
  const text = (value ?? "").trim();
  if (!text) return fallback;
  if (Buffer.byteLength(text, "utf8") > maximum || /\p{Cc}/u.test(text)) {
    fail("The sealed VLM OCR service configuration is invalid.");
  }
  return text;
}

function boundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt((value ?? "").trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : fallback;
}

function servicePort(argv) {
  if (argv.length !== 2 || argv[0] !== "--port" || !/^\d{1,5}$/u.test(argv[1])) {
    fail("The Runtime V2 VLM OCR service requires one bounded --port argument.");
  }
  const port = Number(argv[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    fail("The Runtime V2 VLM OCR service port is invalid.");
  }
  return port;
}

function launchShape(port) {
  if (process.env.VLM_OCR_RUNTIME_MANAGED !== "1") {
    fail("The VLM OCR service may only run in Runtime-managed mode.");
  }
  const baseUrl = new URL(boundedText(process.env.VLM_OCR_BASE_URL, ""));
  if (
    baseUrl.protocol !== "http:" ||
    baseUrl.hostname !== "127.0.0.1" ||
    Number(baseUrl.port) !== port ||
    baseUrl.pathname.replace(/\/+$/u, "") !== "/v1" ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    fail("The allocated VLM OCR endpoint is invalid.");
  }

  const binary = boundedText(process.env.VLM_OCR_SERVER_BINARY, "llama-server", 2_048);
  const contextSize = boundedInteger(process.env.VLM_OCR_CONTEXT_SIZE, 10_240, 2_048, 1_048_576);
  const maximumTokens = boundedInteger(process.env.VLM_OCR_MAX_TOKENS, 4_096, 256, 1_048_576);
  const parallelSlots = boundedInteger(process.env.VLM_OCR_CONCURRENCY, 1, 1, 8);
  const args = [
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--alias",
    "hunyuan-ocr",
    "--ctx-size",
    String(contextSize),
    "--n-predict",
    String(maximumTokens),
    "--parallel",
    String(parallelSlots),
    // OCR page images do not share reusable prompt state. llama.cpp otherwise
    // keeps an 8 GiB RAM cache and retains vision allocations across pages.
    "--cache-ram",
    "0",
    "--no-cache-prompt",
    "--jinja",
  ];

  const model = process.env.VLM_OCR_MODEL_PATH?.trim();
  const mmproj = process.env.VLM_OCR_MMPROJ_PATH?.trim();
  if (model || mmproj) {
    if (!model || !mmproj) fail("Both sealed VLM OCR model paths are required together.");
    args.push("--model", model, "--mmproj", mmproj);
  } else {
    args.push(
      "-hf",
      boundedText(
        process.env.VLM_OCR_HF_REPO,
        "ggml-org/HunyuanOCR-GGUF:Q8_0",
        1_024,
      ),
    );
  }

  const gpuLayers = process.env.VLM_OCR_GPU_LAYERS?.trim();
  if (gpuLayers) {
    const parsed = boundedInteger(gpuLayers, -1, 0, 999);
    if (parsed < 0) fail("The sealed VLM OCR GPU layer count is invalid.");
    args.push("--n-gpu-layers", String(parsed));
  }
  return { binary, args, localWeights: Boolean(model) };
}

// Runtime may detach its log pipes before the job has finished. Keep
// draining the native process so a full or broken pipe cannot stall OCR.
function logSink(output) {
  const paused = new Set();
  let open = true;
  function resume() {
    for (const stream of paused) stream.resume();
    paused.clear();
  }
  function disable() {
    open = false;
    resume();
  }
  output.on("drain", resume);
  output.on("error", disable);
  output.once("close", disable);
  return (chunk, source) => {
    if (!open) return;
    try {
      if (!output.write(chunk) && source && open) {
        source.pause();
        paused.add(source);
      }
    } catch {
      disable();
    }
  };
}

const log = logSink(process.stderr);
const output = logSink(process.stdout);

function main() {
  const port = servicePort(process.argv.slice(2));
  const { binary, args, localWeights } = launchShape(port);
  // A publishing lease can outlive page processing by hours. Keep the
  // endpoint ready but let llama.cpp release idle local weights. Never
  // trigger a fresh download for a remote model on wake.
  let sleepOnIdle = localWeights;
  let stopping = false;
  let child = null;
  let restartTimer = null;
  let restarts = 0;

  const retry = (detail) => {
    if (stopping) return;
    if (restarts >= MAX_CHILD_RESTARTS) {
      log(`[runtime-v2-vlm-ocr] ${detail}; exhausted ${MAX_CHILD_RESTARTS} in-lease child restarts\n`);
      process.exitCode = 1;
      return;
    }
    const backoff = CHILD_RESTART_BACKOFF_MS[restarts] ?? 4_000;
    restarts += 1;
    log(`[runtime-v2-vlm-ocr] ${detail}; restarting child ${restarts}/${MAX_CHILD_RESTARTS} in ${backoff}ms\n`);
    restartTimer = setTimeout(launch, backoff);
  };

  function launch() {
    restartTimer = null;
    if (stopping || child) return;
    const launchedAt = performance.now();
    let launched;
    try {
      const argv = sleepOnIdle ? [...args, "--sleep-idle-seconds", "300"] : args;
      launched = spawn(binary, argv, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      retry(`child launch failed: ${error.message}`);
      return;
    }
    child = launched;
    let completedRequests = 0;
    let startupTail = "";
    let releaseScanTail = "";
    let recycleRequested = false;
    let recycleAt = MAX_CHILD_COMPLETED_REQUESTS;

    function recycleFailed() {
      if (child !== launched || !recycleRequested) return;
      recycleRequested = false;
      // Do not repeatedly signal a busy child on every log chunk.
      recycleAt = completedRequests + 8;
      log("[runtime-v2-vlm-ocr] native child still running, deferring recycle\n");
    }

    launched.stdout?.on("error", () => {});
    launched.stderr?.on("error", () => {});
    launched.stdout?.on("data", (chunk) => output(chunk, launched.stdout));
    launched.stderr?.on("data", (chunk) => {
      log(chunk, launched.stderr);
      if (stopping || child !== launched) return;
      const message = chunk.toString("utf8");
      // Older development binaries may reject this option. Only drop it
      // on that specific diagnostic, using the existing bounded retries.
      if (sleepOnIdle && !completedRequests && performance.now() - launchedAt < 30_000) {
        const startup = startupTail + message;
        if (/(?:unknown|invalid|unrecognized|unexpected) (?:argument|option)[^\r\n]{0,40}--sleep-idle-seconds/i.test(startup)) {
          sleepOnIdle = false;
        }
        startupTail = startup.slice(-96);
      }
      const text = releaseScanTail + message;
      let from = 0;
      while (true) {
        const found = text.indexOf(SLOT_RELEASE_MARKER, from);
        if (found < 0) break;
        completedRequests += 1;
        from = found + SLOT_RELEASE_MARKER.length;
      }
      releaseScanTail = text.slice(-(SLOT_RELEASE_MARKER.length - 1));
      if (completedRequests >= recycleAt && !recycleRequested) {
        recycleRequested = true;
        log(`[runtime-v2-vlm-ocr] recycling native child after ${completedRequests} completed OCR requests\n`);
        setTimeout(() => {
          if (stopping || child !== launched || !recycleRequested) return;
          try {
            if (!launched.kill()) recycleFailed();
          } catch {
            recycleFailed();
          }
        }, 0);
      }
    });

    launched.on("error", (error) => {
      if (child !== launched) return;
      // Node also emits "error" when kill fails. The PID is still alive
      // and owns the port. Only "exit" can authorize a replacement.
      if (launched.pid) {
        recycleFailed();
        return;
      }
      child = null;
      retry(`child launch failed: ${error.message}`);
    });
    launched.once("exit", (code, signal) => {
      if (child !== launched) return;
      child = null;
      if (stopping) return;
      const reason = signal
        ? `child exited from signal ${signal}`
        : `child exited with code ${code ?? "unknown"}`;
      if (recycleRequested) {
        restarts = 0;
        log(`[runtime-v2-vlm-ocr] ${reason}; restarting recycled child in ${CHILD_RECYCLE_DELAY_MS}ms\n`);
        restartTimer = setTimeout(launch, CHILD_RECYCLE_DELAY_MS);
        return;
      }
      if (performance.now() - launchedAt >= STABLE_CHILD_UPTIME_MS) restarts = 0;
      retry(reason);
    });
  }

  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (restartTimer) clearTimeout(restartTimer);
    try {
      child?.kill();
    } catch {
      // The authoritative Runtime job tree still provides the forced boundary.
    }
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  watchServiceStop(stop);
  launch();
}

try {
  main();
} catch (error) {
  log(
    `[runtime-v2-vlm-ocr] startup failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
