let settleTimer: number | undefined;

/** Shared by the dashboard and the file-backed desktop tab strip. */
export function paintDocumentTheme(theme: "light" | "dark"): void {
  const root = document.documentElement;
  if (root.dataset.theme === theme) return;

  if (settleTimer !== undefined) window.clearTimeout(settleTimer);
  if (root.dataset.theme && document.visibilityState === "visible" && root.dataset.breadboardStartup !== "loading") {
    root.dataset.themeTransition = "";
    // Leave room for the first paint and the 200ms CSS fade. A rapid pick
    // extends this window so the running transition can reverse in place.
    settleTimer = window.setTimeout(() => {
      delete root.dataset.themeTransition;
      settleTimer = undefined;
    }, 300);
  } else {
    delete root.dataset.themeTransition;
    settleTimer = undefined;
  }
  root.dataset.theme = theme;
}
