import { Platform, View } from "react-native";
import Svg, { Circle, G, Path, Text, TSpan } from "react-native-svg";
import { SEARCH_ENGINES, type SearchEngine } from "../lib/browser-search";
import { useTheme } from "../lib/theme";

// Same local marks as BrowserSearchEnginePicker in the desktop toolbar.
export function EngineIcon({engine,size=22}:{engine:SearchEngine;size?:number}){
  const theme=useTheme();
  const marks = {
    google: <G fill="none" strokeWidth="3.7">
      <Path d="M5 8a8 8 0 0 1 12.6-1.8" stroke="#ea4335" />
      <Path d="M5 16a8 8 0 0 1 0-8" stroke="#fbbc05" />
      <Path d="M17.5 18A8 8 0 0 1 5 16" stroke="#34a853" />
      <Path d="M12 12h7.8q0 4-2.6 6.2" stroke="#4285f4" />
    </G>,
    bing: <><Path d="M5 2l5 2v13l-5 3" fill="#0784e5" /><Path d="M11 9l7 3q4 3-1 6l-7 4-5-2 10-6-3-1" fill="#00abbf" /></>,
    duckduckgo: <><Circle cx="12" cy="12" r="11" fill="#de5833" /><Path d="M9 20l-2-10a5 5 0 1 1 9 2l-1 8" fill="white" /><Circle cx="11" cy="9" r="1" /><Path d="M12 11l9-1q-1 4-9 3" fill="#ffc325" /><Path d="M9 16l7 3v-4l-7 4" fill="#52a44a" /></>,
    ebay: <Text x="1" y="15.5" fontSize="10.5" fontWeight="700" letterSpacing="-.8"><TSpan fill="#e53238">e</TSpan><TSpan fill="#06c">b</TSpan><TSpan fill="#edac0b">a</TSpan><TSpan fill="#74ad19">y</TSpan></Text>,
    ecosia: <><Circle cx="12" cy="12" r="11" fill="#d6ed5e" /><Path d="M16 6h-4a5 5 0 0 0-5 5v2a5 5 0 0 0 5 5h4M6 12h10m-4 6v4" stroke="#223425" strokeWidth="2.4" fill="none" /></>,
    perplexity: <Path d="M12 2v20M6 8V3l12 12v6L6 9m12-1V3L6 15v6L18 9M6 17H3V8h18v9h-3" stroke={theme.heading} fill="none" strokeWidth="1.5" />,
    qwant: <><Circle cx="11" cy="11" r="7.5" stroke="#3572be" strokeWidth="3.8" fill="none" /><Path d="M12 13l8 8" stroke="#f26957" strokeWidth="4" /></>,
    startpage: <G stroke="#5267d9" strokeWidth="3.5" fill="none"><Circle cx="10" cy="10" r="6.5" /><Path d="M14 14l7 7M1 10h8" /></G>,
    wikipedia: <Text x="1" y="19" fontFamily={Platform.OS==="ios"?"Georgia":"serif"} fontSize="22" fill={theme.heading}>W</Text>,
  };
  return <View testID={"search-engine-"+engine} accessible={false} style={{width:size,height:size}}>
    <Svg width={size} height={size} viewBox="0 0 24 24">{marks[engine]}</Svg>
  </View>;
}

export function siteEngine(url:string){
  const host=new URL(url).hostname.replace(/^www\./,"");
  return (Object.keys(SEARCH_ENGINES) as SearchEngine[]).find(engine=>{
    const main=new URL(SEARCH_ENGINES[engine].url).hostname.replace(/^(?:www|en)\./,"");
    return host===main || host.endsWith("."+main);
  });
}
