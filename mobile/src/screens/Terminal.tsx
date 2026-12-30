import { memo, useMemo, useState } from "react";
import { Platform, View, useWindowDimensions } from "react-native";
import { ActionSheet } from "../native/Controls";
import { Bookmark, ChevronDown, ChevronRight, Code2, Ellipsis, Folder, Globe, History, MessageCircle,
  NotebookPen, Plus, RefreshCw, Search, Sprout, Upload } from "lucide-react-native";
import { SearchSource, useSearchSource } from "../components/SearchSource";
import { EngineIcon } from "../components/EngineIcon";
import { resolveWebInput } from "../lib/web-input";
import type { Garden } from "../types";
import { useResource, useSession } from "../lib/session";
import { matches, when } from "../lib/library";
import { dark, useTheme } from "../lib/theme";
import { TerminalBackdrop } from "../components/TerminalBackdrop";
import { TerminalGreeting } from "../components/TerminalGreeting";
import { GlassSurface } from "../components/ui/GlassSurface";
import { Body, Button, Empty, Heading, Label, Notice, Page, Press, Round, Row, SearchBox } from "../components/ui/controls";

function created(garden: Garden) {
  if (!garden.createdAt) return when(garden.lastViewedAt);
  const date = new Date(garden.createdAt.replace(" ", "T"));
  return Number.isFinite(date.getTime()) ?
    date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "";
}

const GardenCard = memo(function GardenCard({ garden, count, columns }: {
  garden: Garden; count?: number | null; columns: boolean;
}) {
  const { open, client } = useSession();
  const [expanded, setExpanded] = useState(false);
  const t = useTheme();
  const night = t === dark;
  const explore = () => open({ screen: "garden", garden });
  const workspace = () => open(client.writable ? { screen:"chat", garden } : { screen:"workspace", garden });
  const code = () => open({ screen:"chat", garden, coding:true });
  const notes = count == null ? "" : count === 0 ? "No notes yet" : count.toLocaleString() + (count === 1 ? " note" : " notes");
  const date = created(garden);
  const upload = () => open({ screen:"garden", garden, adding:true });
  const actions = [
    { title: "Chat history", icon: History, run: () => open({screen:"workspace",garden}) },
    { title: "New note", icon: NotebookPen, run: () => open({ screen: "note", garden }) },
    { title: "Add files", icon: Upload, run: upload },
  ];
  function more() {
    if (!ActionSheet) { setExpanded(v => !v); return; }
    ActionSheet.showActionSheetWithOptions({
      title: garden.name, options: [...actions.map(a => a.title), "Cancel"], cancelButtonIndex: actions.length,
    }, index => actions[index]?.run());
  }
  const buttons = [{title:"Explore",go:explore}, {title:"Workspace",go:workspace},
    ...(garden.coding && client.writable ? [{title:"Open repo in Code",go:code}] : [])];
  const color = garden.borderColor;
  // The colored contour belongs to the garden. Keep it separate from the
  // system material so UIKit can refract the full moving backdrop underneath.
  const ios=Platform.OS==="ios";
  const radius=ios?25:18;
  const shade=ios?undefined:night?"#11150f3d":"#fffefb61";
  return <View style={{width:columns?"49%":"100%",borderRadius:radius,borderCurve:"continuous",boxShadow:"0 4px 12px #0c0f0d22"}}>
    <GlassSurface radius={radius} frost glassEffectStyle="regular" fallbackColor={t.card}
      tintColor={shade} style={{
        flexGrow:1,borderWidth:ios?0:1.25,borderColor:color,borderTopColor:color,borderBottomColor:color,
        paddingHorizontal:18,paddingTop:18,paddingBottom:16,overflow:"hidden",
        ...(Platform.OS === "ios" ? {} : {boxShadow:[
          {inset:true,offsetX:2,offsetY:2,blurRadius:8,color:color+"4d"},
          {inset:true,offsetX:-3,offsetY:-3,blurRadius:7,color:"#ffffef51"},
          {inset:true,offsetX:0,offsetY:0,blurRadius:12,color:"#100e152b"}
        ]})
      }}>
      <View style={{flexDirection:"row",alignItems:"flex-start",gap:8}}>
        <View style={{flex:1,gap:8,minHeight:58}}>
          <Label bold size={19} tone="heading" numberOfLines={2} style={{color:night?"#fafafa":t.heading}}>{garden.name}</Label>
          {!!(notes || date) && <Label size={13} style={{color:night?"#f4f6eeed":t.dim}}>{[notes,date].filter(Boolean).join(" - ")}</Label>}
        </View>
        {client.writable && <Press label={"More options for "+garden.name} onPress={more}
          style={{marginRight:-6,marginTop:-6,width:44,height:44,alignItems:"center",justifyContent:"center"}}>
          <View style={{alignItems:"center",justifyContent:"center",width:33,height:33,borderRadius:17,
            backgroundColor:night?"#1a211c90":"#ebefec80",borderWidth:1,borderColor:"#ffffff39",
            boxShadow:"0 2px 5px #00000033"}}>
            <Ellipsis size={18} color={color} strokeWidth={2.35}/>
          </View>
        </Press>}
      </View>
      {!!garden.description && <Label size={15} numberOfLines={3} style={{marginTop:4,color:night?"#f0f2e9":t.ink}}>{garden.description}</Label>}
      {expanded && <View style={{marginVertical:6}}>
        {actions.map(({title,icon:Icon,run})=><Row key={title} title={title} icon={<Icon size={17} color={t.ink}/>}
          onPress={()=>{setExpanded(false);run();}} last/>)}
      </View>}
      <View style={{flexGrow:1,minHeight:22}}/>
      <View style={{paddingTop:12,borderTopWidth:1,borderColor:night?"#21281fbc":"#25392f44",gap:8}}>
        {buttons.map(({title,go})=><Press key={title} label={title+" "+garden.name} onPress={go}
          style={{minHeight:44,justifyContent:"center",borderRadius:7,borderCurve:"continuous",paddingVertical:8,paddingHorizontal:10,
            flexDirection:"row",gap:7,alignItems:"center",borderWidth:1,borderColor:night?"#fffef922":"#fffefbcc",
            backgroundColor:night?"#11150f75":"#fffefb9c"}}>
          {title==="Open repo in Code" && <Code2 size={17} color={t.heading} strokeWidth={1.8}/>}
          <Label size={15} bold style={{textAlign:"center",color:night?"#fafaf6":t.heading,flexShrink:1}}>{title}</Label>
        </Press>)}
      </View>
    </GlassSurface>
    {ios && <View pointerEvents="none" style={{position:"absolute",top:0,bottom:0,right:0,left:0,borderCurve:"continuous",
      borderRadius:radius,borderWidth:1.25,borderColor:color}}/>}
  </View>;
});

function GardenGroups({gardens,counts,folders,columns,searching}:{
  gardens:Garden[]; counts:Map<string,number|null>; folders?:string[]; columns:boolean; searching:boolean;
}) {
  const t = useTheme();
  const [expanded,setExpanded]=useState<Set<string>>(()=>new Set());
  const paths=useMemo(()=>new Set(folders),[folders]);
  const cards=(rows:Garden[])=>rows.length ? <View style={{flexDirection:"row",flexWrap:"wrap",justifyContent:"space-between",rowGap:17}}>
    {rows.map(garden=><GardenCard key={garden.slug} garden={garden} columns={columns} count={counts.get(garden.slug) ?? garden.noteCount}/>)}
  </View>:null;
  // The desktop sends its depth-first order, including empty parents. Keep
  // ungrouped cards at the top and reveal every match during a search.
  return <View style={{gap:14,marginTop:13}}>
    {cards(gardens.filter(g=>searching || !g.folder || !paths.has(g.folder)))}
    {!searching && folders?.map(folder=>{
      const chain=folder.split("/");
      if(chain.slice(0,-1).some((_,i)=>!expanded.has(chain.slice(0,i+1).join("/")))) return null;
      const open=expanded.has(folder);
      const Icon=open?ChevronDown:ChevronRight;
      const members=gardens.filter(g=>g.folder===folder || g.folder?.startsWith(folder+"/"));
      return <View key={folder} style={{gap:12,marginLeft:Math.min(3,chain.length-1)*12}}>
        <Press label={(open?"Collapse ":"Expand ")+folder} selected={open} onPress={()=>setExpanded(set=>{
          const next=new Set(set);
          if(open)next.delete(folder);else next.add(folder);
          return next;
        })} style={{flexDirection:"row",alignItems:"center",gap:9,minHeight:49,borderRadius:7,paddingHorizontal:12,
          borderWidth:1,borderStyle:"dashed",borderColor:t.dim+"8c",backgroundColor:t.page+"44"}}>
          <Icon size={16} color={t.heading}/><Folder size={18} color={t.heading} strokeWidth={1.65}/>
          <Label bold tone="heading" size={16} numberOfLines={2} style={{flexShrink:1}}>{chain.at(-1)}</Label>
          <Label size={13}>{members.length}</Label>
        </Press>
        {open && (members.length ? cards(members.filter(g=>g.folder===folder)) : <Label size={14}>No gardens in this cluster.</Label>)}
      </View>;
    })}
  </View>;
}

export function HomeScreen() {
  const { home, saved, open, loading, status, error, refresh, client } = useSession();
  const [q, search] = useState("");
  const [revision, reintroduce] = useState(0);
  const { width, fontScale } = useWindowDimensions();
  const t = useTheme();
  const columns = width >= 620 && fontScale <= 1.15;
  const savedVisible=!!saved.length || status==="offline";
  const compactAdd=(width-36-(savedVisible?46:0)-(Platform.OS==="web"?46:0)) < 246*fontScale;
  const [source, setSource] = useSearchSource();
  const query = q.trim();
  const gardens = home?.gardens.filter(g => matches(query, [g.name, g.slug, g.description].join(" "))) ?? [];
  const chats = query ? home?.chats.filter(c => matches(query, c.title + " " + (c.garden ?? ""))).slice(0, 5) : [];
  const counts = useResource<{ counts?: Pick<Garden, "slug" | "noteCount">[] }>(
    home?.gardens.length && status === "connected" ? "home?counts=1" : null, 120_000);
  const noteCounts = new Map(counts.data?.counts?.map(g => [g.slug, g.noteCount]));
  const explorer = () => open({ screen: "library", query });
  const validWeb = resolveWebInput(query);
  const url = validWeb?.url;
  const web = () => {
    if (!validWeb) return;
    open(url ? { screen:"web", url } : { screen:"web", query, engine:source === "breadboard" ? undefined : source });
  };
  const submit = () => {
    if (!query) return;
    if (url || (source !== "breadboard" && validWeb)) web();
    else explorer();
  };
  const reload = () => { reintroduce(n => n + 1); counts.refresh(); void refresh(); };
  return <Page loading={loading} backdrop={<TerminalBackdrop/>}>
    <Body tabs refresh={reload} refreshing={loading} keyboardInsets={false} style={{ flexGrow: 1, paddingTop: 18 }}>
      <View style={{ maxWidth:610, width:"100%", alignSelf:"center" }}>
        <SearchBox launcher label="Search all of Breadboard" placeholder={source==="breadboard" ? "Search Breadboard" : "Search or enter a URL"}
          emptyHint={<TerminalGreeting revision={revision}/>}
          leading={<SearchSource source={source} choose={setSource}/>} value={q} onChange={search} onSubmit={submit} />
      </View>
      <Notice text={error} retry={reload} />
      {status === "offline" && !error && <Notice text="Computer offline. You can still read saved files." retry={reload} />}
      {!!query && <GlassSurface frost radius={13} tintColor={t.page+"ba"} style={{marginTop:6,paddingHorizontal:14}}>
        {!!validWeb && <Row title={url?"Open "+new URL(url).hostname:"Search the web"}
          icon={url || source==="breadboard"?<Globe size={18} color={t.ink}/>:<EngineIcon engine={source}/>} onPress={web}/>}
        <Row title="Search files" icon={<Search size={17} color={t.ink}/>} onPress={explorer} last={!client.writable || !validWeb?.query}/>
        {client.writable && !!validWeb?.query && <Row title="Ask Bread" icon={<MessageCircle size={18} color={t.ink}/>}
          onPress={()=>open({screen:"chat",prompt:query})} last/>}
      </GlassSurface>}
      {chats?.length ? <GlassSurface frost radius={13} tintColor={t.page+"ba"} style={{marginTop:8,paddingHorizontal:14}}>
        <Heading title="Chats" />
        {chats.map(c => <Row key={c.id} title={c.title || "Untitled chat"} detail={when(c.updated)}
          icon={<MessageCircle size={18} color={t.dim} />} onPress={() =>
            open({ screen: "chat", id: c.id, garden: home?.gardens.find(g => g.slug === c.garden) })} />)}
      </GlassSurface> : null}
      {(!query || !!gardens.length) && <View style={{marginTop:13,flexDirection:"row",alignItems:"center",gap:2}}>
        <Label accessibilityRole="header" size={21} title tone="heading" style={{flex:1,
          textShadowColor:t===dark?"#10120f99":"#fff8",textShadowRadius:6,textShadowOffset:{width:0,height:1}}}>My gardens</Label>
        {!query && Platform.OS==="web" && <Round bare icon={RefreshCw} label="Refresh gardens" onPress={reload} />}
        {!query && savedVisible && <Round bare icon={Bookmark} label="Saved offline" onPress={()=>open({screen:"saved"})} />}
        {client.writable && !query && (Platform.OS==="ios" ?
          (compactAdd ? <Round icon={Plus} label="New garden" onPress={()=>open({screen:"new-garden"})}/> :
            <Button title="New garden" kind="secondary" icon={Plus} compact onPress={()=>open({screen:"new-garden"})}/>) :
          <Press label="New garden" onPress={() => open({ screen: "new-garden" })}>
          <GlassSurface frost radius={24} isInteractive tintColor={t.page+"62"}
            style={{ minHeight:44,minWidth:44,flexDirection:"row",gap:7,alignItems:"center",justifyContent:"center",paddingHorizontal:compactAdd?0:15,
              boxShadow:"0 3px 8px #00000018",borderWidth:1,borderColor:t.dim+"70" }}>
            <Plus size={compactAdd?20:17} color={t.heading} strokeWidth={1.8}/>
            {!compactAdd && <Label bold tone="heading" size={15}>New garden</Label>}
          </GlassSurface>
        </Press>)}
      </View>}
      <GardenGroups gardens={gardens} folders={home?.folders} columns={columns} counts={noteCounts} searching={!!query}/>
      {!gardens.length && !loading && home && !query &&
        <Empty icon={Sprout} title="No gardens yet" detail={client.writable ? "Choose New garden to get started." :
          "Create a garden in Breadboard on your computer, then refresh."} />}
    </Body>
  </Page>;
}
