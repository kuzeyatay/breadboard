import { createContext, useContext, useState, type ReactNode } from "react";
import { useResource } from "../lib/session";
import { Image, Text, View } from "react-native";
import Svg, { Circle, Ellipse, Path, Rect } from "react-native-svg";
import mark from "../../assets/breadboard-mark.json";
import { semibold, useTheme } from "../lib/theme";
import type { Item } from "../types";

export function Mark({ size = 24, color }: { size?: number; color?: string }) {
  const t = useTheme();
  return <Svg width={size} height={size} viewBox={mark.viewBox} fill="none" stroke={color || t.ink}>
    <Rect {...mark.outline} />
    <Path {...mark.rail} />
    <Path {...mark.contacts} strokeLinecap="round" />
  </Svg>;
}

// The same folded map as the Terminal's Explorer shortcut.
export function ExplorerIcon({ size = 18, color }: { size?: number; color?: string }) {
  const t = useTheme();
  return <Svg width={size} height={size} fill="none" viewBox="0 0 24 24" stroke={color ?? t.ink} strokeWidth={1.6}>
    <Path strokeLinecap="round" strokeLinejoin="round" d="M9 6.75V15m6-6v8.25m.503 3.498 4.875-2.437c.381-.19.622-.58.622-1.006V4.82c0-.836-.88-1.38-1.628-1.006l-3.869 1.934c-.317.159-.69.159-1.006 0L9.503 3.252a1.125 1.125 0 0 0-1.006 0L3.622 5.689C3.24 5.88 3 6.27 3 6.695V19.18c0 .836.88 1.38 1.628 1.006l3.869-1.934c.317-.159.69-.159 1.006 0l4.994 2.497c.317.158.69.158 1.006 0Z" />
  </Svg>;
}

const Icons = createContext<Record<string,string> | undefined>(undefined);
export function IconProvider({enabled,children}:{enabled:boolean;children:ReactNode}) {
  const {data}=useResource<Record<string,string>>(enabled ? "icons" : null,300_000);
  return <Icons.Provider value={data}>{children}</Icons.Provider>;
}

type IconItem = Pick<Item, "name" | "kind" | "viewer" | "icon">;
const defaults:Record<string,string>={presentation:"pptx",document:"docx",spreadsheet:"xlsx",video:"mp4",audio:"mp3",image:"png",markdown:"md"};
export function ItemIcon({item,size=32}:{item:IconItem;size?:number}){
  const images=useContext(Icons);
  const [broken,setBroken]=useState<string>();
  const suffix=item.icon?.toLowerCase() || item.name.match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase();
  const type=item.kind==="folder"?"folder":suffix || defaults[item.viewer] || item.viewer;
  const uri=images?.[type==="jpeg"?"jpg":type];
  if(uri && uri!==broken && /^data:image\/png;base64,/.test(uri)) return <View style={{width:size,height:size}}>
    <Image resizeMode="contain" accessible={false} source={{uri}} style={{width:size,height:size}} onError={()=>setBroken(uri)}/>
    {(/^(mp4|m4v|mov|webm|avi)$/.test(type) || item.viewer==="video") &&
      <Svg width={size*.5} height={size*.5} viewBox="0 0 16 16" style={{position:"absolute",bottom:0,right:0}}>
        <Circle cx="8" cy="8" r="7" fill="#203541" stroke="#ebf7f8"/><Path d="M6 4.5L12 8L6 11.5Z" fill="#fff"/>
      </Svg>}
  </View>;
  return <LocalIcon item={item} size={size} type={type}/>;
}

// Keep the desktop's Markdown and web artwork. Windows may have no eligible
// association for a type, or the phone may be reading an offline copy.
function LocalIcon({item,size,type}:{item:IconItem;size:number;type:string}){
  const props={width:size,height:size,viewBox:"0 0 32 32"};
  if(type==="youtube")return <Svg {...props} viewBox="0 0 24 24">
    <Path fill="#f00" d="M12 3.6c2.1 0 7.3.1 9 .6a3 3 0 0 1 2.2 2.2c.4 1.4.5 3.7.5 5.6s-.1 4.2-.5 5.6a3 3 0 0 1-2.2 2.2c-1.7.5-6.9.6-9 .6s-7.3-.1-9-.6a3 3 0 0 1-2.2-2.2C.4 16.2.3 13.9.3 12s.1-4.2.5-5.6A3 3 0 0 1 3 4.2c1.7-.5 6.9-.6 9-.6Z"/>
    <Path fill="#fff" d="M9.7 8.4v7.2l6.2-3.6Z"/>
  </Svg>;
  if(type==="website")return <Svg {...props} viewBox="0 0 24 24" stroke="#65acbd" strokeWidth="1.8" fill="none">
    <Circle cx="12" cy="12" r="10"/><Ellipse cx="12" cy="12" rx="4.5" ry="10"/><Path d="M2 12h20"/>
  </Svg>;
  if(/^(md|mdx|markdown)$/.test(type))return <Svg {...props}>
    <Rect x="1" y="6" width="30" height="20" rx="4" fill="#fafcfd" stroke="#8896a4"/>
    <Path d="M6 21V11h2.8l3 4 3-4h2.8v10h-2.9v-5.7l-2.9 3.8-2.9-3.8V21ZM21.6 11h3v5h3l-4.5 5.2-4.5-5.2h3Z" fill="#20262c"/>
  </Svg>;
  if(/^(docx?|rtf|odt|pptx?|odp|xlsx?|ods|csv|tsv)$/.test(type)){
    const slides=/^(pptx?|odp)$/.test(type), sheet=/^(xlsx?|ods|csv|tsv)$/.test(type);
    const color=slides?"#c74421":sheet?"#137644":"#1753ba";
    return <Svg {...props}>
      {slides?<><Circle cx="18" cy="16" r="13" fill="#df6041"/><Path d="M18 3A13 13 0 0 1 31 16H18Z" fill="#f8ad85"/>
        <Path d="M31 16A13 13 0 0 1 5 16Z" fill="#b73820"/></>:
        <><Rect x="9" y="2" width="21" height="28" rx="2.5" fill={sheet?"#0b5136":"#173b89"}/>
          <Path d="M9 4Q9 2 11 2H28Q30 2 30 4V11H9Z" fill={sheet?"#55c090":"#62a9fa"}/>
          <Path d="M9 11H30V21H9Z" fill={sheet?"#1f9962":"#3077d8"}/>
          {sheet?<Path d="M19 2V30M9 16H30" stroke="#fff" strokeOpacity=".28"/>:
            <Path d="M19 10H27M19 15H27M19 20H27" stroke="#fff" strokeWidth="1.5"/>}</>}
      <Rect x="1" y="8" width="17" height="17" rx="2" fill={color}/>
      <Path d={slides?"M7 21V12H10.6C15 12 15 17.5 10.6 17.5H7":sheet?"M6.5 12L12.5 21M6.5 21L12.5 12":"M4 12L6.6 21L9.5 13L12.4 21L15 12"}
        strokeWidth="2.1" stroke="#fff" strokeLinejoin="round" fill="none"/>
    </Svg>;
  }
  if(item.viewer==="video")return <Svg {...props}>
    <Rect x="1" y="4" width="30" height="24" rx="5" fill="#5e53b8"/>
    <Path d="M4 6.5H28M4 25.5H28" stroke="#cdc8ff" strokeWidth="2" strokeDasharray="4 3"/>
    <Path d="M12.5 10L22 16L12.5 22Z" fill="#fff"/>
  </Svg>;
  if(item.viewer==="audio")return <Svg {...props}>
    <Rect x="2" y="2" width="28" height="28" rx="7" fill="#e14967"/>
    <Path d="M11 22V10L23 7V19" fill="none" stroke="#fff" strokeWidth="2.5"/>
    <Ellipse cx="8.5" cy="22" rx="3.8" ry="3" fill="white"/><Ellipse cx="20.5" cy="19" rx="3.8" ry="3" fill="white"/>
  </Svg>;
  if(item.viewer==="image")return <Svg {...props}>
    <Rect x="1" y="3" width="30" height="26" rx="4" fill="#dcefff"/>
    <Rect x="3" y="5" width="26" height="22" rx="2" fill="#3d8dd1"/>
    <Circle cx="10" cy="11.5" r="3.5" fill="#ffdd72"/>
    <Path d="M3 24L12 15L16 19L23 12L29 18V26H3Z" fill="#144985"/>
  </Svg>;
  return <DocumentBadge item={item} size={size} type={type}/>;
}

const colors: Record<string, string> = {
  pdf: "#c9372c", spreadsheet: "#1d7a46", document: "#2b63b8", presentation: "#b8481f",
  audio: "#7a4bc2", video: "#7a4bc2", image: "#0f7a86",
};
function DocumentBadge({item,size,type}:{item:IconItem;size:number;type:string}) {
  if (item.kind === "folder") return <Svg width={size} height={size} viewBox="0 0 32 32">
    <Path d="M1.5 7Q1.5 4.5 4 4.5H12L15 7.5H28Q30.5 7.5 30.5 10V24Q30.5 27 28 27H4Q1.5 27 1.5 24Z" fill="#d9982c" />
    <Rect x="3" y="9" width="26" height="12" rx="1" fill="#fff8dd" />
    <Path d="M1.5 13.5Q1.5 11.5 3.5 11.5H13L16 9.5H28.5Q30.5 9.5 30.5 11.5V24Q30.5 27 28 27H4Q1.5 27 1.5 24Z" fill="#f5c756" />
  </Svg>;
  const label = /^[a-z0-9]{1,5}$/i.test(type) ? type.toUpperCase() : undefined;
  const factor = size / 32;
  return <View style={{ width: size, height: size }} accessible={false}>
    <Svg width={size} height={size} viewBox="0 0 32 32">
      <Path d="M6.5 1.5H19l8.5 8.5v18.5a2 2 0 0 1-2 2h-19a2 2 0 0 1-2-2v-25a2 2 0 0 1 2-2Z" fill="#fafcfd" stroke="#8896a4" strokeLinejoin="round" />
      <Path d="M19 2v6a2 2 0 0 0 2 2h6" fill="#dce5ed" stroke="#8896a4" strokeLinejoin="round" />
      {label ? <Rect x="2" y="13" width="28" height="13" rx={2.5} fill={colors[type] ?? colors[item.viewer] ?? "#56636e"} /> : null}
    </Svg>
    {label ? <Text allowFontScaling={false} style={{ position: "absolute", left: 0, top: factor * 13, width: size,
      textAlign: "center", fontFamily: semibold, color: "#fff", fontSize: factor * (label.length > 3 ? label.length === 5 ? 8 : 9 : 11),
      includeFontPadding: false, lineHeight: factor * 13 }}>{label}</Text> :
      <View style={{ position: "absolute", left: 5.5 * factor, top: 8.5 * factor }}><Mark size={21 * factor} color="#000" /></View>}
  </View>;
}
