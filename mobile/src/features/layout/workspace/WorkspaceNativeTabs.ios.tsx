// Adapted from T3 Code Mobile WorkspaceNativeTabs.ios.tsx. Keep the tab
// controllers stable so UIKit can own the Liquid Glass tab bar and gestures.
import { useState } from "react";
import { View } from "react-native";
import { Tabs } from "react-native-screens";
import { useTheme } from "../../../lib/theme";
import { tabs, type WorkspaceProps } from "./tabs";
import type { Tab } from "../../../types";

const icons = {
  Home: "house", Explorer: "folder", Spaces: "square.grid.2x2", Terminal: "bubble.left.and.bubble.right", Settings: "gearshape",
} as const;

export function WorkspaceNativeTabs({ selected, hidden, select, children }: WorkspaceProps) {
  const [provenance, setProvenance] = useState(0);
  const theme = useTheme();
  return (
    <View style={{ flex: 1, backgroundColor: theme.page }}>
      <Tabs.Host navStateRequest={{ selectedScreenKey: selected, baseProvenance: provenance }}
        tabBarHidden={hidden}
        ios={{ tabBarControllerMode: "tabBar", tabBarMinimizeBehavior: "never", tabBarTintColor: theme.accent }}
        onTabSelectionRejected={({ nativeEvent }) => setProvenance(nativeEvent.provenance)}
        onTabSelected={({ nativeEvent }) => {
          setProvenance(nativeEvent.provenance);
          const tab = nativeEvent.selectedScreenKey as Tab;
          if (nativeEvent.actionOrigin !== "programmatic-js" && tabs.includes(tab) && tab !== selected) select(tab);
        }}>
        {tabs.map(tab => <Tabs.Screen key={tab} screenKey={tab} title={tab}
          tabBarItemAccessibilityLabel={tab}
          ios={{ icon: { type: "sfSymbol", name: icons[tab] }, overrideScrollViewContentInsetAdjustmentBehavior: false }}>
          {/* Never detach a native stack root when switching tabs. UIKit can
              show that controller before a selection event reaches JS. */}
          <View style={{ flex: 1, backgroundColor: theme.page }}>{children(tab)}</View>
        </Tabs.Screen>)}
      </Tabs.Host>
    </View>
  );
}
