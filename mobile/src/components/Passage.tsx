import { useState } from "react";
import { View } from "react-native";
import { MessageCircle, Reply, X } from "lucide-react-native";
import type { Passage } from "../types";
import { useTheme } from "../lib/theme";
import { Label, Press, Round } from "./ui/controls";
import { OriginButton, type Origin } from "./Presentation";
import { Markdown } from "./Markdown";

export function Quote({reference,remove,compact=false}:{reference:Passage;remove?:()=>void;compact?:boolean}) {
  const t=useTheme();
  const [expanded,toggle]=useState(false);
  const source=reference.sourceUrl ? new URL(reference.sourceUrl).hostname : reference.sourceTitle || reference.sourcePageSlug;
  const math=/\\[([]|\$[^$]+\$|\\begin\{/.test(reference.quote);
  const preview=reference.quote.replace(/^#{1,6}\s+/gm,"").replace(/\*\*([^\n]+?)\*\*/g,"$1")
    .replace(/^[-*] /gm,"• ");
  const quote=<View style={{paddingHorizontal:11,paddingVertical:6,borderLeftWidth:2,borderLeftColor:t.amber,gap:4}}>
    {!!source && <Label size={13} bold tone="dim" numberOfLines={1}>{source}</Label>}
    {(!compact && expanded) || (math && reference.quote.length<=130) ?
      <Markdown chat compact text={reference.quote}/> :
      <Label size={14} style={{lineHeight:20}} tone="heading" numberOfLines={3}>{preview}</Label>}
  </View>;
  return <View style={{flexDirection:"row",gap:3,alignItems:"center"}}>
    <View style={{flex:1,paddingVertical:4,backgroundColor:t.amber+"12",borderRadius:6,overflow:"hidden"}}>
      {compact || reference.quote.length<105&&!reference.quote.includes("\n") ? quote :
        <Press label={expanded?"Collapse passage":"Show entire passage"} onPress={()=>toggle(!expanded)}>{quote}</Press>}
    </View>
    {remove && <Round bare label="Remove passage" onPress={remove} icon={X}/>}
  </View>;
}

export function PassageActions({ask,disabled,onlyChat=false}:{
  ask:(mode:Passage["mode"],origin?:Origin)=>void;disabled?:boolean;onlyChat?:boolean;
}){
  const t=useTheme();
  return <View style={{flexDirection:"row",alignItems:"center",gap:4}}>
    {!onlyChat && <OriginButton label="Ask here" onPress={origin=>ask("inline",origin)} disabled={disabled}
      style={{minHeight:44,paddingHorizontal:12,gap:7,flexDirection:"row",alignItems:"center",justifyContent:"center",
        borderRadius:22,backgroundColor:t.amber+"24"}}>
      <MessageCircle color={t.amber} size={16}/><Label size={15} bold tone="amber">Ask here</Label>
    </OriginButton>}
    <Press label="Ask in chat" onPress={()=>ask("chat")} disabled={disabled}
      style={{minHeight:44,paddingHorizontal:11,gap:7,flexDirection:"row",alignItems:"center",justifyContent:"center"}}>
      <Reply color={t.ink} size={16}/><Label size={15} bold>Ask in chat</Label>
    </Press>
  </View>;
}
