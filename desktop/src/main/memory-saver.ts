import * as path from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS, type MemorySaverState } from "../shared/ipc-contract";
import { atomicWriteFile } from "./atomic-file";
import { readSettingsJson } from "./settings-json";

// Chromium reads the process limit before the main script runs. Passing
// these at process creation also keeps startup and relaunch in sync.
const managed = "--breadboard-memory-saver";
// Low-end mode can quantize CSS tiles to four bits per channel. Keep the
// memory policy without dithering gradients, translucent panels and icons.
const fullColor = "--disable-rgba-4444-textures";
// Low-end mode alone limits each shared V8 heap to ~259 MiB in Electron 43.
// Several tabs can hit that ceiling together even with ample system memory.
// Allow short bursts without reserving the space up front. V8 still optimizes
// for size and the idle sweep retains the previous soft threshold.
const legacyHeap = "--js-flags=--optimize-for-size";
const sharedHeap = legacyHeap + " --max-old-space-size=768";
const flags = ["--enable-low-end-device-mode", "--renderer-process-limit=6", sharedHeap, fullColor];
const overrides = /^--(?:renderer-process-limit|process-per-site|js-flags|(?:enable|disable)-low-end-device-mode)(?:=|$)/;

// This file lives alongside the GPU startup preferences. The runtime config
// directory is only resolved after Chromium has already started.
export class MemorySaver {
  private readonly file: string;
  private enabled = true;

  constructor(userData: string, private readonly args: readonly string[]) {
    this.file = path.join(userData, "memory-saver.json");
    try {
      const { value } = readSettingsJson(this.file, 4096);
      if (value && typeof value === "object" && "enabled" in value && typeof value.enabled === "boolean") {
        this.enabled = value.enabled;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[desktop] Could not read the Memory Saver preference. Using the default.");
      }
    }
  }

  read(): MemorySaverState {
    return { enabled: this.enabled, active: flags.every(flag => this.args.includes(flag)) };
  }

  // Direct executable launches have no development launcher. Bootstrap once,
  // including when a previous build relaunches us with its managed switches.
  needsBootstrap(): boolean {
    if (!this.enabled) return false;
    if (!this.args.includes(managed)) return !this.args.some(arg => overrides.test(arg));
    return this.args.includes(legacyHeap) && !this.args.some(arg => arg.startsWith("--js-flags=") && arg !== legacyHeap);
  }

  launchArgs(): string[] {
    if (!this.args.includes(managed)) return this.needsBootstrap() ? [...this.args, managed, ...flags] : [...this.args];
    if (!this.enabled) {
      return this.args.filter(arg => arg !== managed && arg !== legacyHeap && !flags.includes(arg));
    }
    const args = this.args.filter(arg => arg !== legacyHeap);
    if (this.needsBootstrap()) args.push(sharedHeap);
    if (!args.includes(fullColor)) args.push(fullColor);
    return args;
  }

  save(enabled: boolean): MemorySaverState {
    if (typeof enabled !== "boolean") throw new Error("Invalid Memory Saver preference.");
    atomicWriteFile(this.file, JSON.stringify({ enabled }));
    this.enabled = enabled;
    return this.read();
  }
}

export function registerMemorySaverHandlers(
  ipc: Pick<IpcMain, "handle">, saver: MemorySaver, trusted: (event: IpcMainInvokeEvent) => boolean,
): void {
  ipc.handle(IPC_CHANNELS.getMemorySaver, event => {
    if (!trusted(event)) throw new Error("Memory Saver is only available in Breadboard.");
    return saver.read();
  });
  ipc.handle(IPC_CHANNELS.setMemorySaver, (event, enabled: unknown) => {
    if (!trusted(event) || typeof enabled !== "boolean") throw new Error("Invalid Memory Saver preference.");
    try { return saver.save(enabled); }
    catch { throw new Error("Could not save Memory Saver settings."); }
  });
}
