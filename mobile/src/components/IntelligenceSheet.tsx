import { useEffect, useRef, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { Check, X } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Intelligence } from "../lib/intelligence";
import { continuous, useTheme } from "../lib/theme";
import type { Choice, Model } from "../types";
import { Button, Label, Notice, Press, Round, SearchBox } from "./ui/controls";

function Option({ title, description, checked, select }: {
  title:string; description?:string; checked:boolean; select:()=>void;
}) {
  const t = useTheme();
  return <Press label={title} selected={checked} onPress={select} style={{ flexDirection:"row", alignItems:"center",
    gap:8, paddingVertical:description?9:10, paddingHorizontal:12, minHeight:44, borderRadius:10, ...continuous,
    backgroundColor:checked ? t.selected : "transparent" }}>
    <View style={{flex:1,gap:1}}>
      <Label bold={checked} size={16} tone={checked ? "heading" : "ink"}>{title}</Label>
      {!!description && <Label tone="muted" size={14}>{description}</Label>}
    </View>
    {checked && <Check size={17} color={t.accentInk} strokeWidth={1.9} />}
  </Press>;
}

export function IntelligenceSheet({ selection, close }: { selection: Intelligence; close: () => void }) {
  const t = useTheme();
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const modelStart = useRef(0);
  const [query, search] = useState("");
  const [draft, change] = useState<Choice>();
  const { list, model, choose, effortFor } = selection;
  const selected = list.data?.models.find(row => row.id === (draft?.model ?? model));
  const mode = selected && (draft?.reasoningEffort ?? effortFor(selected));
  const groups = new Map<string,Model[]>();
  for (const entry of list.data?.models ?? []) {
    if (!(entry.label + " " + entry.id + " " + entry.group).toLowerCase().includes(query.trim().toLowerCase())) continue;
    const group = groups.get(entry.group) ?? [];
    group.push(entry);
    groups.set(entry.group,group);
  }
  function commit(next: Choice | undefined) {
    Keyboard.dismiss();
    choose(next);
    close();
  }
  useEffect(() => {
    if (Platform.OS !== "web") {
      const sub = Keyboard.addListener("keyboardDidShow", () => {
        scroll.current?.scrollTo({y:modelStart.current,animated:false});
      });
      return () => sub.remove();
    }
    const escape = (e:KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown",escape);
    return () => document.removeEventListener("keydown",escape);
  },[close]);
  const ios = Platform.OS === "ios";
  const done = () => { if (draft) commit(draft); else close(); };
  return <Modal visible transparent={!ios} animationType={ios ? "slide" : "fade"}
    presentationStyle={ios ? "pageSheet" : "overFullScreen"} onRequestClose={close} allowSwipeDismissal>
    <KeyboardAvoidingView behavior={Platform.OS !== "web" ? "padding" : undefined} style={{flex:1,justifyContent:"flex-end",alignItems:"center"}}>
      {!ios && <Pressable accessibilityLabel="Dismiss Intelligence" onPress={close}
        style={{position:"absolute", top:0, bottom:0, left:0, right:0, backgroundColor:"#03070585"}} />}
      <View accessibilityViewIsModal style={{ width:"100%", maxWidth:ios ? undefined:640, maxHeight:"100%", height:ios ? "100%" : Math.min(height*.9,760),
        borderTopRightRadius:ios?0:24,borderTopLeftRadius:ios?0:24,borderCurve:"continuous",backgroundColor:t.card,
        paddingBottom:Math.max(insets.bottom,12), paddingTop:ios?12:8, overflow:"hidden" }}>
        <View style={{flexDirection:"row",alignItems:"center",justifyContent:"space-between",paddingHorizontal:10}}>
          <Round icon={X} bare label="Cancel" onPress={close} />
          <Label bold accessibilityRole="header" size={18} tone="heading">Intelligence</Label>
          <Press label="Done" onPress={done} style={{minHeight:44,minWidth:54,alignItems:"center",justifyContent:"center"}}>
            <Label bold size={16} tone="accentInk">Done</Label>
          </Press>
        </View>
        <ScrollView aria-busy={list.loading} ref={scroll} contentContainerStyle={{paddingHorizontal:13,paddingBottom:20}}
          keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets={false} showsVerticalScrollIndicator={false}>
          <Notice text={list.error} retry={list.refresh} />
          {!!selected?.modes.length && !query && <View style={{gap:2,marginVertical:5}}>
            {selected.modes.map(row => <Option key={row.value} title={row.label} description={row.detail}
              checked={row.value===mode} select={()=>commit({model:selected.id,reasoningEffort:row.value})} />)}
          </View>}
          {list.data && <>
            <View onLayout={e=>{modelStart.current=e.nativeEvent.layout.y;}}
              style={{borderTopWidth:StyleSheet.hairlineWidth,borderColor:t.line,marginHorizontal:9,paddingTop:10,gap:8,marginTop:8}}>
              <View style={{flexDirection:"row",gap:10,alignItems:"center"}}>
                <Label tone="dim" size={14} bold>Model</Label>
                <Label size={14} tone="heading" numberOfLines={1} style={{flex:1,textAlign:"right"}}>
                  {selected ? selected.label : "Choose a model"}
                </Label>
              </View>
              <SearchBox value={query} onChange={search} placeholder="Search models." label="Search models" />
            </View>
            {[...groups].map(([name, entries]) => <View key={name}>
              <Label tone="muted" bold size={13} style={{marginLeft:12,marginTop:13,marginBottom:4,letterSpacing:.5}}>{name.toUpperCase()}</Label>
              {entries.map(row => <Option key={row.id} title={row.label} checked={selected?.id===row.id} select={()=>{
                Keyboard.dismiss();
                search("");
                const next={model:row.id,reasoningEffort:effortFor(row)};
                if (!row.modes.length) commit(next);
                else {
                  change(next);
                  requestAnimationFrame(()=>scroll.current?.scrollTo({y:0,animated:false}));
                }
              }} />)}
            </View>)}
            {!groups.size && <Label tone="dim" style={{margin:12}}>No matching models</Label>}
          </>}
        </ScrollView>
        {selection.override && !query && <View style={{borderTopWidth:StyleSheet.hairlineWidth,borderColor:t.line}}>
          <Button kind="quiet" compact title="Use desktop default" onPress={()=>commit(undefined)} />
        </View>}
      </View>
    </KeyboardAvoidingView>
  </Modal>;
}
