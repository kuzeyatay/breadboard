import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Linking, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { ArrowLeft, ArrowUpRight, ChevronRight, Globe, Search, X } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAskHere } from "../components/AskHere";
import { SelectionArea } from "../components/PassageText";
import { BreadGlyph } from "../components/Persona";
import { SiteMark } from "../components/SiteMark";
import { OriginButton, type Origin } from "../components/Presentation";
import { Press } from "../components/ui/controls";
import { useScreenFocus, useSession } from "../lib/session";
import { problem } from "../lib/client";
import { useTheme } from "../lib/theme";
import { EngineIcon } from "../components/EngineIcon";
import { SEARCH_ENGINES, webSearchUrl } from "../lib/browser-search";
import { webSource, webTarget } from "../lib/web-target";
import { resolveWebInput, siteName, resultSource, searchSnippet, type SearchResult as Result } from "../lib/web-input";
import type { Highlight } from "../lib/passages";
import type { Passage, Route } from "../types";

function useColors(){
  const t=useTheme();
  return {paper:t.page,line:t.rule,fill:t.composer,ink:t.heading,sub:t.dim,link:t.accentInk,
    action:t.accent,actionInk:t.accentText,focus:t.accentInk};
}
const action={width:44,height:48,alignItems:"center",justifyContent:"center"} as const;
const categories=[
  {name:"All",suffix:""}, {name:"Videos",suffix:" site:youtube.com"},
  {name:"Forums",suffix:" site:reddit.com"}, {name:"PDFs",suffix:" filetype:pdf"},
] as const;
type Results={results:Result[];unavailable:boolean};
type Selection={row:Result;range:Highlight};
type Entry={query?:string;url?:string};
type HistoryItem={entry:Entry;category:number;y:number};
function openTab(url:string) {
  const allowed=webTarget(url);
  if(!allowed)return;
  if(Platform.OS==="web")window.open(allowed,"_blank","noopener,noreferrer");
  else void Linking.openURL(allowed).catch(()=>Alert.alert("Couldn’t open the browser."));
}

function ResultRow({row,highlight}:{row:Result;highlight?:(range?:Highlight)=>void}) {
  const c=useColors();
  const url=webSource(row.url);
  if(!url)return null;
  const {publisher,headline,host}=resultSource(row);
  const path=new URL(url).pathname.split("/").filter(Boolean).slice(0,2)
    .map(value=>{try{return decodeURIComponent(value).replace(/[_-]+/g," ");}catch{return "";}});
  return <View style={{paddingHorizontal:20,paddingVertical:19,borderBottomColor:c.line,borderBottomWidth:1}}>
    <Pressable accessibilityRole="link" accessibilityLabel={row.title} onPress={()=>openTab(row.url)}
      style={({pressed})=>({gap:10,opacity:pressed ? .7 : 1})}>
      <View style={{flexDirection:"row",alignItems:"center",gap:10}}>
        <SiteMark name={publisher} url={url}/>
        <View style={{flex:1}}>
          <Text numberOfLines={1} style={{fontSize:15,lineHeight:20,color:c.ink}}>{publisher}</Text>
          <Text numberOfLines={1} style={{fontSize:12.5,lineHeight:17,color:c.sub}}>
            {[host,...path].join("  ›  ")}
          </Text>
        </View>
      </View>
      <Text style={{color:c.link,fontSize:21,lineHeight:26.5,letterSpacing:-.25}}>{headline}</Text>
    </Pressable>
    {!!row.description && <SelectionArea onHighlight={highlight}>
      <Text testID="search-snippet" selectable numberOfLines={4} style={{marginTop:6,fontSize:15.5,lineHeight:22,color:c.sub}}>
        {row.description}
      </Text>
    </SelectionArea>}
  </View>;
}

export function WebResults({query:initial,url:initialURL,engine="duckduckgo",notes}:Extract<Route,{screen:"web"}>) {
  const {back,client,home,guardBack,open}=useSession();
  const visible=useScreenFocus();
  const c=useColors();
  const insets=useSafeAreaInsets();
  const [entry,load]=useState<Entry>(()=>({query:initial,url:webTarget(initialURL)}));
  const {query,url}=entry;
  const [category,pick]=useState(0);
  const [draft,write]=useState(query||url||"");
  const [editing,focus]=useState(false);
  const [invalid,flag]=useState(false);
  const [selection,select]=useState<Selection>();
  const field=useRef<React.ComponentRef<typeof TextInput>>(null);
  const scroll=useRef<React.ComponentRef<typeof ScrollView>>(null);
  const previous=useRef<HistoryItem[]>([]);
  const positions=useRef({offset:0,restore:0});
  const term=query && query+categories[category].suffix;
  const target=url ?? (term && webTarget(webSearchUrl(term,engine)));
  const site=url ? siteName(url) : SEARCH_ENGINES[engine].name;
  const inline=!!query && !url && engine==="duckduckgo" && !!home?.webSearch && client.writable;
  const [result,render]=useState<Results>();
  const ask=useAskHere({sources:inline?result?.results:undefined});
  const [error,warn]=useState("");
  const [seq,retry]=useState(0);
  // The stack belongs to the open browser only. Back and changing filters
  // reuse the original public response without sending the query again.
  const cache=useRef(new Map<string,Promise<Results>>());
  useEffect(()=>{
    if(!visible || !previous.current.length)return;
    guardBack(()=>{
      const last=previous.current.pop();
      if(!last)return;
      positions.current.restore=last.y;
      field.current?.blur();focus(false);flag(false);select(undefined);
      write(last.entry.query??last.entry.url??"");pick(last.category);load(last.entry);
    });
    return ()=>guardBack(null);
  },[entry,visible,guardBack]);
  useEffect(()=>{
    warn("");render(undefined);select(undefined);
    scroll.current?.scrollTo({y:0,animated:false});
    if(!inline || !term)return;
    let active=true;
    const entries=cache.current;
    let reading=entries.get(term);
    if(!reading){
      reading=client.send<Results>("web-search",{query:term});
      if(entries.size>=16)entries.delete(entries.keys().next().value!);
      entries.set(term,reading);
    }
    void reading.then(data=>{if(active)render({...data,results:data.results
      .filter(row=>!!webSource(row.url)).map(row=>({...row,description:searchSnippet(row.description)}))});})
      .catch(e=>{if(entries.get(term)===reading)entries.delete(term);if(active)warn(problem(e));});
    return ()=>{active=false;};
  },[inline,term,client,seq,url]);
  const waiting=inline && !result && !error;
  useEffect(()=>{
    if(!result || !inline || !positions.current.restore)return;
    const frame=requestAnimationFrame(()=>{
      scroll.current?.scrollTo({y:positions.current.restore,animated:false});
      positions.current.restore=0;
    });
    return ()=>cancelAnimationFrame(frame);
  },[inline,result]);
  const refresh=()=>{if(term)cache.current.delete(term);retry(n=>n+1);};
  const launch=(value:string)=>{
    const next=resolveWebInput(value);
    if(!next){flag(true);field.current?.focus();return;}
    const same=next.query===query && next.url===url;
    if(!same){
      if(previous.current.length>=12)previous.current.shift();
      previous.current.push({entry,category,y:inline?positions.current.offset:0});
    }
    positions.current.restore=0;
    field.current?.blur();focus(false);flag(false);select(undefined);pick(0);
    load({url:next.url,query:next.query});write(next.query??next.url??"");
    if(same && !category)refresh();
  };
  const share=(mode:Passage["mode"],origin?:Origin)=>{
    const row=selection?.row;
    const source=webSource(row?.url??target);
    if(!source)return;
    const title=row?.title??query??site;
    // Only the search the user submitted or the actual highlighted words.
    // Never send a hidden copy of every result to the model.
    ask.ask({anchor:{sourceMessageId:"web:selection",sourceUrl:source,sourceTitle:title.slice(0,200)},
      body:row?.description||title,highlight:selection?.range},mode,origin);
    select(undefined);
    if(Platform.OS==="web")window.getSelection()?.removeAllRanges();
  };
  const canFilter=inline && !!query && query.length<=480;
  return <View style={{flex:1,backgroundColor:c.paper,paddingTop:insets.top,paddingHorizontal:Math.max(insets.left,insets.right)}}>
    <View style={{paddingHorizontal:14,paddingTop:12,paddingBottom:canFilter?0:12,borderBottomWidth:1,borderColor:c.line}}>
      <View style={{flexDirection:"row",alignItems:"center",backgroundColor:c.fill,borderRadius:30,paddingHorizontal:4,
        minHeight:52,borderWidth:1,borderColor:editing?c.focus:"transparent"}}>
        <Press label="Back" style={action} onPress={back}><ArrowLeft color={c.ink} size={22}/></Press>
        <TextInput ref={field} value={draft} onChangeText={s=>{write(s);flag(false);}} onFocus={()=>focus(true)}
          onBlur={()=>focus(false)} accessibilityLabel="Search the web or enter address" placeholder="Search or enter address"
          placeholderTextColor={c.sub} autoCapitalize="none" autoCorrect={false} maxLength={4096} returnKeyType="search"
          onSubmitEditing={()=>launch(draft)} style={{color:c.ink,fontSize:17,flex:1,minWidth:0,
            outlineWidth:0,paddingVertical:10,paddingHorizontal:3}}/>
        {editing && !!draft && <Pressable accessibilityRole="button" accessibilityLabel="Clear query" style={action}
          onPointerDown={Platform.OS==="web"?e=>e.preventDefault():undefined}
          onPress={()=>{write("");flag(false);field.current?.focus();}}>
          <X color={c.sub} size={19}/>
        </Pressable>}
        <Press label="Search" style={action} onPress={()=>launch(draft)}>
          {editing || url?<Search color={c.focus} size={21}/>:<EngineIcon engine={engine} size={24}/>}
        </Press>
      </View>
      {invalid && <Text accessibilityRole="alert" style={{padding:10,color:c.ink}}>Enter a search or a public HTTPS address.</Text>}
      {canFilter && <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
        contentContainerStyle={{gap:23,paddingLeft:6,paddingRight:12}} style={{flexGrow:0}}>
        {categories.map(({name},i)=><Pressable key={name} accessibilityRole="tab" accessibilityLabel={name}
          accessibilityState={{selected:i===category}} onPress={()=>{field.current?.blur();write(query!);flag(false);pick(i);}}
          style={{minWidth:35,height:49,alignItems:"center",justifyContent:"center",paddingHorizontal:2}}>
          <Text style={{fontSize:14.5,fontWeight:category===i?"600":"400",color:i===category?c.ink:c.sub}}>{name}</Text>
          {category===i && <View style={{position:"absolute",height:3,borderTopLeftRadius:3,borderTopRightRadius:3,
            left:0,right:0,bottom:0,backgroundColor:c.ink}}/>}
        </Pressable>)}
      </ScrollView>}
    </View>
    <ScrollView ref={scroll} style={{flex:1}} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
      onScroll={e=>{positions.current.offset=e.nativeEvent.contentOffset.y;}} scrollEventThrottle={40}
      contentContainerStyle={{
      flexGrow:1,paddingBottom:Math.max(insets.bottom,14)+85}}>
      {waiting && <ActivityIndicator accessibilityLabel="Searching" color={c.focus} style={{marginTop:48}}/>}
      {inline && !waiting && (error || !result?.results.length) && <View style={{padding:22,gap:12}}>
        <Text style={{fontSize:18,color:c.ink}}>{error || (result?.unavailable?"Search is unavailable.":"No results found.")}</Text>
        <Press label="Try again" style={{minHeight:44,justifyContent:"center"}} onPress={refresh}>
          <Text style={{color:c.link,fontSize:16}}>Try again</Text>
        </Press>
      </View>}
      {inline && result?.results.map(row=><ResultRow key={row.url} row={row} highlight={ask.enabled?range=>{
        select(old=>range?.text.trim()?{row,range}:old?.row===row?undefined:old);
      }:undefined}/>)}
      {!inline && target && <View style={{alignItems:"center",justifyContent:"center",paddingHorizontal:22,paddingTop:62,gap:10}}>
        {url?<Globe size={36} strokeWidth={1.4} color={c.sub}/>:<EngineIcon engine={engine} size={40}/>}
        <Text style={{fontSize:23,color:c.ink,letterSpacing:-.35}}>{site}</Text>
        <Text selectable numberOfLines={3} style={{textAlign:"center",fontSize:15,color:c.sub}}>{query || webSource(target)}</Text>
      </View>}
      {notes && url===initialURL && <Press label="Open notes" onPress={()=>open(notes)}
        style={{alignSelf:"center",minHeight:44,justifyContent:"center"}}><Text style={{color:c.link,fontSize:16}}>Open notes</Text></Press>}
      {!!target && !waiting && <Press label={url?"Open in browser":"Open "+site} onPress={()=>openTab(target)}
        style={{alignSelf:"center",minHeight:46,marginTop:21,gap:10,paddingHorizontal:23,flexDirection:"row",alignItems:"center",
          borderRadius:24,backgroundColor:c.fill}}>
        <Text style={{color:c.ink,fontSize:15}}>{url?"Open in browser":inline?"More on "+site:"Open "+site}</Text>
        {inline?<ChevronRight size={18} color={c.ink}/>:<ArrowUpRight size={17} color={c.ink}/>}
      </Press>}
    </ScrollView>
    {ask.enabled && !!target && !editing && <View style={{position:"absolute",bottom:Math.max(18,insets.bottom),
      flexDirection:"row",alignSelf:"center",alignItems:"center",borderRadius:30,backgroundColor:c.action,
      boxShadow:"0 3px 10px #00000024, 0 1px 3px #00000018"}}>
      <OriginButton label={selection?"Ask here":"Ask Bread"} onPress={origin=>share("inline",origin)}
        style={{alignItems:"center",justifyContent:"center",gap:8,paddingLeft:15,paddingRight:22,flexDirection:"row",minHeight:52,borderRadius:28}}>
        <BreadGlyph size={30}/>
        <Text style={{color:c.actionInk,fontWeight:"500",fontSize:16}}>{selection?"Ask here":"Ask Bread"}</Text>
      </OriginButton>
      {!!selection && <>
        <View style={{width:1,height:22,backgroundColor:c.actionInk,opacity:.27}}/>
        <Press label="Ask in chat" onPress={()=>share("chat")} style={{paddingHorizontal:18,minHeight:50,justifyContent:"center"}}>
          <Text style={{fontSize:15,color:c.actionInk}}>Ask in chat</Text>
        </Press>
      </>}
    </View>}
    {ask.sheet}
  </View>;
}
