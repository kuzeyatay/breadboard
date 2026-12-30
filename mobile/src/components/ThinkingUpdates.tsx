import { memo, useEffect, useState } from "react";
import { Animated, Easing, Platform, View, useWindowDimensions } from "react-native";
import { useAppForeground, useReduceMotionEnabled } from "../lib/appState";
import { useTheme } from "../lib/theme";
import { Markdown } from "./Markdown";

// One continuous rail across variable-height Markdown rows. Centre each marker
// on the first line even when the phone uses larger accessibility text.
function Marker({ live }: { live: boolean }) {
  const t=useTheme();
  const reduced=useReduceMotionEnabled(), foreground=useAppForeground();
  const [opacity]=useState(()=>new Animated.Value(1));
  useEffect(()=>{
    if (!live || reduced || !foreground) return;
    const fade=(toValue:number)=>Animated.timing(opacity,{toValue,duration:920,
      easing:Easing.inOut(Easing.sin),useNativeDriver:Platform.OS!=="web",isInteraction:false});
    const animation=Animated.loop(Animated.sequence([fade(.4),fade(1)]));
    animation.start();
    return ()=>{ animation.stop(); opacity.setValue(1); };
  },[live,reduced,foreground,opacity]);
  return <Animated.View testID="progress-dot" style={{width:9,height:9,borderRadius:5,backgroundColor:t.accent,opacity}}/>;
}

export const ThinkingUpdates=memo(function ThinkingUpdates({updates,active,navigate}:{
  updates:string[]; active:boolean; navigate?:(href:string)=>void;
}){
  const t=useTheme();
  const {fontScale}=useWindowDimensions();
  const inset=Math.max(0,Math.round(12.5*fontScale-4.5));
  return <View testID="thinking-updates" accessibilityLabel="Thinking updates" style={{gap:12,marginTop:3,marginBottom:15}}>
    {updates.length>1 && <View pointerEvents="none" testID="progress-rail"
      style={{position:"absolute",left:4,top:inset+4,bottom:12,width:1,backgroundColor:t.line}}/>}
    {updates.map((text,index)=><View key={index} style={{flexDirection:"row",gap:12,alignItems:"flex-start"}}>
      <View style={{paddingTop:inset}}><Marker live={active && index===updates.length-1}/></View>
      <View style={{flex:1,minWidth:0}}><Markdown text={text} navigate={navigate} chat progress/></View>
    </View>)}
  </View>;
});
