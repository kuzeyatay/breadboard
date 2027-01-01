import { useEffect, useState, type ReactNode } from "react";
import {
  KeyboardAvoidingView, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View,
  type StyleProp, type TextProps, type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AlertCircle, ArrowLeft, ChevronRight, Search, X, type LucideIcon } from "lucide-react-native";
import { bodyFont, chosen, continuous, headingFont, raised, semibold, useTheme } from "../../lib/theme";
import { NativeAction, NativeSegments, NativeSymbol } from "../../native/Controls";
import { GlassSurface } from "./GlassSurface";

export function Label({ children, style, size = 16, tone = "ink", bold, title, ...props }: TextProps & {
  size?: number; tone?: "ink" | "heading" | "muted" | "dim" | "accent" | "red" | "accentInk" | "amber" | "sage";
  bold?: boolean; title?: boolean;
}) {
  const t = useTheme();
  return <Text {...props} style={[{ color: t[tone], fontSize: size, lineHeight: Math.round(size * (title ? 1.23 : 1.32)),
    fontFamily: title ? headingFont : bold ? semibold : bodyFont, includeFontPadding: false,
    letterSpacing: title ? -size * .038 : 0 }, style]}>{children}</Text>;
}

export function Press({ children, onPress, label, style, disabled, selected, expanded, hold }: {
  children: ReactNode; onPress: () => void; label?: string; style?: StyleProp<ViewStyle>;
  disabled?: boolean; selected?: boolean; expanded?: boolean; hold?: () => void;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label}
    aria-expanded={expanded} accessibilityState={{ disabled: !!disabled, selected, expanded }} onPress={onPress} disabled={disabled} onLongPress={hold}
    style={({ pressed }) => [style, disabled && { opacity: 0.46 }, pressed && { opacity: 0.6 }]}>
    {children}
  </Pressable>;
}

export function Round({ icon: Icon, onPress, label, active = false, disabled, bare = false }: {
  icon: LucideIcon; onPress: () => void; label: string; active?: boolean; disabled?: boolean; bare?: boolean;
}) {
  const t = useTheme();
  if (NativeSymbol) return <NativeSymbol icon={Icon} label={label} active={active} bare={bare} onPress={onPress} disabled={disabled} />;
  return <Press label={label} disabled={disabled} onPress={onPress}
    style={{ width: 44, height: 44, justifyContent: "center", alignItems: "center" }}>
    <View style={{ alignItems: "center", justifyContent: "center", width: 35, height: 35,
      borderRadius: active ? 19 : 10, backgroundColor: active ? t.accent : "transparent" }}>
      <Icon key={disabled ? "disabled" : "ready"} size={20} color={active ? t.accentText : t.ink} strokeWidth={1.7} />
    </View>
  </Press>;
}

export function Button({ title, icon: Icon, onPress, kind = "primary", disabled, compact }: {
  title: string; icon?: LucideIcon; onPress: () => void; disabled?: boolean; compact?: boolean;
  kind?: "secondary" | "primary" | "danger" | "quiet";
}) {
  const t = useTheme();
  if (NativeAction) return <NativeAction title={title} icon={Icon} onPress={onPress} kind={kind} disabled={disabled} compact={compact} />;
  const color = kind === "primary" ? t.accentText : kind === "danger" ? t.red : kind === "quiet" ? t.accentInk : t.ink;
  return <Press onPress={onPress} disabled={disabled} label={title}
    style={[kind === "secondary" ? raised(t) : {}, { ...continuous, flexDirection: "row", alignItems: "center",
      justifyContent: "center", gap: 7, minHeight: compact ? 44 : 47, paddingVertical: 8, paddingHorizontal: compact ? 12 : 16,
      borderRadius: compact ? 10 : 12, backgroundColor: kind === "primary" ? t.accent :
        kind === "secondary" ? t.card : kind === "danger" ? t.red + "1a" : "transparent" }]}>
    {Icon && <Icon size={compact ? 16 : 18} color={color} strokeWidth={1.75} />}
    <Label bold size={compact ? 15 : 16} style={{ color, flexShrink: 1, textAlign: "center" }}>{title}</Label>
  </Press>;
}

export function Heading({ title, action }: { title: string; action?: ReactNode }) {
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 16, marginBottom: 6, minHeight: 30 }}>
    <Label size={18} title tone="heading" accessibilityRole="header" style={{ flex: 1 }}>{title}</Label>{action}
  </View>;
}

export function Top({ title, left, leading, right, back, detail, seamless, showTitle }: {
  title: string; left?: ReactNode; leading?:ReactNode; right?: ReactNode; back?: () => void; detail?: string; seamless?: boolean; showTitle?:boolean;
}) {
  const t = useTheme();
  if (!back && !right && !left && !showTitle) return null;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: back ? 6 : 9, paddingLeft: back ? 8 : 18,
    paddingRight: 9, paddingVertical: 6, minHeight: 57, backgroundColor: seamless ? "transparent" : t.page,
    borderBottomColor: t.line, borderBottomWidth: !back || seamless ? 0 : StyleSheet.hairlineWidth }}>
    {back ? <Round icon={ArrowLeft} label="Back" onPress={back} /> : left}{leading}
    <View style={{ flex: 1 }}>
      <Label numberOfLines={1} accessibilityRole="header" tone="heading" title={!back} bold={!!back} size={back ? 17 : 24}>{title}</Label>
      {detail ? <Label tone="dim" size={13} numberOfLines={1}>{detail}</Label> : null}
    </View>
    {right}
  </View>;
}

export function Page({ children, loading = false, backdrop, keyboard = false }: {
  children:ReactNode; loading?:boolean; backdrop?:ReactNode; keyboard?:boolean;
}) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const body = <View style={{ flex: 1, minHeight: 0, backgroundColor:t.page }}>
    {backdrop}
    <View testID="top-safe-area" pointerEvents="none" style={{height:insets.top,backgroundColor:backdrop?"transparent":t.page}}/>
    {/* Cache only the visible Android foreground while the light fields
        move behind it. Scrolling invalidates this viewport, not an entire
        tall list. iOS keeps its native glass live. */}
    <View aria-busy={loading} renderToHardwareTextureAndroid={Platform.OS==="android" && !!backdrop}
      style={{flex:1,minHeight:0,paddingHorizontal:Math.max(insets.left,insets.right),overflow:"hidden"}}>
      {children}
    </View>
  </View>;
  // Android's edge-to-edge activity still covers the bottom of adjustResize
  // content on API 35. Use the measured overlap, including a visible tab bar.
  // iOS keyboard frames are measured in window coordinates. The chat wrapper
  // must start above both the safe-area spacer and the navigation controls.
  return Platform.OS === "android" || (Platform.OS === "ios" && keyboard)
    ? <KeyboardAvoidingView behavior="padding" style={{flex:1,backgroundColor:t.page}}>{body}</KeyboardAvoidingView>
    : body;
}

export function Body({ children, refresh, refreshing, tabs, style, keyboardInsets = true }: {
  keyboardInsets?: boolean;
  children: ReactNode; refresh?: () => void; refreshing?: boolean; tabs?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  // Background refreshes must never pull a focused search field down.
  const [pulled, setPulled] = useState(false);
  useEffect(() => { if (!refreshing) setPulled(false); }, [refreshing]);
  const bottom = tabs ? (Platform.OS === "ios" ? insets.bottom + 92 : 24) : insets.bottom + 30;
  return <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}
    keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets={keyboardInsets}
    automaticallyAdjustContentInsets={keyboardInsets} contentInsetAdjustmentBehavior="never"
    refreshControl={refresh && Platform.OS !== "web" ? <RefreshControl refreshing={pulled && !!refreshing}
      onRefresh={()=>{setPulled(true);refresh();}} tintColor={t.accent} /> : undefined}
    contentContainerStyle={[{ paddingHorizontal: 18, paddingTop: 14, paddingBottom: bottom }, style]}>
    {children}
  </ScrollView>;
}

export function SearchBox({ value, onChange, placeholder, onSubmit, label, launcher = false, leading, emptyHint }: {
  leading?: ReactNode; emptyHint?: ReactNode;
  value: string; onChange: (v: string) => void; placeholder: string; onSubmit?: () => void; label?: string; launcher?: boolean;
}) {
  const t = useTheme();
  const [focused, setFocused] = useState(false);
  const input = <View testID={launcher ? "terminal-search" : undefined} style={{ ...continuous, flexDirection: "row", alignItems: "center", borderRadius: launcher ? 999 : 12,
    paddingLeft: leading ? 9 : launcher ? 14 : 12, paddingRight:launcher ? (value ? 4 : 16) : 0,
    backgroundColor: launcher ? "transparent" : t.field, minHeight: launcher ? 52 : 44,
    gap: 9, marginBottom: launcher ? 0 : 5, borderColor:launcher ? "transparent" : focused ? t.accent : t.fieldLine, borderWidth: 1 }}>
    {leading ?? <Search size={launcher ? 19 : 17} strokeWidth={1.7} color={t.dim} />}
    <View style={{ flex:1,minWidth:0,justifyContent:"center" }}>
      <TextInput style={{ minWidth:0, minHeight:launcher?50:42, fontSize: 16, fontFamily: bodyFont, color: t.ink, paddingVertical: 9, paddingHorizontal:0 }}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onSubmitEditing={onSubmit}
        value={value} autoCorrect={false} autoCapitalize="none" returnKeyType="search" placeholderTextColor={t.dim}
        onChangeText={onChange} accessibilityLabel={label ?? placeholder} accessibilityHint={emptyHint ? placeholder : undefined}
        placeholder={emptyHint ? "" : placeholder} />
      {emptyHint && <View pointerEvents="none" aria-hidden={!!value}
        style={[StyleSheet.absoluteFill,{justifyContent:"center",opacity:value ? 0 : 1,overflow:"hidden"}]}>{emptyHint}</View>}
    </View>
    {!!value && <Round bare icon={X} onPress={() => onChange("")} label="Clear search" />}
  </View>;
  if (!launcher) return input;
  const outline=focused ? t.accent : t.strong;
  return <View style={{borderRadius:999,marginBottom:2,boxShadow:"0 3px 12px #00000014"}}>
    <GlassSurface frost radius={27} glassEffectStyle="regular" isInteractive
      tintColor={Platform.OS==="ios" ? undefined : t.page+"9c"} fallbackColor={t.card}
      style={{borderCurve:"circular",borderColor:Platform.OS==="ios" && !focused?"transparent":outline,
        borderTopColor:Platform.OS==="ios" && !focused?"transparent":outline,
        borderBottomColor:Platform.OS==="ios" && !focused?"transparent":outline,borderWidth:1}}>{input}</GlassSurface>
  </View>;
}

export function Row({ title, detail, icon, onPress, end, label, last }: {
  title: string; detail?: string; icon?: ReactNode; onPress?: () => void; end?: ReactNode; label?: string; last?: boolean;
}) {
  const t = useTheme();
  const content = <View style={{ flexDirection: "row", gap: 12, alignItems: "center", minHeight: 52 }}>
    {icon}
    <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 7,
      paddingVertical: 11, borderBottomColor: t.rule, borderBottomWidth: last ? 0 : StyleSheet.hairlineWidth }}>
      <View style={{ flex: 1, gap: 2 }}>
        <Label bold numberOfLines={2}>{title}</Label>
        {detail ? <Label size={14} tone="dim" numberOfLines={2}>{detail}</Label> : null}
      </View>
      {end || (onPress && <ChevronRight color={t.muted} size={16} strokeWidth={1.6} />)}
    </View>
  </View>;
  return onPress ? <Press label={label ?? title} onPress={onPress}>{content}</Press> : content;
}

export function Notice({ text, retry }: { text?: string; retry?: () => void }) {
  const t = useTheme();
  if (!text) return null;
  return <View accessibilityRole="alert" style={{ flexDirection: "row", gap: 8, alignItems: "center",
    marginVertical: 9, paddingVertical: 6 }}>
    <AlertCircle size={17} color={t.red} /><Label size={15} tone="red" style={{ flex: 1 }}>{text}</Label>
    {retry && <Press label="Retry" onPress={retry} style={{ minHeight: 44, paddingHorizontal: 5, justifyContent: "center" }}>
      <Label bold tone="red" size={15}>Retry</Label></Press>}
  </View>;
}

export function Empty({ icon: Icon, title, detail, children }: {
  icon: LucideIcon; title: string; detail: string; children?: ReactNode;
}) {
  const t = useTheme();
  return <View style={{ paddingVertical: 40, paddingHorizontal: 16, alignItems: "center", gap: 9 }}>
    <Icon size={29} strokeWidth={1.55} color={t.accent} />
    <Label title style={{ textAlign: "center" }} size={20}>{title}</Label>
    <Label size={16} tone="dim" style={{ textAlign: "center", maxWidth: 330 }}>{detail}</Label>
    {children}
  </View>;
}

export function Segments({ options, selected, onChange }: { options: string[]; selected: string; onChange: (s: string) => void }) {
  const t = useTheme();
  if (NativeSegments) return <NativeSegments options={options} selected={selected} onChange={onChange} />;
  return <View style={{ ...continuous, flexDirection: "row", backgroundColor: t.field, padding: 3, borderRadius: 12, marginVertical: 6 }}>
    {options.map(option => <Press key={option} onPress={() => onChange(option)} label={option} selected={selected === option}
      style={[selected === option ? chosen(t) : {}, { flex: 1, alignItems: "center", justifyContent: "center",
        minHeight: 40, borderRadius: 9 }]}>
      <Label size={15} bold={selected === option} tone={selected === option ? "heading" : "dim"}>{option}</Label>
    </Press>)}
  </View>;
}
