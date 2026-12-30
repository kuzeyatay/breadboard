import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, TextInput, View, useWindowDimensions,
} from "react-native";
import { ArrowUp, ChevronDown, Square, X } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useResource, useSession } from "../lib/session";
import { ClientError, problem } from "../lib/client";
import { useIntelligence } from "../lib/intelligence";
import { bodyFont, useTheme } from "../lib/theme";
import { uuid } from "../lib/platform";
import { maximumPassage, partitionConversation, passageFor, type Selection } from "../lib/passages";
import type { Choice, Garden, Message, Passage, Thread } from "../types";
import { IntelligenceSheet } from "./IntelligenceSheet";
import { Bubble } from "./MessageBubble";
import { PassageActions, Quote } from "./Passage";
import { PassageText } from "./PassageText";
import { Button, Label, Notice, Press, Round } from "./ui/controls";
import { BreadGlyph } from "./Persona";
import { Presentation, type Origin } from "./Presentation";
import { WebContext } from "./WebContext";
import type { SearchResult } from "../lib/web-input";
import { GlassSurface } from "./ui/GlassSurface";

type Question = {text:string; clientId:string; textSelection:Passage} & Partial<Choice>;
type WebDraft = {text:string;chosen?:Passage;resume?:string};
type State = {select:Selection}|{anchor:Passage; seed?:Message[];origin?:Origin;resume?:string;original?:Passage;draft?:WebDraft};
type Target = {id?:string;sources?:SearchResult[]; garden?:Garden; attach?:(value:Passage,prompt?:string)=>void; after?:()=>void};
type SavedQuestion={anchor:Passage;thread:string};
// File passages have a new selection ID on every tap. Use their actual
// page and location, keeping identical text on separate pages independent.
const sourceKey=(a:Passage)=>JSON.stringify([a.sourcePageSlug?a.sourceTitle:a.sourceMessageId,
  a.sourcePageSlug,a.sourceUrl,a.start,a.quote]);
export function useAskHere({id,garden,attach,after,sources}: Target) {
  const {client,home,open,status}=useSession();
  const [state,set]=useState<State>();
  // Keep only this screen's active questions. Closing the overlay and
  // tapping the same source should return to the answer, even mid-stream.
  const recent=useRef(new Map<string,SavedQuestion>());
  // A reader can close Bread to check the page mid-question. Keep the draft
  // only in this screen's memory. Sending or moving it into chat consumes it.
  const drafts=useRef(new Map<string,WebDraft>());
  const keepDraft=useCallback((source:Passage,draft:WebDraft)=>{
    const entries=drafts.current;
    const key=sourceKey(source);
    entries.delete(key);
    if(entries.size>=12)entries.delete(entries.keys().next().value!);
    entries.set(key,draft);
  },[]);
  const remember=useCallback((anchor:Passage,thread:string,original=anchor)=>{
    const entries=recent.current;
    const key=sourceKey(original);
    entries.delete(key);
    if(entries.size>=12)entries.delete(entries.keys().next().value!);
    entries.set(key,{anchor,thread});
  },[]);
  const present=useCallback((anchor:Passage,origin?:Origin)=>{
    const key=sourceKey(anchor);
    const saved=recent.current.get(key);
    const draft=drafts.current.get(key);
    drafts.current.delete(key);
    if(saved && (!id || id===saved.thread) && (!draft || draft.resume===saved.thread))
      set({anchor:saved.anchor,origin,resume:saved.thread,original:anchor,draft});
    else set({anchor,origin,draft});
  },[id]);
  const enabled=!!home?.textSelection && client.writable && status!=="offline";
  const close=useCallback(()=>{set(undefined);after?.();},[after]);
  const chat=useCallback((value:Passage,prompt?:string)=>{
    const passage={...value,id:uuid(),mode:"chat" as const};
    Keyboard.dismiss();
    set(undefined);
    if(attach) attach(passage,prompt); else open({screen:"chat",id,garden,passage,prompt});
  },[attach,open,id,garden]);
  const ask=useCallback((selection:Selection,mode?:Passage["mode"],origin?:Origin)=>{
    Keyboard.dismiss();
    const value=mode && passageFor(selection,uuid(),mode);
    if(!value) set({select:selection});
    else if(mode==="chat") chat(value);
    else present(value,origin);
  },[chat,present]);
  const reopen=(anchor:Passage,seed:Message[],origin?:Origin)=>{Keyboard.dismiss();set({anchor,seed,origin});};
  const sheet=state && <AskHere state={state} present={present} remember={remember} sources={sources} keepDraft={keepDraft}
    close={close} id={id} chat={chat} garden={garden}/>;
  return {enabled,ask,reopen,sheet};
}

function AskHere({state,present,remember,sources,close,id:initial,garden,chat,keepDraft}:{state:State;close:()=>void;sources?:SearchResult[];
  keepDraft:(source:Passage,draft:WebDraft)=>void;
  present:(value:Passage,origin?:Origin)=>void;remember:(value:Passage,id:string,original?:Passage)=>void;
  id?:string;garden?:Garden;chat:(value:Passage,prompt?:string)=>void}) {
  const t=useTheme();
  const {height}=useWindowDimensions();
  const insets=useSafeAreaInsets();
  const {client,refresh,status}=useSession();
  const picking="select" in state;
  const [chosen,chooseSource]=useState<Passage|undefined>(picking?undefined:state.draft?.chosen);
  const [fresh,startFresh]=useState<Passage>();
  const original=picking?undefined:state.original ?? state.anchor;
  const anchor=picking?undefined:chosen ?? fresh ?? state.anchor;
  const [closing,leave]=useState(false);
  const [keyboard,resize]=useState(false);
  const questionField=useRef<React.ComponentRef<typeof TextInput>>(null);
  useEffect(()=>{
    const on=Keyboard.addListener(Platform.OS==="ios"?"keyboardWillShow":"keyboardDidShow",()=>resize(true));
    const off=Keyboard.addListener(Platform.OS==="ios"?"keyboardWillHide":"keyboardDidHide",()=>resize(false));
    return ()=>{on.remove();off.remove();};
  },[]);
  const resumed=picking || fresh?undefined:state.resume;
  const [assigned,assign]=useState<string>();
  const id=assigned??resumed??initial;
  const [text,write]=useState(picking?"":state.draft?.text ?? "");
  const [pending,queue]=useState<Question>();
  const [error,warn]=useState("");
  const [models,showModels]=useState(false);
  const [sending,sendState]=useState(false);
  const [stopping,stopState]=useState(false);
  const [watch,watchState]=useState(false);
  const flight=useRef(false);
  const [range,choose]=useState(picking?state.select.highlight:undefined);
  const scroll=useRef<React.ComponentRef<typeof ScrollView>>(null);
  const bottom=useRef(true);
  const model=useIntelligence();
  const lookup=useResource<Thread>(id && !picking ? "thread?id="+encodeURIComponent(id) : null, watch || !!pending ? 950 : 0);
  const partition=useMemo(()=>partitionConversation(lookup.data?.messages ?? []),[lookup.data]);
  const turns=anchor ? partition.bySelection.get(anchor.id)?.turns ?? ("seed" in state ? state.seed : undefined) ?? [] : [];
  const active=turns.find(m=>m.active);
  const saved=!!pending && turns.some(m=>m.clientId===pending.clientId && m.role==="assistant");
  const restoring=!!resumed && !lookup.data;
  const busy=restoring || !!active || sending || !!pending && !error;
  useEffect(()=>{ watchState(!!active); },[active?.id]);
  useEffect(()=>{ if(saved){queue(undefined);warn("");} },[saved]);
  const source=picking ? {...state.select,highlight:range}:undefined;
  const draft=source && passageFor(source,"selection","inline");
  const length=(range?.text ?? source?.body ?? "").trim().length;
  const select=(mode:Passage["mode"],origin?:Origin)=>{
    if(!draft)return;
    if(mode==="chat")chat(draft); else present({...draft,id:uuid()},origin);
  };
  async function send() {
    if(!anchor || restoring || !client.writable || !model.restored || flight.current || active || (!text.trim() && !pending))return;
    if(model.unavailable){showModels(true);return;}
    // A follow-up points to its own previous answer. The desktop can walk
    // back to the original highlighted passage without reading sibling turns.
    const last=turns.at(-1);
    const parent=last?.role==="assistant" && last.text && last.status==="complete" ?
      passageFor({anchor:{sourceMessageId:last.id},body:last.text.slice(0,maximumPassage).replace(/[\uD800-\uDBFF]$/,"")},uuid(),"inline") : undefined;
    const question:Question=pending ?? {text:text.trim(),clientId:"mobile-"+uuid(),textSelection:parent ?? anchor,...model.override};
    flight.current=true;
    sendState(true);queue(question);warn("");write("");bottom.current=true;
    try {
      let next=id;
      if(!next){
        next=(await client.send<{id:string}>("chat",{title:question.text.slice(0,90),garden:garden?.slug})).id;
        assign(next);
      }
      remember(anchor,next);
      if(chosen && original)remember(anchor,next,fresh ?? original);
      await client.send("send",{id:next,...question});
      void refresh();
    }catch(e){
      warn(problem(e));
      if(e instanceof ClientError && [400,403,404,409,422,503].includes(e.status)) {
        write(question.text);queue(undefined);
        if(e.status===409)model.list.refresh();
      }
    }finally{
      sendState(false);flight.current=false;lookup.refresh();
    }
  }
  async function stop(){
    if(!active?.clientId || !id || stopping)return;
    stopState(true);
    try {await client.send("abort",{id,inlineTurnId:active.clientId});lookup.refresh();void refresh();}
    catch (e){warn(problem(e));}
    finally{stopState(false);}
  }
  const writable=client.writable && status!=="offline";
  const enabled=writable && !busy && !!text.trim() && model.restored;
  const readOnly=!client.writable;
  const waiting=!!pending && !saved && !error;
  const page=anchor?.sourceUrl;
  const onWeb=!!page;
  const {page:surface,heading:primary,composer:field,dim:secondary,accent:ink}=t;
  const keyboardFocus=!!(writable && !restoring && !turns.length && !pending);
  const editableSource=!turns.length && !busy && !pending && !assigned && !resumed;
  const handleClose=()=>{Keyboard.dismiss(); if(picking)close();else leave(true);};
  const finish=()=>{
    if(original?.sourceUrl && !initial && !sending && !pending && (text.trim() || (editableSource && chosen))){
      keepDraft(original,{text,chosen:editableSource?chosen:undefined,resume:id});
    }
    close();
  };
  const prompt=!onWeb?"Ask anything":anchor?.quote!==anchor?.sourceTitle?"Ask about this passage":
    sources?.length?"Ask about your search":"Ask about this page";
  return <Modal transparent visible animationType="none" statusBarTranslucent navigationBarTranslucent
    onRequestClose={handleClose} presentationStyle="overFullScreen">
    {picking ? <View style={{flex:1,alignItems:"center",justifyContent:"flex-end"}}>
      <Pressable accessibilityLabel="Dismiss passage" onPress={close} style={{position:"absolute",inset:0,backgroundColor:"#05070575"}}/>
      <GlassSurface accessibilityViewIsModal radius={25} frost tintColor={t.card+"f0"} fallbackColor={t.card}
        style={{width:"100%",maxWidth:650,height:Math.min(height*.79,720),paddingHorizontal:16,paddingTop:9,
          paddingBottom:Math.max(insets.bottom,14),overflow:"hidden",borderBottomLeftRadius:0,borderBottomRightRadius:0}}>
        <View style={{flexDirection:"row",alignItems:"center",gap:8,marginBottom:6}}>
          <Label size={20} bold tone="heading" accessibilityRole="header" style={{flex:1}}>Select text</Label>
          <Round bare label="Close selection" icon={X} onPress={close}/>
        </View>
        <PassageText body={state.select.body} choose={choose}/>
        <View style={{gap:8,paddingTop:9,borderTopWidth:1,borderColor:t.line}}>
          <Label size={14} numberOfLines={2} tone={range && length>maximumPassage?"amber":"dim"}>
            {length>maximumPassage ? "Select up to 4,000 characters." : range ? "“"+range.text.slice(0,90).trim()+(length>90?"…":"")+"”" :
              "Select a passage or use the whole text."}
          </Label>
          <PassageActions ask={select} disabled={!draft}/>
        </View>
      </GlassSurface>
    </View> : <Presentation origin={state.origin} closing={closing} finish={finish} background={surface}>
      {(dismiss,shown)=><KeyboardAvoidingView behavior={Platform.OS==="web"?undefined:"padding"}
        style={{flex:1,paddingTop:insets.top,paddingHorizontal:Math.max(insets.left,insets.right)}}>
        <View style={{flex:1,width:"100%",maxWidth:680,alignSelf:"center"}}>
          <View style={{paddingHorizontal:14,paddingVertical:5,flexDirection:"row",alignItems:"center",gap:8}}>
            <BreadGlyph size={34}/>
            <Label bold size={17} accessibilityRole="header" style={{color:primary,flex:1}}>{onWeb?"Bread":"Ask here"}</Label>
            {!turns.length && !busy && !readOnly &&
              <Press label="Ask in chat" onPress={()=>chat(anchor!,text || undefined)}
                style={{paddingHorizontal:10,minHeight:44,justifyContent:"center"}}>
                <Label size={14} style={{color:secondary}}>Ask in chat</Label>
              </Press>}
            {!!turns.length && !busy && !readOnly && !text && !initial && original?.sourceUrl &&
              !!sources?.length && original.quote===original.sourceTitle &&
              <Press label="New question" style={{paddingHorizontal:10,minHeight:44,justifyContent:"center"}}
                onPress={()=>{
                  // Keep the old thread in Chats. A question about a different
                  // result must not inherit the previous result's context.
                  startFresh({...original,id:uuid()});chooseSource(undefined);assign(undefined);
                  warn("");bottom.current=true;scroll.current?.scrollTo({y:0,animated:false});
                }}>
                <Label size={14} style={{color:secondary}}>New question</Label>
              </Press>}
            <Round bare label="Close Ask here" icon={X} onPress={dismiss}/>
          </View>
          <ScrollView ref={scroll} style={{flex:1}} keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled"
            contentContainerStyle={{paddingTop:18,paddingBottom:20,paddingHorizontal:20}}
            onContentSizeChange={()=>{if(bottom.current && (turns.length || pending))scroll.current?.scrollToEnd({animated:false});}}
            onScroll={({nativeEvent:e})=>{bottom.current=e.contentSize.height-e.layoutMeasurement.height-e.contentOffset.y<80;}} scrollEventThrottle={120}>
            {page ? <WebContext key={anchor!.id} anchor={anchor!} compact={!!turns.length || !!pending || !!resumed}
              sources={editableSource && !chosen ? sources : undefined}
              clear={editableSource && chosen ? ()=>chooseSource(undefined) : undefined}
              choose={source=>{chooseSource(source);scroll.current?.scrollTo({y:0,animated:false});questionField.current?.focus();}}/>
              : <Quote reference={state.anchor}/>}
            {turns.map((m,i)=><Bubble key={m.id} message={m} last={i===turns.length-1} prompt={turns[i-1]?.text} inline/>)}
            {pending && !saved && !turns.some(m=>m.clientId===pending.clientId && m.role==="user") &&
              <Bubble message={{id:"draft",clientId:pending.clientId,text:pending.text,role:"user",status:error?"failed":"pending",active:false,steps:[],updated:""}}/>}
            {waiting && <Bubble last prompt={pending?.text} message={{id:"awaiting",clientId:"",text:"",role:"assistant",status:"pending",active:true,steps:[],updated:""}}/>}
            <Notice text={lookup.error} retry={lookup.refresh}/>
            <Notice text={error} retry={pending?()=>void send():undefined}/>
            {!!error && pending && <Button kind="quiet" compact title="Edit message" onPress={()=>{write(pending.text);queue(undefined);warn("");}}/>}
          </ScrollView>
          {!readOnly && <View style={{marginHorizontal:14,marginBottom:keyboard?10:Math.max(insets.bottom,14),
            backgroundColor:field,borderRadius:27,borderCurve:"continuous",paddingLeft:17,paddingRight:6,paddingVertical:6,
            borderWidth:onWeb?0:1,borderColor:t.line}}>
            <TextInput accessibilityLabel="Question about passage" multiline ref={questionField}
              onLayout={()=>{if(keyboardFocus && Platform.OS==="web")questionField.current?.focus();}}
              placeholder={status==="offline"?"Computer offline":turns.length?"Ask a follow-up…":prompt}
              placeholderTextColor={secondary} value={text} editable={!pending && writable} onChangeText={write} maxLength={64000}
              selectionColor={ink}
              style={{minWidth:0,minHeight:48,maxHeight:136,fontSize:17,fontFamily:onWeb?undefined:bodyFont,paddingRight:9,
                lineHeight:23,paddingTop:10,paddingBottom:9,color:primary,textAlignVertical:"top"}}/>
            {shown && keyboardFocus && Platform.OS!=="web" && <FocusOnce input={questionField}/>}
            <View style={{flexDirection:"row",alignItems:"center",gap:6}}>
              {model.enabled && !active && <Press label="Intelligence" onPress={()=>{Keyboard.dismiss();showModels(true);model.list.refresh();}}
                style={{minHeight:44,flexDirection:"row",alignItems:"center",gap:4}}>
                <Label size={14} numberOfLines={1} style={{color:secondary}}>{model.caption}</Label>
                <ChevronDown color={secondary} size={14}/>
              </Press>}
              <View style={{flex:1}}/>
              <Press label={active?"Stop inline response":"Send question"} onPress={()=>active?void stop():void send()}
                disabled={active?stopping:!enabled} style={{width:44,height:44,alignItems:"center",justifyContent:"center"}}>
                <View style={{width:38,height:38,borderRadius:19,backgroundColor:ink,justifyContent:"center",alignItems:"center"}}>
                  {active?<Square color={surface} fill={surface} size={13}/>:<ArrowUp size={21} color={surface}/>}
                </View>
              </Press>
            </View>
          </View>}
          {models && <IntelligenceSheet selection={model} close={()=>showModels(false)}/>}
        </View>
      </KeyboardAvoidingView>}
    </Presentation>}
  </Modal>;
}

function FocusOnce({input}:{input:React.RefObject<React.ComponentRef<typeof TextInput>|null>}) {
  useEffect(()=>{input.current?.focus();},[input]);
  return null;
}
