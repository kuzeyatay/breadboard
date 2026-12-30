import { memo, useEffect, useId, useRef } from "react";
import { Animated, Easing, Platform } from "react-native";
import Svg, { Defs, Ellipse, LinearGradient, Path, RadialGradient, Rect, Stop } from "react-native-svg";
import { botShapes } from "../lib/bot-shapes";
import type { BotAvatarConfig } from "../lib/bot-model";
import { useAppForeground, useReduceMotionEnabled } from "../lib/appState";
import { useScreenFocus } from "../lib/session";

function tint(color:string, amount:number) {
  return "#"+[1,3,5].map(i=>{
    const c = parseInt(color.slice(i,i+2),16);
    return Math.round(c+(amount>0?255-c:c)*amount).toString(16).padStart(2,"0");
  }).join("");
}

// Desktop draws a 100-unit silhouette in canvas. Reuse its exact body, extra
// pieces and face anchors in SVG, without running a WebView for every chat.
export const BotAvatar = memo(function BotAvatar({avatar,size=44,state="default"}:{
  avatar:BotAvatarConfig; size?:number; state?:"working"|"sleeping"|"default";
}){
  const id="bot"+useId().replace(/[^a-z0-9]/gi,"");
  const body=botShapes[avatar.shape] ?? botShapes.clover;
  const {x,y,scale:k}=body;
  const color=/^#[0-9a-f]{6}$/i.test(avatar.color)?avatar.color:"#48b9ef";
  const dark=[1,3,5].reduce((n,i,j)=>n+[.2126,.7152,.0722][j]*parseInt(color.slice(i,i+2),16),0)<98;
  const ink=dark?"#faf8f3":"#14171a";
  const active=useScreenFocus(), foreground=useAppForeground(), reduce=useReduceMotionEnabled();
  const motion=useRef(new Animated.Value(0)).current;
  const animate=active && foreground && !reduce && state==="working";
  useEffect(()=>{
    if(!animate){motion.setValue(0);return;}
    const move=(toValue:number)=>Animated.timing(motion,{toValue,duration:520,easing:Easing.inOut(Easing.sin),
      useNativeDriver:Platform.OS!=="web",isInteraction:false});
    const loop=Animated.loop(Animated.sequence([move(1),move(0)]));
    loop.start();
    return ()=>loop.stop();
  },[animate,motion]);
  return <Animated.View testID={"bot-avatar-"+avatar.shape} accessible={false} pointerEvents="none"
    style={{width:size,height:size,alignSelf:"center",transform:animate?[{translateY:motion.interpolate({inputRange:[0,1],outputRange:[0,-size*.08]})}]:undefined}}>
    <Svg width={size} height={size} viewBox="-3 -3 106 106">
      <Defs>
        <RadialGradient id={id} cx="39%" cy="30%" r="72%">
          <Stop offset="0%" stopColor={tint(color,.26)}/><Stop offset="56%" stopColor={color}/>
          <Stop offset="89%" stopColor={tint(color,-.22)}/><Stop offset="100%" stopColor={tint(color,-.08)}/>
        </RadialGradient>
        <LinearGradient id={id+"rim"} x1="0%" x2="32%" y1="0%" y2="100%">
          <Stop offset="0%" stopColor={tint(color,.75)}/><Stop offset="52%" stopColor={color}/>
          <Stop offset="100%" stopColor={tint(color,-.25)}/>
        </LinearGradient>
      </Defs>
      {!!body.parts && <Path d={body.parts} fill={tint(color,-.18)}/>}
      <Path d={body.d} fill={"url(#"+id+")"} stroke={"url(#"+id+"rim)"} strokeWidth={2}/>
      {[-12.5,12.5].map(dx=>state==="sleeping" ?
        <Rect key={dx} x={x+(dx-6)*k} y={y+2*k} width={12*k} height={4*k} rx={2*k} fill={ink}/> :
        <Ellipse key={dx} cx={x+dx*k} cy={y+(avatar.face==="mouth"?-4:0)*k} rx={6.2*k} ry={8.2*k} fill={ink}/>)}
      {avatar.face==="mouth" && (state==="sleeping" ? <Ellipse cx={x} cy={y+10*k} rx={3*k} ry={3*k} fill={ink}/> :
        <Path d={`M${x-7*k} ${y+8*k}q${7*k} ${6*k} ${14*k} 0`+(state==="working"?`q${-7*k} ${19*k} ${-14*k} 0Z`:"")}
          stroke={ink} strokeWidth={3.5*k} strokeLinecap="round" fill={state==="working"?ink:"none"}/>)}
    </Svg>
  </Animated.View>;
});
