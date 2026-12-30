import { useState } from "react";
import { ScrollView, View } from "react-native";
import { ChevronDown, ChevronRight, MessageCircle, X } from "lucide-react-native";
import type { Bot, BotReference } from "../types";
import { useResource, useSession } from "../lib/session";
import { useTheme } from "../lib/theme";
import { Markdown } from "./Markdown";
import { BotAvatar } from "./BotAvatar";
import { Label, Notice, Press, Round } from "./ui/controls";

export function BotMentions({bots,query,pick,dismiss}:{
  bots:Bot[];query:string;pick:(handle:string)=>void;dismiss:()=>void;
}) {
  const t=useTheme();
  const choices=bots.filter(bot=>!bot.archived && bot.handle &&
    (!query || bot.handle.startsWith(query) || bot.name.toLowerCase().includes(query))).slice(0,8);
  if(!choices.length)return null;
  return <View style={{maxHeight:210,marginBottom:8,backgroundColor:t.composer,borderRadius:18,
    borderCurve:"continuous",borderColor:t.line,borderWidth:1,paddingHorizontal:12}}>
    <ScrollView keyboardShouldPersistTaps="always" keyboardDismissMode="none" style={{flexGrow:0}} nestedScrollEnabled>
      {choices.map((bot,i)=><View key={bot.id} style={{flexDirection:"row",alignItems:"center"}}>
        <Press label={"Mention "+bot.name} onPress={()=>pick(bot.handle)}
          style={{flexDirection:"row",alignItems:"center",flex:1,minHeight:51,gap:12}}>
          {bot.avatar ? <BotAvatar avatar={bot.avatar} size={32}/> :
            <View style={{width:32,alignItems:"center"}}><MessageCircle size={21} color={t.accentInk}/></View>}
          <View style={{flex:1}}>
            <Label bold numberOfLines={1}>{bot.name} <Label tone="muted" size={14}> @{bot.handle}</Label></Label>
            {!!bot.description && <Label size={13} tone="dim" numberOfLines={1}>{bot.primary?"Primary":bot.description}</Label>}
          </View>
        </Press>
        {!i && <Round icon={X} bare label="Close bot suggestions" onPress={dismiss}/>}
      </View>)}
    </ScrollView>
  </View>;
}

export function BotReferences({chat}:{chat:string}) {
  const {home,open}=useSession();
  const {data,error,refresh}=useResource<{mentions:BotReference[]}>("bots?mentions="+encodeURIComponent(chat),30000);
  const [show,toggle]=useState(false);
  const t=useTheme();
  const Chevron=show?ChevronDown:ChevronRight;
  if(error)return <Notice text={error} retry={refresh}/>;
  if(!data?.mentions.length)return null;
  return <View style={{paddingHorizontal:18,borderBottomWidth:0.5,borderColor:t.line}}>
    <Press label="Recent work in other chats" onPress={()=>toggle(v=>!v)}
      style={{flexDirection:"row",alignItems:"center",gap:6,minHeight:44}}>
      <Chevron size={17} color={t.dim}/>
      <Label tone="dim" size={14}>Recent work in other chats ({data.mentions.length})</Label>
    </Press>
    {show && <ScrollView style={{maxHeight:205,flexGrow:0}} keyboardShouldPersistTaps="handled">
      {data.mentions.map(note=>{
        const source=home?.chats.find(item=>item.id===note.sourceId);
        const garden=home?.gardens.find(item=>item.slug===source?.garden);
        return <Press key={note.id} label={note.sourceTitle||"Open chat"}
          onPress={()=>{toggle(false);open({screen:"chat",id:note.sourceId,garden});}}
          style={{gap:5,paddingVertical:10,borderColor:t.rule,borderTopWidth:0.5}}>
          <Label tone="accentInk" bold size={15} numberOfLines={1}>{note.sourceTitle||"Open chat"}</Label>
          {!!note.selection && <Label tone="dim" size={14} numberOfLines={2}>{note.selection}</Label>}
          <Label size={15} numberOfLines={3}>{note.request}</Label>
          {!!note.reply && <View pointerEvents="none"><Markdown compact chat text={note.reply}/></View>}
        </Press>;
      })}
    </ScrollView>}
  </View>;
}
