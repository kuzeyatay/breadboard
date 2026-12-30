import type { ViewProps } from "react-native";
export interface GlassProps extends ViewProps {
  glassEffectStyle?: "clear" | "regular" | "none";
  isInteractive?: boolean;
  radius?: number;
  fallbackColor?: string;
  tintColor?: string;
  /** Use the desktop Terminal's frosted material where UIKit is unavailable. */
  frost?: boolean;
}
