import { useCallback, useEffect, useMemo, useState } from "react";
import { Image, StyleSheet, View } from "react-native";
import { dark, useAppearance, useTheme } from "../lib/theme";
import { useAppForeground, useReduceMotionEnabled } from "../lib/appState";
import { useScreenFocus } from "../lib/session";
import { still } from "../lib/motion-still";
import { broskiReactionFor, broskiStageFor, broskiFeelingForPrompt, type BroskiGesture } from "../lib/motion-stage";
import { Motion } from "./Motion";
import type { Frame } from "./MotionProps";
import { Press } from "./ui/controls";
import { MessageCircle } from "lucide-react-native";

const source = { uri: still };
export function BreadGlyph({size=34}:{size?:number}){
  const t=useTheme();
  const {broski}=useAppearance();
  if(!broski)return <MessageCircle size={size*.66} strokeWidth={1.7} color={t.heading}/>;
  return <View pointerEvents="none" style={{width:size,height:size,overflow:"hidden"}}>
    <Image source={source} resizeMode="stretch" accessible={false}
      style={{position:"absolute",width:size,height:size*2,top:t===dark?-size:0}}/>
  </View>;
}

// Only the current turn keeps a live canvas. Older turns use the same
// first frame as desktop, waking for a tap without mounting the entire feed.
export function Persona({ label, active, latest, failed, answer, prompt, typing }: {
  label: string; active: boolean; latest: boolean; failed: boolean; answer: string; prompt?: string; typing?: BroskiGesture;
}) {
  const night = useTheme() === dark;
  const { broski } = useAppearance();
  const calm = useReduceMotionEnabled();
  const foreground = useAppForeground();
  const focused = useScreenFocus();
  const [taps, tap] = useState(0);
  const [painted, paint] = useState(false);
  const onPaint = useCallback(() => paint(true), []);
  useEffect(() => {
    if (!taps || latest) return;
    const timeout = setTimeout(() => tap(0), 6500);
    return () => clearTimeout(timeout);
  }, [latest, taps]);
  const animate = focused && foreground && (broski ? !calm && (latest || taps > 0 || active) : active);
  useEffect(() => { if (!animate) paint(false); }, [animate]);
  const frame = useMemo<Frame>(() => ({
    stage: broskiStageFor(label,active), dark: night, calm, broski, tap: taps, typing,
    reaction: active ? broskiFeelingForPrompt(prompt || "") ?? "surprised" : broskiReactionFor(answer, failed),
  }), [active, label, night, calm, broski, taps, typing, answer, failed, prompt]);
  if (!broski && !active) return null;
  const size = broski ? 60 : 20;
  const content = <View pointerEvents="none" style={{ width:size, height:size, overflow:"hidden" }}>
    {broski && (!painted || !animate) && <Image source={source} resizeMode="stretch" accessible={false}
      style={{position:"absolute", width:size, height:2*size, top:night ? -size : 0}} />}
    {animate && <View style={StyleSheet.absoluteFill}>
      <Motion key={broski ? "broski" : "orb"} frame={frame} onPaint={onPaint} />
    </View>}
  </View>;
  if (!broski) return content;
  if (calm) return <View style={{marginLeft:-7,marginRight:-2}}>{content}</View>;
  return <Press label="Broski" onPress={() => tap(n => n + 1)}
    style={{marginLeft:-7,marginRight:-2}}>{content}</Press>;
}
