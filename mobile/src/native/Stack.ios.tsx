import { ScreenStack, ScreenStackItem } from "react-native-screens";
import { StyleSheet } from "react-native";
import type { StackProps } from "./Stack";
import { useTheme } from "../lib/theme";
import { useReduceMotionEnabled } from "../lib/appState";
import { ScreenFocus } from "../lib/session";

// Use the system interactive edge gesture, interruption and transition on iOS.
export function Stack({ pages, dismiss, editing, name, active }: StackProps) {
  const t = useTheme();
  const reduced = useReduceMotionEnabled();
  return <ScreenStack style={{ flex: 1 }}>
    {pages.map((page, index) => <ScreenStackItem key={index} screenId={"breadboard-" + name + "-" + index}
      activityState={2} style={StyleSheet.absoluteFill}
      gestureEnabled={index !== 0 && !(editing && index === pages.length - 1)}
      stackAnimation={reduced ? "none" : "default"} stackPresentation="push"
      headerConfig={{ hidden: true }} contentStyle={{ backgroundColor: t.page }}
      onDismissed={({ nativeEvent }) => { if (active) dismiss(nativeEvent.dismissCount || 1); }}>
      <ScreenFocus.Provider value={active && index === pages.length - 1}>{page}</ScreenFocus.Provider>
    </ScreenStackItem>)}
  </ScreenStack>;
}
