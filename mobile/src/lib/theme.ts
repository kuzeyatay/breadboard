import { useSyncExternalStore } from "react";
import { Appearance, Platform, useColorScheme, type ViewStyle } from "react-native";
import { loadPreference, savePreference } from "./platform";

// Keep these alongside the paper, explorer and botanical tokens in
// dashboard/src/app/globals.css. The dark desktop workspace is the first-run appearance.
export const light = {
  page: "#faf7ef", ground: "#e6f0e6", card: "#fffefb", ink: "#13201b", heading: "#0f1a16",
  dim: "#50615a", muted: "#607169", line: "#bccfc2", strong: "#9cb7a7", wash: "#f2eee3",
  rule: "#ded8ca", selected: "#e6dfcf", accent: "#4f6f68", accentText: "#fffefb",
  sage: "#597d65", soft: "#e6f0e6", composer: "#fffefb", bubble: "#e5ece7", red: "#a13e35", amber: "#855820", accentInk: "#3f5f58",
};
export const dark: typeof light = {
  page: "#0f1210", ground: "#0f1210", card: "#181d1a", ink: "#d2d9d0", heading: "#e9ede5",
  dim: "#a6b1a6", muted: "#96a196", line: "#2c352f", strong: "#4a564e", wash: "#141915",
  rule: "#303932", selected: "#333e36", accent: "#9ac6ac", accentText: "#101a14",
  sage: "#9ac6ac", soft: "#28382e", composer: "#212823", bubble: "#38443f", red: "#ff9b91", amber: "#e3c08c", accentInk: "#aed3bc",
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
export const raised = (t: typeof light): ViewStyle => ({
  ...continuous, backgroundColor: t.card, borderWidth: 1, borderColor: t.line,
  boxShadow: t === dark ? "0 1px 3px #00000040" : "0 1px 2px #25362612, 0 2px 5px #25362608",
});
