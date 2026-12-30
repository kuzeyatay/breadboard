import { useEffect, useRef, useState } from "react";
import { Text, useWindowDimensions, View } from "react-native";
import { useAppForeground, useReduceMotionEnabled } from "../lib/appState";
import { useScreenFocus } from "../lib/session";
import { dark, useTheme } from "../lib/theme";
import { greetingCalendar, greetingHour, pickNewTabAddressee } from "../lib/new-tab-greetings";
import { Label } from "./ui/controls";

const prefix = "Where to, ";
let recent: string[] = [];
function greeting() {
  const now = new Date();
  const name = pickNewTabAddressee({ hour: greetingHour(now), ...greetingCalendar(now) }, recent);
  recent = [...recent.slice(-7), name];
  return prefix + name + "?";
}

// The hint sits under the input's caret. Only the name animates, so the
// prompt never disappears or changes the field's measured height.
export function TerminalGreeting({ revision }: { revision: number }) {
  const focused = useScreenFocus();
  const foreground = useAppForeground();
  const reduce = useReduceMotionEnabled();
  const t = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const [target, setTarget] = useState(greeting);
  const [text, setText] = useState(target);
  const last = useRef<number | undefined>(undefined);
  const active = focused && foreground;
  useEffect(() => {
    if (!active) return;
    if (last.current !== undefined) setTarget(greeting());
    last.current = revision;
  }, [active, revision]);
  useEffect(() => {
    setText(target);
    if (!active || reduce) return;
    let timer: ReturnType<typeof setTimeout>;
    function write(n: number) {
      setText(target.slice(0, n));
      if (n < target.length) timer = setTimeout(() => write(n + 1), 46);
    }
    function erase(n: number) {
      setText(target.slice(0, n));
      timer = n > prefix.length ? setTimeout(() => erase(n - 1), 32) : setTimeout(() => write(prefix.length+1), 120);
    }
    timer = setTimeout(() => erase(target.length - 1), 350);
    return () => clearTimeout(timer);
  }, [active, reduce, target]);
  const size = Math.max(13,Math.min(17, Math.floor((width-122)/(Math.min(fontScale,1.25)*target.length*.5))));
  // Solid sage stays readable as the ambient light changes under the glass.
  const hint = t === dark ? "#bdc9c0" : "#607169";
  const accent = t === dark ? "#9ddab2" : "#346948";
  return <View testID="search-greeting" accessible accessibilityLabel={target}>
    <Label size={size} tone="ink" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={.8}
      maxFontSizeMultiplier={1.25} style={{paddingLeft:2, color:hint}}>
      {prefix}<Text style={{ color:accent }}>{text.slice(prefix.length)}</Text>
    </Label>
  </View>;
}
