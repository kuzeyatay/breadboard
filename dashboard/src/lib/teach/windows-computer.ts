import "server-only";

// The Windows implementation of WorkflowComputerBackend.
//
// `observe` reads the live accessibility tree; `execute` acts on an element the
// caller picked out of that tree. Coordinates are resolved inside the helper, at
// the moment of the action, from the element's current rectangle -- which is what
// lets a replay survive a moved window, a different screen size, a reordered
// list, and everything else that makes replaying a recorded pixel wrong.
//
// One helper process per run, started when the run starts and killed when it
// ends. Nothing stays resident.

import { spawn } from "node:child_process";

import { TeachControlHelper } from "./control-helper.ts";
import type {
  ActionResult,
  ComputerAction,
  ComputerObservation,
  ObservedElement,
  WorkflowComputerBackend,
} from "./types.ts";
import { ensureHelperBinary, helperAvailability, helperChildEnvironment } from "./windows-helper.ts";

const START_TIMEOUT_MS = 30_000;

export class WindowsComputerBackend implements WorkflowComputerBackend {
  readonly platform = "win32";

  private readonly helper = new TeachControlHelper("Desktop control helper", "c", START_TIMEOUT_MS, async () => {
    const binary = await ensureHelperBinary();
    return () => spawn(binary, ["control"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: helperChildEnvironment() });
  });

  available(): { available: boolean; reason?: string } {
    return helperAvailability();
  }

  private async call(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.helper.request(command);
    if (response.ok !== true) {
      throw new Error(typeof response.error === "string" ? response.error : "The desktop action failed.");
    }
    return response;
  }

  async observe(
    options: { screenshotPath?: string; maxElements?: number; includeAllWindows?: boolean } = {},
  ): Promise<ComputerObservation> {
    const response = await this.call({
      op: "observe",
      maxElements: options.maxElements ?? 220,
      ...(options.screenshotPath ? { screenshotPath: options.screenshotPath } : {}),
      ...(options.includeAllWindows ? { includeAllWindows: true } : {}),
    });

    const rawElements = Array.isArray(response.elements) ? response.elements : [];
    const elements: ObservedElement[] = [];
    for (const raw of rawElements) {
      if (!raw || typeof raw !== "object") continue;
      const record = raw as Record<string, unknown>;
      const ref = typeof record.ref === "string" ? record.ref : null;
      const describe = typeof record.describe === "string" ? record.describe : null;
      if (!ref || !describe) continue;
      elements.push({
        ref,
        describe,
        name: typeof record.name === "string" ? record.name : undefined,
        role: typeof record.role === "string" ? record.role : undefined,
        automationId: typeof record.automationId === "string" ? record.automationId : undefined,
        className: typeof record.className === "string" ? record.className : undefined,
        value: typeof record.value === "string" ? record.value : undefined,
        enabled: typeof record.enabled === "boolean" ? record.enabled : undefined,
        isPassword: record.isPassword === true,
        left: typeof record.left === "number" ? record.left : undefined,
        top: typeof record.top === "number" ? record.top : undefined,
        width: typeof record.width === "number" ? record.width : undefined,
        height: typeof record.height === "number" ? record.height : undefined,
      });
    }

    const foreground = (response.foreground ?? {}) as Record<string, unknown>;
    const screen = (response.screen ?? {}) as Record<string, unknown>;
    const windows = Array.isArray(response.windows)
      ? (response.windows as Array<Record<string, unknown>>)
          .filter((entry) => typeof entry.windowTitle === "string")
          .map((entry) => ({
            windowTitle: entry.windowTitle as string,
            app: typeof entry.app === "string" ? entry.app : undefined,
          }))
      : undefined;

    return {
      foreground: {
        app: typeof foreground.app === "string" ? foreground.app : undefined,
        windowTitle: typeof foreground.windowTitle === "string" ? foreground.windowTitle : undefined,
        left: typeof foreground.left === "number" ? foreground.left : undefined,
        top: typeof foreground.top === "number" ? foreground.top : undefined,
        width: typeof foreground.width === "number" ? foreground.width : undefined,
        height: typeof foreground.height === "number" ? foreground.height : undefined,
      },
      screen: {
        width: typeof screen.width === "number" ? screen.width : 0,
        height: typeof screen.height === "number" ? screen.height : 0,
      },
      elements,
      ...(windows ? { windows } : {}),
      ...(typeof response.screenshotPath === "string" ? { screenshotPath: response.screenshotPath } : {}),
    };
  }

  async execute(action: ComputerAction): Promise<ActionResult> {
    try {
      let response: Record<string, unknown>;
      switch (action.kind) {
        case "click":
          response = await this.call({
            op: "click",
            ...(action.ref ? { ref: action.ref } : {}),
            ...(action.x !== undefined ? { x: action.x } : {}),
            ...(action.y !== undefined ? { y: action.y } : {}),
            ...(action.button ? { button: action.button } : {}),
            ...(action.clicks ? { clicks: action.clicks } : {}),
          });
          break;
        case "type":
          response = await this.call({
            op: "type",
            text: action.text,
            ...(action.ref ? { ref: action.ref } : {}),
            ...(action.clear !== undefined ? { clear: action.clear } : {}),
          });
          break;
        case "key":
          response = await this.call({
            op: "key",
            key: action.key,
            ...(action.modifiers && action.modifiers.length > 0 ? { modifiers: action.modifiers } : {}),
          });
          break;
        case "scroll":
          response = await this.call({
            op: "scroll",
            ...(action.ref ? { ref: action.ref } : {}),
            ...(action.notches !== undefined ? { notches: action.notches } : {}),
          });
          break;
        case "focus_window":
          response = await this.call({
            op: "focus_window",
            ...(action.titleContains ? { titleContains: action.titleContains } : {}),
            ...(action.app ? { app: action.app } : {}),
          });
          break;
        case "screenshot":
          response = await this.call({
            op: "screenshot",
            path: action.path,
            ...(action.maxWidth ? { maxWidth: action.maxWidth } : {}),
          });
          break;
        default: {
          const exhaustive: never = action;
          throw new Error(`Unsupported action ${JSON.stringify(exhaustive)}`);
        }
      }
      const detail: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(response)) {
        // `ok` and `id` are protocol, not result.
        if (key !== "ok" && key !== "id") detail[key] = value;
      }
      return { ok: true, detail };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }

  /**
   * Give up control of the machine.
   *
   * Called on completion, on failure and on Stop. A replay process that outlives
   * the run it belonged to is a process typing into whatever the user is doing
   * now, so this asks once and then kills.
   */
  stop(): Promise<void> { return this.helper.stop(); }

  processId(): number | null { return this.helper.processId(); }
}
