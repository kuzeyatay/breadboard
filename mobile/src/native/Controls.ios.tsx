import type { ComponentProps } from "react";
export { ActionSheetIOS as ActionSheet } from "react-native";
import { Ellipsis, FolderOpen, History, Images, PanelTop, PanelsTopLeft, Search } from "lucide-react-native";
import { Host, Button as SwiftButton, Label as SwiftLabel, Text as SwiftText, Picker } from "@expo/ui/swift-ui";
import { accessibilityLabel, buttonBorderShape, buttonStyle, controlSize, disabled as disable,
  font, foregroundStyle, frame, labelStyle, pickerStyle, tag, tint } from "@expo/ui/swift-ui/modifiers";
import { isLiquidGlassAvailable } from "expo-glass-effect";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "./native-glass";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { StyleSheet, Text, View, type NativeSyntheticEvent, type ViewProps } from "react-native";
import { ArrowDown, ArrowLeft, ArrowUp, Bookmark, BookmarkCheck, CirclePlus, ListChecks, MessageCircle, ChevronLeft, ChevronRight,
  Check, ClipboardPaste, Copy, ExternalLink, Files, Folder, LogOut, MessageCirclePlus, NotebookPen, Pause, Play, Plus, QrCode,
  RotateCcw, RotateCw, ScanLine, Send,
  ShieldCheck, Trash2, Upload, WifiOff, Settings2, Download,
  RefreshCw, Share, Square, SquarePen, Star, X, type LucideIcon } from "lucide-react-native";
import type { ActionProps, SegmentProps, SymbolProps } from "./Controls";
import { useTheme, dark } from "../lib/theme";

// T3 Mobile's native segmented control uses the system's glass selection lens.
// In Expo Go the built-in SwiftUI module supplies real buttons and a segmented Picker.
const installed = !!requireOptionalNativeModule("BreadboardControls");
const Segmented = installed && requireNativeView<ViewProps & {
  labels: string[]; selectedIndex: number; textColor: string; mutedColor: string; appearance: string;
  onSelectionChange: (event: NativeSyntheticEvent<{ index: number }>) => void;
}>("BreadboardControls", "SegmentedControl");
const SymbolButton = installed && requireNativeView<ViewProps & {
  symbol: string; label: string; enabled: boolean; variant: "normal" | "prominent" | "plain"; accent: string;
  title?: string; compact?: boolean;
  onActivate: () => void;
}>("BreadboardControls", "SymbolButton");
type SymbolName = NonNullable<ComponentProps<typeof SwiftButton>["systemImage"]>;
const symbols = new Map<LucideIcon, SymbolName>([
  [ChevronLeft, "chevron.backward"], [ChevronRight, "chevron.forward"],
  [PanelTop, "text.rectangle"],
  [Plus, "plus"], [Settings2,"slider.horizontal.3"], [Download,"arrow.down.to.line"],
  [Ellipsis, "ellipsis"],
  [History, "clock.arrow.circlepath"], [Search, "magnifyingglass"],
  [FolderOpen, "folder"], [PanelsTopLeft, "rectangle.split.2x1"],
  [ArrowLeft, "chevron.backward"], [ArrowUp, "arrow.up"], [ArrowDown, "arrow.down"], [Square, "stop.fill"],
  [Bookmark, "bookmark"], [BookmarkCheck, "bookmark.fill"], [CirclePlus, "plus"], [Share, "square.and.arrow.up"],
  [MessageCircle, "bubble"], [ListChecks, "checklist"], [RefreshCw, "arrow.clockwise"], [SquarePen, "square.and.pencil"], [X, "xmark"], [Star, "star"],
  [MessageCirclePlus, "square.and.pencil"], [Files, "doc.on.doc"], [Folder, "folder"], [Send, "paperplane"],
  [Images, "photo.on.rectangle"],
  [LogOut, "rectangle.portrait.and.arrow.right"], [ShieldCheck, "checkmark.shield"], [Check, "checkmark"], [Copy, "doc.on.doc"],
  [Trash2, "trash"], [ScanLine, "camera"], [QrCode, "qrcode.viewfinder"], [ClipboardPaste, "doc.on.clipboard"],
  [ExternalLink, "arrow.up.forward.square"], [NotebookPen, "square.and.pencil"], [Upload, "square.and.arrow.up"], [WifiOff, "wifi.slash"],
  [RotateCcw, "gobackward"], [RotateCw, "goforward"], [Play, "play.fill"], [Pause, "pause.fill"],
]);

const glass = NATIVE_LIQUID_GLASS_SUPPORTED && isLiquidGlassAvailable();
function appearance(prominent: boolean, plain: boolean) {
  if (plain) return buttonStyle("plain");
  return buttonStyle(prominent ? glass ? "glassProminent" : "borderedProminent" : glass ? "glass" : "bordered");
}

export function NativeSegments({ options, selected, onChange }: SegmentProps) {
  const t = useTheme();
  if (Segmented) return <Segmented labels={options} selectedIndex={options.indexOf(selected)} appearance={t === dark ? "dark" : "light"}
    textColor={t.ink} mutedColor={t.dim} style={{ height: 38, marginVertical: 10 }}
    onSelectionChange={e => { const value = options[e.nativeEvent.index]; if (value) onChange(value); }} />;
  return <Host colorScheme={t === dark ? "dark" : "light"} style={{ height: 42, marginVertical: 7 }} alignment="center">
    <Picker selection={selected} onSelectionChange={onChange} modifiers={[pickerStyle("segmented"), tint(t.accent)]}>
      {options.map(value => <SwiftText key={value} modifiers={[tag(value)]}>{value}</SwiftText>)}
    </Picker>
  </Host>;
}

export function NativeSymbol({ icon, label, disabled, active, bare, onPress }: SymbolProps) {
  const t = useTheme();
  const symbol = icon === RotateCw ? "arrow.clockwise" : symbols.get(icon) ?? "ellipsis";
  if (SymbolButton) return <SymbolButton symbol={symbol} label={label} enabled={!disabled} accent={t.accent}
    variant={bare ? "plain" : active ? "prominent" : "normal"} onActivate={onPress} style={{ width: 44, height: 44 }} />;
  return <Host colorScheme={t === dark ? "dark" : "light"} style={{ width: 44, height: 44 }} alignment="center">
    <SwiftButton label={label} systemImage={symbol} onPress={onPress} modifiers={[
      labelStyle("iconOnly"), appearance(active, bare), buttonBorderShape("circle"), controlSize("regular"),
      font({ size: 18, weight: "medium" }), tint(active ? t.accent : t.ink), foregroundStyle(active ? t.accentText : t.ink),
      disable(!!disabled), frame({ width: 44, height: 44 }), accessibilityLabel(label),
    ]} />
  </Host>;
}

export function NativeAction({ title, icon, onPress, kind, compact, disabled }: ActionProps) {
  const t = useTheme();
  const symbol = icon ? symbols.get(icon) : undefined;
  const accent = kind === "danger" ? t.red : t.accent;
  const prominent = kind === "primary";
  // Measure the title in Yoga. Only the native control is visible to VoiceOver.
  return <View style={{ minHeight: compact ? 44 : 49, justifyContent: "center" }}>
    <View pointerEvents="none" accessibilityElementsHidden style={{ opacity: 0, paddingVertical: 10,
      paddingHorizontal: (compact ? 14 : 18) + (symbol ? 14 : 0) }}>
      <Text style={{ fontWeight: "600", fontSize: compact ? 14 : 16, lineHeight: compact ? 20 : 23 }}>{title}</Text>
    </View>
    {SymbolButton ? <SymbolButton title={title} compact={!!compact} label={title} symbol={symbol ?? ""} enabled={!disabled}
      variant={prominent ? "prominent" : kind === "quiet" ? "plain" : "normal"}
      accent={accent} onActivate={onPress} style={StyleSheet.absoluteFill} /> :
      <Host colorScheme={t === dark ? "dark" : "light"} style={StyleSheet.absoluteFill} alignment="center">
        <SwiftButton onPress={onPress} modifiers={[
          appearance(prominent, kind === "quiet"), controlSize(compact ? "regular" : "large"),
          tint(accent), disable(!!disabled), accessibilityLabel(title),
        ]}>
          <SwiftLabel title={title} systemImage={symbol} modifiers={[
            font({ size: compact ? 14 : 16, weight: "semibold" }), frame({ maxWidth: 10000 }),
            foregroundStyle(prominent ? t.accentText : kind === "danger" ? t.red : t.ink),
          ]} />
        </SwiftButton>
      </Host>}
  </View>;
}
