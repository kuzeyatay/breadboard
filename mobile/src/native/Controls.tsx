import type { ComponentType } from "react";
import type { LucideIcon } from "lucide-react-native";

export type SymbolProps = {
  icon: LucideIcon; label: string; active: boolean; bare: boolean; disabled?: boolean; onPress: () => void;
};
export type SegmentProps = { options: string[]; selected: string; onChange: (s: string) => void };
export type ActionProps = { title: string; icon?: LucideIcon; kind: "secondary" | "primary" | "danger" | "quiet";
  onPress: () => void; compact?: boolean; disabled?: boolean };
export const NativeAction: ComponentType<ActionProps> | null = null;
export const NativeSymbol: ComponentType<SymbolProps> | null = null;
export const NativeSegments: ComponentType<SegmentProps> | null = null;
export const ActionSheet: typeof import("react-native").ActionSheetIOS | null = null;
