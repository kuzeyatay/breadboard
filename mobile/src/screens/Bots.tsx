import { useEffect, useRef, useState } from "react";
import { Keyboard, ScrollView, TextInput, View, useWindowDimensions } from "react-native";
import { Check, ChevronRight, Copy, Plus, Search, Settings2, Trash2 } from "lucide-react-native";
import { BotAvatar } from "../components/BotAvatar";
import { Body, Button, Empty, Label, Notice, Page, Press, Round, Row, SearchBox, Segments, Top } from "../components/ui/controls";
import { BOT_EFFORTS, BOT_SHAPES, DEFAULT_BOT_AVATAR, botHandle, duplicateBotName, type BotInput } from "../lib/bot-model";
import { problem } from "../lib/client";
import { matches } from "../lib/library";
import { useResource, useScreenFocus, useSession } from "../lib/session";
import { bodyFont, continuous, useTheme } from "../lib/theme";
import type { Bot, Team } from "../types";

export function Bots() {
  const { client, replace, open, refresh, back } = useSession();
  const t = useTheme();
  const [query, search] = useState("");
  const [pending, setPending] = useState("");
  const [error, warn] = useState("");
  const active = useRef(true);
  const focused = useScreenFocus();
  useEffect(()=>{active.current=focused;return ()=>{active.current=false;};},[focused]);
  const team = useResource<Team>("bots",30000);
  const list = team.data?.bots.filter(bot=>!bot.archived && (!query.trim() ||
    matches(query.trim(),[bot.name, "@"+bot.handle, bot.description].join(" ")))) ?? [];
  async function chat(bot:Bot) {
    if (pending) return;
    if (!client.writable && !bot.chatId) { warn("This bot has no saved chat. Pair with full access to start one."); return; }
    setPending(bot.id); warn("");
    try {
      const id = bot.chatId || (await client.send<{id:string}>("bot",{action:"chat",id:bot.id})).id;
      if (!active.current) return;
      replace({ screen:"chat", id, bot:{...bot,chatId:id} });
      if (!bot.chatId) void refresh();
    } catch(e) { if (active.current) { warn(problem(e)); team.refresh(); } }
    finally {setPending("");}
  }
  const groups = [
    { title:"", bots:list.filter(bot=>bot.primary) },
    { title:"Ready to meet you", bots:list.filter(bot=>bot.prebuilt) },
    { title:"Your bots", bots:list.filter(bot=>!bot.prebuilt && !bot.primary) },
  ];
  return <Page loading={team.loading}>
    <Top title="Bots" back={back} right={client.writable &&
      <Button title="New bot" icon={Plus} compact kind="quiet" onPress={()=>open({screen:"bot-editor"})}/>}/>
    <Body refresh={team.refresh} refreshing={team.loading}>
      <SearchBox value={query} onChange={search} placeholder="Search bots"/>
      <Notice text={team.error || error} retry={()=>{warn("");team.refresh();}}/>
      {groups.map(group=>group.bots.length>0 && <View key={group.title}>
        {!!group.title && <Label tone="dim" bold accessibilityRole="header" size={14}
          style={{marginTop:20,marginBottom:5}}>{group.title}</Label>}
        {group.bots.map(bot=><View key={bot.id} style={{flexDirection:"row",gap:6,alignItems:"center",
          borderBottomWidth:0.5,borderColor:t.rule}}>
          <Press label={"Chat with "+bot.name} onPress={()=>void chat(bot)} disabled={!!pending}
            style={{flexDirection:"row",alignItems:"center",paddingVertical:14,gap:13,flex:1}}>
            {bot.avatar && <BotAvatar avatar={bot.avatar} size={48} state={bot.id===pending?"working":"default"}/>}
            <View style={{flex:1,minWidth:0,gap:4}}>
              <Label tone="heading" bold size={17}>{bot.name}
                <Label size={14} tone="muted">  {bot.primary && "Primary · "}{bot.handle && "@"+bot.handle}</Label>
              </Label>
              {bot.primary ? <Label size={15} tone="dim">Bread answers by default. @mention a bot in any chat to bring it in.</Label> :
                !!bot.description && <Label size={14} tone="dim" numberOfLines={3}>{bot.description}</Label>}
            </View>
            {(bot.primary || !client.writable) && <ChevronRight size={18} color={t.muted}/>}
          </Press>
          {!bot.primary && client.writable && <Round label={"Edit "+bot.name} icon={Settings2} bare disabled={!!pending}
            onPress={()=>open({screen:"bot-editor",id:bot.id})}/>}
        </View>)}
      </View>)}
      {!!team.data && !list.length && <Empty icon={Search} title="No bots match your search." detail="Try a name or @handle."/>}
    </Body>
  </Page>;
}

type Edit = { input:BotInput; revision:string };
const empty:BotInput = { name:"", description:"", personality:"", avatar:DEFAULT_BOT_AVATAR, effort:null };
const effortLabels = ["Chat’s choice","Low","Medium","High","Extra high"];
const colors = ["#48b9ef","#74c8a0","#f3c849","#e38f60","#ee7798","#ac8df7","#d5dbea"];

export function BotEditor({ id }:{id?:string}) {
  const t=useTheme();
  const { back, client, guardBack, refresh }=useSession();
  const { width }=useWindowDimensions();
  const team=useResource<Team>("bots");
  const initial=useResource<Edit>(id ? "bots?edit="+encodeURIComponent(id) : null);
  const [changes, change]=useState<BotInput>();
  const [copying, copy]=useState(false);
  const [confirm, ask]=useState<"archive"|"discard">();
  const [error, warn]=useState("");
  const [busy, pending]=useState(false);
  const [activity, preview]=useState("Ready");
  const [hex, typeHex]=useState<string>();
  const snapshot=useRef<Edit | undefined>(undefined);
  const editing=!!id && !copying;
  const source=snapshot.current ?? initial.data;
  const draft=changes ?? source?.input ?? empty;
  const ready=client.writable && (!id || !!source);
  const color=hex ?? draft.avatar.color;
  const validColor=/^#[0-9a-f]{6}$/i.test(color);
  const dirty=copying || !!changes && JSON.stringify(draft)!==JSON.stringify(source?.input ?? empty) || !validColor;
  function patch(fields:Partial<BotInput>) {
    if (!snapshot.current) snapshot.current=initial.data;
    change({...draft,...fields}); warn(""); ask(undefined);
  }
  useEffect(()=>{
    if (!dirty && !busy) return;
    guardBack(()=>{if(!busy){Keyboard.dismiss();ask("discard");}});
    return ()=>guardBack(null);
  },[dirty,busy,guardBack]);
  function leave() {guardBack(null);back();}
  async function save(remove=false) {
    if (!ready || busy) return;
    Keyboard.dismiss();
    if (!remove && (!draft.name.trim() || !draft.personality.trim())) return warn("Enter a name and personality.");
    if (!remove && !validColor) return warn("Use a six-digit color like #48b9ef.");
    pending(true);warn("");
    try {
      await client.send("bot",{action:remove?"archive":editing?"edit":"create", id:editing?id:undefined,
        revision:editing?source?.revision:undefined, input:remove?undefined:draft});
      leave(); void refresh();
    } catch(e) {pending(false);warn(problem(e));}
  }
  function duplicate() {
    if (!team.data) return;
    copy(true);
    patch({name:duplicateBotName(draft.name,team.data.bots.map(bot=>bot.name))});
    nameRef.current?.focus();
  }
  const nameRef=useRef<React.ComponentRef<typeof TextInput>>(null);
  const inputStyle={...continuous,backgroundColor:t.card,borderColor:t.line,borderWidth:1,borderRadius:12,
    minHeight:46,paddingHorizontal:12,paddingVertical:11,fontFamily:bodyFont,fontSize:16,lineHeight:22,color:t.ink};
  function field(key:"name"|"description"|"personality",label:string,limit:number,placeholder:string) {
    return <View style={{gap:6,marginTop:17}}>
      <Label tone="dim" size={14} bold>{label}</Label>
      <TextInput ref={key==="name"?nameRef:undefined} accessibilityLabel={label} placeholder={placeholder}
        placeholderTextColor={t.muted} value={draft[key]} editable={!busy} multiline={key!=="name"}
        maxLength={limit} onChangeText={value=>patch({[key]:value})} selectionColor={t.accent}
        textAlignVertical={key==="name"?"center":"top"}
        style={[inputStyle,key==="personality"?{height:154}:key==="description"?{minHeight:68,maxHeight:108}:{}]}/>
    </View>;
  }
  const columns=Math.max(3,Math.min(6,Math.floor((width-36)/55)));
  return <Page loading={initial.loading || busy}>
    <Top title={editing?"Edit bot":"Create a bot"} back={back}
      right={<Button compact kind="quiet" title={editing?"Save":"Create"} disabled={!ready || busy || !dirty} onPress={()=>void save()}/>}/>
    <View style={{paddingHorizontal:18}}>
      <Notice text={initial.error || error} retry={initial.error?initial.refresh:undefined}/>
      {confirm && <View style={{paddingVertical:12,gap:8}}>
        <Label bold>{confirm==="archive"?"Remove "+draft.name+" from Bots?":"Discard unsaved changes?"}</Label>
        {confirm==="archive" && <Label tone="dim">Their saved chat stays in Recents.</Label>}
        <View style={{flexDirection:"row",gap:10,justifyContent:"flex-end"}}>
          <Button compact kind="quiet" title="Cancel" disabled={busy} onPress={()=>ask(undefined)}/>
          <Button compact kind="danger" disabled={busy} title={confirm==="archive"?"Remove bot":"Discard changes"}
            onPress={()=>confirm==="archive"?void save(true):leave()}/>
        </View>
      </View>}
    </View>
    {ready && <Body>
      <View style={{flexDirection:"row",alignItems:"center",gap:16}}>
        <BotAvatar size={72} avatar={draft.avatar} state={activity==="Working"?"working":activity==="Sleeping"?"sleeping":"default"}/>
        <View style={{flex:1}}>
          <Label size={17} numberOfLines={1} bold tone="heading">{botHandle(draft.name) ? "@"+botHandle(draft.name) : "Your bot"}</Label>
          <Segments options={["Ready","Working","Sleeping"]} selected={activity} onChange={preview}/>
        </View>
      </View>
      {field("name","Name",60,"e.g. Luna")}
      {field("description","Short description",180,"What makes this bot yours?")}
      {field("personality","Personality",6000,"Describe their voice, interests, and how they should help you.")}
      <Label size={14} tone="dim" bold style={{marginTop:18,marginBottom:8}}>Thinking effort</Label>
      <View style={{flexDirection:"row",flexWrap:"wrap",gap:5}}>
        {effortLabels.map((label,i)=>{
          const effort=BOT_EFFORTS[i-1] ?? null;
          const selected=(draft.effort??null)===effort;
          return <Press key={label} label={label} selected={selected} onPress={()=>patch({effort})}
            style={{backgroundColor:selected?t.soft:t.card,borderColor:selected?t.accent:t.line,borderWidth:1,
              paddingHorizontal:12,borderRadius:22,minHeight:44,justifyContent:"center"}}>
            <Label bold={selected} size={14} tone={selected?"accentInk":"ink"}>{label}</Label>
          </Press>;
        })}
      </View>
      <Label size={14} tone="dim" bold style={{marginTop:18,marginBottom:6}}>Avatar shape</Label>
      <View style={{flexDirection:"row",flexWrap:"wrap"}}>
        {BOT_SHAPES.map(shape=>{
          const selected=draft.avatar.shape===shape;
          return <Press key={shape} label={shape+" avatar"} selected={selected} onPress={()=>patch({avatar:{...draft.avatar,shape}})}
            style={{width:((100/columns-.03)+"%") as `${number}%`,paddingVertical:10,borderRadius:13,borderWidth:1,
              borderColor:selected?t.accent:"transparent",backgroundColor:selected?t.soft:"transparent"}}>
            <BotAvatar avatar={{...draft.avatar,shape}} size={37}/>
          </Press>;
        })}
      </View>
      <Label size={14} tone="dim" bold style={{marginTop:15}}>Color</Label>
      <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false}
        contentContainerStyle={{alignItems:"center",paddingVertical:5}}>
        {colors.map(c=><Press key={c} label={"Choose "+c} selected={color===c} onPress={()=>{typeHex(c);patch({avatar:{...draft.avatar,color:c}});}}
          style={{width:44,height:47,alignItems:"center",justifyContent:"center"}}>
          <View style={{width:32,height:32,borderRadius:16,backgroundColor:c,alignItems:"center",justifyContent:"center"}}>
            {color===c && <Check size={16} color="#14201a" strokeWidth={2.5}/>}
          </View>
        </Press>)}
      </ScrollView>
      <View style={{flexDirection:"row",alignItems:"center",gap:15}}>
        <TextInput accessibilityLabel="Avatar color" style={[inputStyle,{width:112}]} value={color} autoCapitalize="none"
          autoCorrect={false} maxLength={7} onChangeText={value=>{
            typeHex(value); if(/^#[0-9a-f]{6}$/i.test(value))patch({avatar:{...draft.avatar,color:value}});
          }}/>
        <View style={{flex:1}}>
          <Segments options={["Eyes","Mouth"]} selected={draft.avatar.face==="eyes"?"Eyes":"Mouth"}
            onChange={value=>patch({avatar:{...draft.avatar,face:value==="Eyes"?"eyes":"mouth"}})}/>
        </View>
      </View>
      {editing && <View style={{marginTop:22}}>
        <Row title="Duplicate bot" icon={<Copy color={t.dim} size={18}/>} onPress={duplicate}/>
        {team.error && <Notice text={team.error} retry={team.refresh}/>}
        <Row title="Remove from Bots" icon={<Trash2 color={t.red} size={18}/>} last onPress={()=>{Keyboard.dismiss();ask("archive");}}/>
      </View>}
    </Body>}
  </Page>;
}
