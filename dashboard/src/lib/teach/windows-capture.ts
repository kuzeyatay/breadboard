import "server-only";

// The Windows implementation of DemonstrationCaptureBackend.
//
// Same shape as Understudy's macOS recorder -- a child process that writes an
// event log and keyframes, driven by simple commands -- with a Windows helper in
// place of the Swift one. Everything platform-specific stops at this file; the
// teaching coordinator above it never learns which operating system it is on.
//
// The process is owned here, not by the browser. Nothing the web client sends
// reaches an OS input hook: it can ask this module to pause, resume or stop a
// session it started, and that is the entire vocabulary.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { ensureDirectory } from "./artifacts.ts";
import { teachLog, teachWarn } from "./redaction.ts";
import type {
  CaptureArtifact,
  CaptureOptions,
  CaptureSession,
  DemonstrationCaptureBackend,
} from "./types.ts";
import { ensureHelperBinary, helperAvailability, helperChildEnvironment } from "./windows-helper.ts";
import { closedWithin } from "./control-helper.ts";

const READY_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 12_000;
const DOTNET_UNHANDLED_EXCEPTION = 0xe0434352;
const STARTUP_ERROR_PREFIX = "BB_TEACH_ERROR|";

/**
 * Node preserves a Windows extended-path prefix when the desktop runtime was
 * itself launched from one (for example `\\\\?\\C:\\...`). The recorder is
 * deliberately compiled against the in-box .NET Framework, whose legacy
 * `System.IO.Path` rejects the `?` in that otherwise valid Win32 spelling.
 *
 * Keep the namespaced path on Breadboard's side, where it avoids MAX_PATH, and
 * translate it only at the helper process boundary. The recording directories
 * are shallow enough that removing the prefix cannot reintroduce MAX_PATH here.
 */
export function pathForLegacyWindowsHelper(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

interface ActiveCapture {
  sessionId: string;
  child: ChildProcessWithoutNullStreams;
  startedAtEpochMs: number;
  eventLogPath: string;
  framesDirectory: string | null;
  screenDimensions: { width: number; height: number } | null;
  exited: Promise<number | null>;
  stopping: Promise<CaptureArtifact> | null;
  paused: boolean;
  controls: Promise<void>;
}

/**
 * Live recorders, on globalThis.
 *
 * Next.js gives each route bundle its own module instance in development, so a
 * plain module-level map would let the route that starts a recording and the
 * route that stops it disagree about whether one exists -- and the recorder would
 * keep its input hooks after the user pressed Finish. Every run manager in this
 * repo uses the same convention for the same reason.
 */
const registry = (): Map<string, ActiveCapture> => {
  const holder = globalThis as typeof globalThis & {
    __breadboardTeachCaptures?: Map<string, ActiveCapture>;
  };
  if (!holder.__breadboardTeachCaptures) holder.__breadboardTeachCaptures = new Map();
  return holder.__breadboardTeachCaptures;
};

/**
 * Sessions between spawn request and ready handshake.
 *
 * Recovery runs from more than one Next route bundle. Without this marker it
 * can observe the freshly inserted `preparing` row before the helper has joined
 * the active-capture map, decide it belongs to a dead process, and delete the
 * recording directory from underneath the helper during startup.
 */
type StartingCapture = {
  controller: AbortController;
  child?: ChildProcessWithoutNullStreams;
  exited?: Promise<number | null>;
};
const startingRegistry = (): Map<string, StartingCapture> => {
  const holder = globalThis as typeof globalThis & {
    __breadboardTeachCaptureStarts?: Map<string, StartingCapture>;
  };
  return holder.__breadboardTeachCaptureStarts ??= new Map();
};

function readLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) onLine(line);
      index = buffer.indexOf("\n");
    }
    // A helper that goes quiet mid-line must not be able to grow this forever.
    if (buffer.length > 64 * 1024) buffer = "";
  });
}

function countEvents(eventLogPath: string): number {
  try {
    const contents = fs.readFileSync(eventLogPath, "utf8");
    return contents.split("\n").filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

function recorderStartupProblem(line: string): string | null {
  if (!line.startsWith(STARTUP_ERROR_PREFIX)) return null;

  const exceptionType = line.slice(STARTUP_ERROR_PREFIX.length).split("|", 1)[0] ?? "";
  if (exceptionType.endsWith("UnauthorizedAccessException")) {
    return "Breadboard could not write to the recording folder.";
  }
  if (exceptionType.endsWith("DirectoryNotFoundException")) {
    return "The recording folder was not prepared correctly.";
  }
  if (exceptionType.endsWith("ArgumentException")) {
    return "Windows rejected the recording folder.";
  }
  if (exceptionType.endsWith("IOException")) {
    return "Breadboard could not prepare the recording files.";
  }
  return "Windows could not initialize the recorder.";
}

export function recorderExitMessage(code: number, startupProblem?: string | null): string {
  if (startupProblem) {
    return `The demonstration recorder could not start. ${startupProblem}`;
  }

  const unsignedCode = code >>> 0;
  if (unsignedCode === DOTNET_UNHANDLED_EXCEPTION) {
    return "The Windows demonstration recorder crashed during startup. Restart Breadboard and try again.";
  }

  return `The demonstration recorder exited during startup (code ${code}, 0x${unsignedCode
    .toString(16)
    .toUpperCase()}).`;
}

export class WindowsDemonstrationCaptureBackend implements DemonstrationCaptureBackend {
  readonly platform = "win32";

  available(): { available: boolean; reason?: string } {
    return helperAvailability();
  }

  async start(options: CaptureOptions): Promise<CaptureSession> {
    const captures = registry();
    const starting = startingRegistry();
    if (captures.has(options.sessionId) || starting.has(options.sessionId)) {
      throw new Error("That teaching session is already recording.");
    }

    const startup: StartingCapture = { controller: new AbortController() };
    starting.set(options.sessionId, startup);
    try {
      const session = await this.startCapture(options, captures, startup);
      if (starting.get(options.sessionId) === startup) starting.delete(options.sessionId);
      return session;
    } finally {
      // Once spawned, a failed startup remains discoverable until the child
      // actually closes. Cancel can retry termination in the meantime.
      if (!startup.child && starting.get(options.sessionId) === startup) starting.delete(options.sessionId);
    }
  }

  private async startCapture(
    options: CaptureOptions,
    captures: Map<string, ActiveCapture>,
    startup: StartingCapture,
  ): Promise<CaptureSession> {
    const binary = await ensureHelperBinary();
    const { signal } = startup.controller;
    signal.throwIfAborted();
    const outputDirectory = ensureDirectory(options.outputDirectory);
    const eventLogPath = path.join(outputDirectory, "events.jsonl");
    const framesDirectory = options.captureFrames
      ? ensureDirectory(path.join(outputDirectory, "frames"))
      : null;

    const args = [
      "record",
      "--out",
      pathForLegacyWindowsHelper(outputDirectory),
      "--max-frames",
      String(Math.max(1, Math.min(2000, options.maxFrames))),
      "--frame-width",
      String(Math.max(320, Math.min(2560, options.frameMaxWidth))),
      ...(options.captureFrames ? [] : ["--no-frames"]),
    ];

    const child = spawn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: helperChildEnvironment(),
      cwd: outputDirectory,
    }) as ChildProcessWithoutNullStreams;

    const exited = new Promise<number | null>((resolve) => {
      // `close` runs after stdout/stderr have drained, so a structured startup
      // failure is available before we turn the exit into a user-facing error.
      child.once("close", (code) => resolve(code));
    });
    startup.child = child;
    startup.exited = exited;

    let ready: (value: Record<string, unknown>) => void = () => {};
    let readyFailed: (reason: Error) => void = () => {};
    const readySignal = new Promise<Record<string, unknown>>((resolve, reject) => {
      ready = resolve;
      readyFailed = reject;
    });

    readLines(child.stdout, (line) => {
      try {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (message.status === "ready") ready(message);
      } catch {
        // The helper speaks JSON on stdout; anything else is not for us.
      }
    });
    let startupProblem: string | null = null;
    // The helper never prints captured content to stderr, only failures to start.
    readLines(child.stderr, (line) => {
      startupProblem = recorderStartupProblem(line) ?? startupProblem;
      teachWarn("capture", "recorder reported a problem", { line });
    });

    child.on("error", (error) => readyFailed(error));
    const pipeFailed = (error: Error) => {
      readyFailed(error);
      // If the control channel is lost, retire the recorder and its input hooks.
      // Once stop has closed stdin, give the recorder time to flush its files.
      if (child.pid && !child.stdin.writableEnded && !child.killed && child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch { /* already exiting */ }
      }
    };
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", pipeFailed);
    void exited.then((code) => {
      const starting = startingRegistry();
      if (starting.get(options.sessionId) === startup) starting.delete(options.sessionId);
      readyFailed(new Error(code === null || code === 0 ? "The demonstration recorder closed before it was ready." : recorderExitMessage(code, startupProblem)));
    });

    const timeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(
        () => reject(new Error("The demonstration recorder did not start in time.")),
        READY_TIMEOUT_MS,
      );
      // `finally` creates a second rejected promise when startup fails. Handling
      // both outcomes directly clears the timer without leaking that rejection
      // into Next.js' process-level unhandledRejection reporter.
      void readySignal.then(
        () => clearTimeout(timer),
        () => clearTimeout(timer),
      );
    });

    let handshake: Record<string, unknown>;
    const abort = () => readyFailed(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      handshake = await Promise.race([readySignal, timeout]);
      signal.throwIfAborted();
    } catch (error) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      await closedWithin(exited, 3_000);
      throw error;
    } finally { signal.removeEventListener("abort", abort); }

    const width = typeof handshake.screenWidth === "number" ? handshake.screenWidth : null;
    const height = typeof handshake.screenHeight === "number" ? handshake.screenHeight : null;
    const startedAtEpochMs =
      typeof handshake.timestampMs === "number" ? handshake.timestampMs : Date.now();

    const capture: ActiveCapture = {
      sessionId: options.sessionId,
      child,
      startedAtEpochMs,
      eventLogPath,
      framesDirectory,
      screenDimensions: width !== null && height !== null ? { width, height } : null,
      exited,
      stopping: null,
      paused: false,
      controls: Promise.resolve(),
    };
    captures.set(options.sessionId, capture);

    // A recorder whose owner disappeared is a process holding global input hooks
    // with nobody to stop it, so it is dropped from the registry the moment it
    // ends rather than at the next request that happens to look.
    void exited.then(() => {
      if (captures.get(options.sessionId) === capture) captures.delete(options.sessionId);
    });

    teachLog("capture", "recording started", {
      sessionId: options.sessionId,
      frames: options.captureFrames,
    });

    return {
      id: options.sessionId,
      startedAtEpochMs,
      eventLogPath,
      framesDirectory,
      screenDimensions: capture.screenDimensions,
    };
  }

  private require(sessionId: string): ActiveCapture {
    const capture = registry().get(sessionId);
    if (!capture) throw new Error("That teaching session is not recording.");
    return capture;
  }

  private async setPaused(sessionId: string, paused: boolean): Promise<void> {
    const capture = this.require(sessionId);
    const command = capture.controls.then(async () => {
      if (capture.stopping || !capture.child.stdin.writable) throw new Error("The demonstration recorder is stopping.");
      if (capture.paused === paused) return;
      await new Promise<void>((resolve, reject) => {
        capture.child.stdin.write(paused ? "pause\n" : "resume\n", error => error ? reject(error) : resolve());
      });
      capture.paused = paused;
      teachLog("capture", paused ? "recording paused" : "recording resumed", { sessionId });
    });
    capture.controls = command.catch(() => {});
    await command;
  }

  pause(sessionId: string): Promise<void> { return this.setPaused(sessionId, true); }
  resume(sessionId: string): Promise<void> { return this.setPaused(sessionId, false); }

  async stop(sessionId: string): Promise<CaptureArtifact> {
    const capture = this.require(sessionId);
    if (capture.stopping) return capture.stopping;
    capture.stopping = this.stopCapture(capture).catch(error => {
      capture.stopping = null;
      throw error;
    });
    return capture.stopping;
  }

  private async stopCapture(capture: ActiveCapture): Promise<CaptureArtifact> {
    try {
      if (capture.child.stdin.writable) capture.child.stdin.end("stop\n");
    } catch {
      // The helper is already gone; the deadline below settles it either way.
    }

    const settled = await closedWithin(capture.exited, STOP_TIMEOUT_MS);
    if (!settled) {
      // A recorder that will not stop is holding global input hooks. It does not
      // get the benefit of the doubt.
      teachWarn("capture", "recorder did not stop on request; terminating", {
        sessionId: capture.sessionId,
      });
      try {
        capture.child.kill();
      } catch {
        // Nothing left to kill.
      }
      if (!await closedWithin(capture.exited, 3_000)) throw new Error("The demonstration recorder has not stopped.");
    }

    if (registry().get(capture.sessionId) === capture) registry().delete(capture.sessionId);
    const stoppedAtEpochMs = Date.now();
    const artifact: CaptureArtifact = {
      sessionId: capture.sessionId,
      eventLogPath: capture.eventLogPath,
      framesDirectory: capture.framesDirectory,
      startedAtEpochMs: capture.startedAtEpochMs,
      stoppedAtEpochMs,
      durationMs: Math.max(0, stoppedAtEpochMs - capture.startedAtEpochMs),
      eventCount: countEvents(capture.eventLogPath),
    };
    teachLog("capture", "recording stopped", {
      sessionId: capture.sessionId,
      durationMs: artifact.durationMs,
      eventCount: artifact.eventCount,
    });
    return artifact;
  }

  async cancel(sessionId: string): Promise<void> {
    if (registry().has(sessionId)) {
      await this.stop(sessionId);
      return;
    }
    const startup = startingRegistry().get(sessionId);
    if (!startup) return;
    startup.controller.abort();
    if (!startup.child || !startup.exited) {
      startingRegistry().delete(sessionId);
      return;
    }
    if (!startup.child.killed && startup.child.exitCode === null && startup.child.signalCode === null) {
      startup.child.kill();
    }
    if (!await closedWithin(startup.exited, 3_000)) {
      throw new Error("The demonstration recorder has not stopped.");
    }
  }
}

/** True when a recorder for this session is still alive in this process. */
export function hasActiveCapture(sessionId: string): boolean {
  return registry().has(sessionId) || startingRegistry().has(sessionId);
}

/** Every session this process is still recording. Used to clean up on restart. */
export function activeCaptureSessionIds(): string[] {
  return [...new Set([...registry().keys(), ...startingRegistry().keys()])];
}
