import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Folder, House, LayoutGrid, MessagesSquare, Settings } from "lucide-react-native";
import { bodyFont, semibold, useTheme } from "../../../lib/theme";
import { tabs, type WorkspaceProps } from "./tabs";

const icons = { Home: House, Explorer: Folder, Spaces: LayoutGrid, Terminal: MessagesSquare, Settings };

export function WorkspaceNativeTabs({ selected, hidden, select, children }: WorkspaceProps) {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  return <View style={{ flex: 1 }}>
    {children(selected)}
    {!hidden && <View accessibilityRole="tablist" style={{ flexDirection: "row", borderTopWidth: StyleSheet.hairlineWidth, borderColor: t.line,
      backgroundColor: t.page, paddingBottom: insets.bottom, paddingHorizontal: Math.max(6, insets.left, insets.right) }}>
      {tabs.map(tab => {
        const Icon = icons[tab];
        const active = tab === selected;
        const color = active ? t.accentInk : t.dim;
        return <Pressable key={tab} accessibilityRole="tab" accessibilityLabel={tab} accessibilityState={{ selected: active }}
          onPress={() => select(tab)} style={({ pressed }) => ({ flex: 1, minHeight: 61, alignItems: "center", paddingVertical: 7,
            justifyContent: "center", gap: 3, backgroundColor: pressed ? t.selected : "transparent" })}>
          <Icon size={22} color={color} strokeWidth={active ? 2.15 : 1.65} />
          <Text maxFontSizeMultiplier={1.3} adjustsFontSizeToFit numberOfLines={1}
            style={{ fontFamily: active ? semibold : bodyFont, fontSize: 12, color }}>{tab}</Text>
        </Pressable>;
      })}
    </View>}
  </View>;
}
