import { useSyncExternalStore } from "react";
import { Appearance, Platform, useColorScheme, type ViewStyle } from "react-native";
import { loadPreference, savePreference } from "./platform";

// Keep these alongside the paper, explorer and botanical tokens in
// dashboard/src/app/globals.css. The dark desktop workspace is the first-run appearance.
export const light = {
  page: "#faf7ef", ground: "#e6f0e6", card: "#fffefb", ink: "#13201b", heading: "#0f1a16",
  dim: "#50615a", muted: "#5b6c64", line: "#bccfc2", strong: "#9cb7a7", wash: "#f2eee3",
  rule: "#ded8ca", selected: "#e6dfcf", accent: "#4f6f68", accentText: "#fffefb",
  sage: "#597d65", soft: "#e6f0e6", composer: "#fffefb", bubble: "#e5ece7", red: "#a13e35", amber: "#855820", accentInk: "#3f5f58",
  field: "#f2eee3", fieldLine: "#ded8ca",
};
// Dark follows the iOS elevation model: depth is a lighter surface, never a
// shadow. page < wash < card < composer < selected, each with the desktop's
// slight green cast. Labels share one hue and step down in contrast only
// (heading, ink, dim, muted). Separators and `field` are translucent white, so
// a hairline or an input reads the same on every level.
export const dark: typeof light = {
  page: "#0f1210", ground: "#0f1210", card: "#1c211e", ink: "#dfe4dd", heading: "#f2f4ef",
  dim: "#a9afa8", muted: "#969c95", line: "#ffffff24", strong: "#4a524c", wash: "#181c19",
  rule: "#ffffff1c", selected: "#343c37", accent: "#9ac6ac", accentText: "#101a14",
  sage: "#9ac6ac", soft: "#22302a", composer: "#262c28", bubble: "#2a312c", red: "#ff8a80", amber: "#e6bd7a", accentInk: "#aed3bc",
  field: "#ffffff12", fieldLine: "#ffffff00",
};
type StyleChoice = { theme: "Dark" | "Light" | "System"; broski: boolean };
const listeners = new Set<() => void>();
let choice: StyleChoice = { theme: "Dark", broski: true };
function setAppearance(value: StyleChoice) {
  choice = value;
  if (Platform.OS !== "web") Appearance.setColorScheme(value.theme === "System" ? "auto" : value.theme === "Dark" ? "dark" : "light");
  listeners.forEach(notify => notify());
}
export async function restoreAppearance() {
  try {
    const saved = JSON.parse((await loadPreference("appearance")) || "null");
    if (saved && ["Dark","Light","System"].includes(saved.theme) && typeof saved.broski === "boolean") {
      setAppearance(saved);
      return;
    }
  } catch { /* the default remains available without storage */ }
  setAppearance(choice);
}
let pending = Promise.resolve();
export function updateAppearance(changes: Partial<StyleChoice>) {
  setAppearance({ ...choice, ...changes });
  const next = JSON.stringify(choice);
  pending = pending.then(() => savePreference("appearance", next)).catch(() => {});
}
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };
export const useAppearance = () => useSyncExternalStore(subscribe, () => choice);
export function useTheme() {
  const theme = useAppearance().theme;
  const system = useColorScheme();
  return theme === "Dark" || (theme === "System" && system === "dark") ? dark : light;
}
export const bodyFont = "BBText";
export const semibold = "BBSemibold";
export const headingFont = "BBHeading";
export const mono = "BBMono";
export const continuous = { borderCurve: "continuous" } as const;
// Shadows belong to the paper theme only. On dark the surface colour carries the level.
export const lift = (t: typeof light, boxShadow: string): ViewStyle => t === dark ? {} : { boxShadow };
export const raised = (t: typeof light): ViewStyle => ({
  ...continuous, backgroundColor: t.card, borderWidth: 1, borderColor: t.line,
  ...lift(t, "0 1px 2px #25362612, 0 2px 5px #25362608"),
});
// The chosen part of a segmented control: a raised paper chip, or the next level up on dark.
export const chosen = (t: typeof light): ViewStyle => t === dark ? { ...continuous, backgroundColor: t.selected } : raised(t);
