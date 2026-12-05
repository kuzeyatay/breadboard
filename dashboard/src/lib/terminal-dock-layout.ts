// Rest at half the distance from the home dock's top to the viewport bottom.
export const DEFAULT_TERMINAL_DOCK_HEIGHT = 61;

/**
 * The height the dock rests at, as the stylesheet sizes it.
 *
 * A page may give the dock its own resting height by overriding
 * `--terminal-collapsed-height` on an ancestor (the Terminal home rests it at
 * the bar's 42px). Reading only the root's formula there answered 61px, so
 * every click and drag on that page was planned around a bar 19px taller than
 * the one on screen: the bar jumped up on press, and a close landed 19px high
 * and then dropped. The dock's own value is used when it resolves to a plain
 * length; the root formula covers every other page and a dock not yet mounted.
 */
export function terminalDockCollapsedHeight(): number {
  if (typeof document === "undefined") return DEFAULT_TERMINAL_DOCK_HEIGHT;
  const dock = document.querySelector("[data-terminal-dock]");
  if (dock) {
    const own = /^\s*(\d+(?:\.\d+)?)px\s*$/.exec(
      getComputedStyle(dock).getPropertyValue("--terminal-collapsed-height"),
    );
    if (own) return Number.parseFloat(own[1]);
  }
  const style = getComputedStyle(document.documentElement);
  const dockHeight = Number.parseFloat(style.getPropertyValue("--browser-dock-height"));
  const bottom = Number.parseFloat(style.getPropertyValue("--browser-dock-bottom"));
  return Number.isFinite(dockHeight) && Number.isFinite(bottom)
    ? (dockHeight + bottom) / 2
    : DEFAULT_TERMINAL_DOCK_HEIGHT;
}
