import { Notification, powerMonitor, screen, type BrowserWindow, type Point, type Rectangle } from "electron";

/**
 * Focus alone does not mean someone is looking. With several monitors,
 * Breadboard keeps OS focus while the person reads or watches something on
 * another screen without clicking it. Notices for that time must reach Windows
 * instead of turning into silent in-app cards or instantly read answers.
 */
export const ATTENDED_IDLE_SECONDS = 90;
/** Typing in Breadboard with the pointer parked on another screen still counts. */
export const ATTENDED_IDLE_SECONDS_POINTER_ELSEWHERE = 10;

/** The owner can see a Windows toast while working in a different app.
 * This says nothing about whether a particular Breadboard answer was read. */
export function canReceiveDesktopAlerts(
  enabled: boolean,
  supported = () => process.platform === "win32" && Notification.isSupported(),
  idleState = () => powerMonitor.getSystemIdleState(ATTENDED_IDLE_SECONDS),
): boolean {
  try { return enabled && supported() && idleState() === "active"; }
  catch { return false; }
}

export interface WindowAttentionInput {
  focused: boolean;
  visible: boolean;
  minimized: boolean;
  /** Seconds since the last keyboard or mouse input anywhere on the system. */
  idleSeconds: number;
  /** Whether the pointer is on the display that shows most of the window. */
  pointerOnWindowDisplay: boolean;
}

export function isAttended(input: WindowAttentionInput): boolean {
  if (!input.focused || !input.visible || input.minimized) return false;
  return input.idleSeconds < (input.pointerOnWindowDisplay ? ATTENDED_IDLE_SECONDS : ATTENDED_IDLE_SECONDS_POINTER_ELSEWHERE);
}

export function isWindowAttended(window: BrowserWindow): boolean {
  if (window.isDestroyed()) return false;
  const focused = window.isFocused(), visible = window.isVisible(), minimized = window.isMinimized();
  if (!focused || !visible || minimized) return false;
  let idleSeconds = 0;
  let pointerOnWindowDisplay = true;
  try { idleSeconds = powerMonitor.getSystemIdleTime(); } catch { /* Unknown idle keeps focus semantics. */ }
  try { pointerOnWindowDisplay = sameDisplay(screen.getCursorScreenPoint(), window.getBounds()); } catch { /* Same. */ }
  return isAttended({ focused, visible, minimized, idleSeconds, pointerOnWindowDisplay });
}

function sameDisplay(point: Point, bounds: Rectangle): boolean {
  return screen.getDisplayNearestPoint(point).id === screen.getDisplayMatching(bounds).id;
}
