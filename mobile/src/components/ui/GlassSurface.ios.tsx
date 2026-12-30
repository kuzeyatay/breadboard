// Derived from T3 Code Mobile's GlassSurface. UIKit owns the material, tint
// and interaction highlights. Never animate opacity on a GlassView ancestor.
import { useSyncExternalStore } from "react";
import { BlurView } from "expo-blur";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { useTheme, dark } from "../../lib/theme";
import type { GlassProps } from "./GlassProps";

// All visible surfaces share one native accessibility query and one listener,
// even when the library contains dozens of gardens. Start solid until iOS replies.
const available = NATIVE_LIQUID_GLASS_SUPPORTED && isLiquidGlassAvailable();
const listeners = new Set<() => void>();
let reduced = true;
let observing = false;
const read = () => reduced;
function subscribe(fn: () => void) {
  listeners.add(fn);
  if (!observing) {
    observing = true;
    let changed = false;
    function notify(value: boolean) {
      if (value === reduced) return;
      reduced = value;
      for (const update of listeners) update();
    }
    AccessibilityInfo.addEventListener("reduceTransparencyChanged", value => { changed = true; notify(value); });
    void AccessibilityInfo.isReduceTransparencyEnabled().then(value => { if (!changed) notify(value); }, () => {});
  }
  return () => { listeners.delete(fn); };
}

export function GlassSurface({ children, style, radius = 26, fallbackColor, glassEffectStyle = "regular",
  isInteractive = false, tintColor, frost, ...props }: GlassProps) {
  const theme = useTheme();
  const solid = useSyncExternalStore(subscribe, read);
  if (!available && !solid && frost) {
    return <View {...props} style={[{borderRadius:radius,overflow:"hidden",borderCurve:"continuous"},style]}>
      <BlurView pointerEvents="none" intensity={64} tint={theme===dark?"systemThinMaterialDark":"systemThinMaterialLight"}
        style={StyleSheet.absoluteFill}/>
      {children}
    </View>;
  }
  if (!available || solid) {
    return <View {...props} style={[{ borderRadius: radius, backgroundColor: fallbackColor ?? theme.card,
      borderWidth: 1, borderColor: theme.line }, style]}>{children}</View>;
  }
  return <GlassView {...props} colorScheme={theme === dark ? "dark" : "light"}
    glassEffectStyle={glassEffectStyle} isInteractive={isInteractive} tintColor={tintColor}
    style={[{ borderRadius: radius, overflow: "hidden", borderCurve: "continuous" }, style]}>
    {children}
  </GlassView>;
}
