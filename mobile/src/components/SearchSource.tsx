import { useEffect, useState } from "react";
import { Keyboard, Modal, Pressable, ScrollView, View } from "react-native";
import { externalBrowser } from "../native/BrowserMode";
import { Check, ChevronDown, X } from "lucide-react-native";
import { EngineIcon } from "./EngineIcon";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { isSearchEngine, SEARCH_ENGINES, type SearchEngine } from "../lib/browser-search";
import { loadPreference, savePreference } from "../lib/platform";
import { useTheme } from "../lib/theme";
import { Mark } from "./Artwork";
import { Label, Press, Round, Row } from "./ui/controls";

export type Source = SearchEngine | "breadboard";
export const defaultSource = externalBrowser ? "duckduckgo" : "google";
export function useSearchSource() {
  const [source,set] = useState<Source>();
  useEffect(()=>{
    let active = true;
    void loadPreference("search").then(value=>{
      if(active && (isSearchEngine(value) || value === "breadboard")) set(old=>old ?? value);
    }).catch(()=>{});
    return ()=>{active=false;};
  },[]);
  return [source ?? defaultSource, (next:Source)=>{
    set(next);
    void savePreference("search",next).catch(()=>{});
  }] as const;
}
const engines = Object.keys(SEARCH_ENGINES) as SearchEngine[];
export function SearchSource({source,choose}:{source:Source;choose:(next:Source)=>void}) {
  const t = useTheme();
  const [visible,show]=useState(false);
  const inset = useSafeAreaInsets();
  const close = ()=>show(false);
  const label = (id:Source)=>id === "breadboard" ? "Breadboard" : SEARCH_ENGINES[id].name;
  const icon = (id:Source)=>id === "breadboard" ? <Mark size={20}/> :
    <EngineIcon engine={id} size={22}/>;
  return <>
    <Press label={"Search with "+label(source)} onPress={()=>{Keyboard.dismiss();show(true);}}
      style={{flexDirection:"row",alignItems:"center",justifyContent:"center",minHeight:44,minWidth:47,gap:3}}>
      {icon(source)}<ChevronDown size={13} color={t.dim}/>
    </Press>
    {visible && <Modal visible transparent animationType="fade" onRequestClose={close}>
      <View style={{flex:1,justifyContent:"flex-end",alignItems:"center"}}>
        <Pressable accessibilityLabel="Dismiss search settings" style={{position:"absolute",inset:0,backgroundColor:"#0007"}} onPress={close}/>
        <View accessibilityViewIsModal style={{width:"100%",maxWidth:610,maxHeight:"80%",paddingHorizontal:20,paddingTop:10,
          paddingBottom:Math.max(15,inset.bottom),backgroundColor:t.card,borderTopLeftRadius:24,borderTopRightRadius:24}}>
          <View style={{flexDirection:"row",alignItems:"center",justifyContent:"space-between"}}>
            <Label title size={21} tone="heading">Search with</Label>
            <Round icon={X} bare label="Close search settings" onPress={close}/>
          </View>
          <ScrollView>
            {(["breadboard",...engines] as Source[]).map(id=><Row key={id} title={label(id)}
              icon={icon(id)} end={source===id?<Check size={17} color={t.accent}/>:<View/>}
              onPress={()=>{choose(id);close();}}/>)}
          </ScrollView>
        </View>
      </View>
    </Modal>}
  </>;
}
