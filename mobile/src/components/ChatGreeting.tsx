import { useEffect, useMemo, useState } from "react";
import { View, useWindowDimensions } from "react-native";
import { useAppForeground } from "../lib/appState";
import { useResource, useScreenFocus, useSession } from "../lib/session";
import { EMPTY_CHAT_GREETING_SIGNALS, msUntilNextChatGreeting, resolveChatGreeting, type ChatGreetingSignals } from "../lib/chat-greeting";
import type { Garden } from "../types";
import { Label } from "./ui/controls";

export function ChatGreeting({ garden }: { garden?: Garden }) {
  const { home } = useSession();
  const { width, fontScale } = useWindowDimensions();
  const [now, set] = useState(() => new Date());
  const signals = useResource<Partial<ChatGreetingSignals>>(home?.chatGreeting ? "greeting" : null);
  const foreground = useAppForeground();
  const focus = useScreenFocus();
  useEffect(() => {
    if (!foreground || !focus) return;
    set(new Date());
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      timer = setTimeout(() => { set(new Date()); signals.refresh(); next(); }, msUntilNextChatGreeting(new Date()) + 50);
    };
    next();
    return () => clearTimeout(timer);
  },[focus,foreground,signals.refresh]);
  const greeting = useMemo(() => resolveChatGreeting({
    now, garden, scope:"mine", temporary:false,
    signals: { ...EMPTY_CHAT_GREETING_SIGNALS, name:home?.account ?? null, ...signals.data,
      gardenCount:home?.gardens.length || 0, recentGardens:home?.gardens.slice(0,4) ?? [],
      recentChats:home?.chats.map(chat => chat.title.trim()).filter(title => title && title !== "New chat" && title.length <= 48).slice(0,3) ?? [] }
  }),[now,home,garden,signals.data]);
  const size = width / fontScale < 354 ? 22 : 25;
  return <View style={{alignItems:"center",maxWidth:500,gap:2}}>
    <Label title size={size} tone="heading" style={{textAlign:"center"}}>
      {greeting.lead}{greeting.name ? <Label title tone="muted" size={size}>, {greeting.name}</Label> : null}
    </Label>
    <Label title size={size} tone="heading" style={{textAlign:"center"}}>{greeting.question}</Label>
  </View>;
}
