// Platform fallback for the native iOS GlassView. A translucent material
// keeps the desktop's ambient colors visible behind the Terminal.
import { Platform, View, type ViewStyle } from "react-native";
import type { GlassProps } from "./GlassProps";
import { dark, useTheme } from "../../lib/theme";

export function GlassSurface({ children, style, radius = 26, fallbackColor, tintColor, frost,
  isInteractive: _interactive, glassEffectStyle: _mode, ...props }: GlassProps) {
  const theme = useTheme();
  const night = theme === dark;
  const web: ViewStyle = frost && Platform.OS === "web" ? {
    backdropFilter: "blur(15px) saturate(145%)",
    WebkitBackdropFilter: "blur(15px) saturate(145%)",
    backgroundImage: night
      ? "linear-gradient(126deg, #ffffff0d 0%, #ffffff01 52%, #18211b14 100%)"
      : "linear-gradient(126deg, #ffffff60 0%, #ffffff0b 50%, #ffffff30 100%)",
  } as ViewStyle : {};
  const material: ViewStyle = frost ? {
    backgroundColor: tintColor ?? (night ? "#18201bb5" : "#fffefb80"), overflow: "hidden",
    borderWidth: 1, borderColor: night ? "#ffffff23" : "#ffffffaa",
    borderTopColor: night ? "#ffffff45" : "#ffffffed",
    borderBottomColor: night ? "#ffffff18" : "#ffffff66",
    ...web,
  } : { borderWidth: 1, borderColor: theme.line, backgroundColor: fallbackColor ?? theme.card };
  return <View {...props} style={[{ borderRadius: radius }, material, style]}>{children}</View>;
}
