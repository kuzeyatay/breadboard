import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { Animated, Easing, Platform, StyleSheet, View, useWindowDimensions } from "react-native";
import Svg, { Defs, Ellipse, RadialGradient, Rect, Stop } from "react-native-svg";
import { useAppForeground, useReduceMotionEnabled } from "../lib/appState";
import { useScreenFocus } from "../lib/session";
import { RANDOM_AMBIENT_PERIOD_MS as period, randomAmbientPalette } from "../lib/random-ambient-palette";
import { dark, useTheme } from "../lib/theme";

const native=Platform.OS!=="web";
const ease=Easing.bezier(.42,0,.58,1);
const shade=Easing.bezier(.77,0,.175,1);
const blend=period*.6;
const fractions=Array.from({length:41},(_,i)=>i/40);
const pulse=fractions.map(t=>shade(1-Math.abs(2*t-1)));
const shifted=fractions.map(t=>shade(1-Math.abs(2*((t+.25)%1)-1)));

// Match the two desktop browser-start-page orbits. The elliptical paths
// never change. Only their cached layers rotate on the native compositor.
function useLoop(duration:number,active:boolean){
  const progress=useRef(new Animated.Value(0)).current;
  useEffect(()=>{
    if(!active){progress.setValue(0);return;}
    const run=Animated.loop(Animated.timing(progress,{toValue:1,duration,easing:Easing.linear,
      useNativeDriver:native,isInteraction:false}));
    run.start();
    return ()=>run.stop();
  },[duration,active,progress]);
  return progress;
}
const Orbits=memo(function Orbits({active,night}:{active:boolean;night:boolean}){
  const {width,height}=useWindowDimensions();
  const a=useLoop(33840,active);
  const b=useLoop(25380,active);
  const radius=Math.min(width*.55,height*.42,380);
  const top=Math.min(height*.31,335);
  const layers=useMemo(()=>[
    {angle:a.interpolate({inputRange:[0,1],outputRange:["-8deg","352deg"]}),
      alpha:a.interpolate({inputRange:fractions,outputRange:pulse.map(x=>.66+.34*x)})},
    {angle:b.interpolate({inputRange:[0,1],outputRange:["15deg","-345deg"]}),
      alpha:a.interpolate({inputRange:fractions,outputRange:shifted.map(x=>.58+.34*x)})},
  ],[a,b]);
  return <>{layers.map(({angle,alpha},i)=>{
    const w=radius*(i?1.68:2)+4,h=(w-4)/(i?1.4:1.7)+4;
    return <Animated.View key={i} testID={"terminal-orbit-"+i} renderToHardwareTextureAndroid shouldRasterizeIOS
      style={{position:"absolute",top:top-h/2+(i?18:-8),left:width/2-w/2+(i?12:-12),width:w,height:h,
        opacity:alpha,transform:[{rotate:angle}]}}>
      <Svg width={w} height={h}>
        <Ellipse cx={w/2} cy={h/2} rx={w/2-2} ry={h/2-2} fill="none"
          stroke={night?(i?"#f2e5ca":"#d7efdf"):(i?"#664627":"#174137")} strokeWidth={1} opacity={i?.19:.21}/>
      </Svg>
    </Animated.View>;
  })}</>;
});

// Static, low-resolution light fields are enlarged once. This avoids drawing
// six oversized gradients through the glass cards and blending them every frame.
const pools=[[22,27,62,51],[95,41,68,55],[40,94,61,72]];
const Scene=memo(function Scene({cycle,night}:{cycle:number;night:boolean}){
  const id="palette"+useId().replace(/\W/g,"");
  const colors=randomAmbientPalette(cycle).map(c=>c.replace(/ /g,", "));
  const base=night?"#0c1212":"#f3f3ec";
  const wash=night?"#050809":"#fffdf8";
  return <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
    <Defs>
      {colors.map((color,i)=>{
        const [x,y,rx,ry]=pools[i];
        return <RadialGradient key={i} id={id+i} cx={x+"%"} cy={y+"%"} rx={rx+"%"} ry={ry+"%"}>
          <Stop offset={0} stopColor={color} stopOpacity={night?.92:.71}/>
          <Stop offset={.25} stopColor={color} stopOpacity={night?.82:.62}/>
          <Stop offset={1} stopColor={color} stopOpacity={0}/>
        </RadialGradient>;
      })}
      <RadialGradient id={id+"wash"} cx="50%" cy="32%" rx="60%" ry="64%">
        <Stop offset={0} stopColor={wash} stopOpacity={night?.53:.59}/>
        <Stop offset={1} stopColor={wash} stopOpacity={night?.09:.18}/>
      </RadialGradient>
    </Defs>
    <Rect width={100} height={100} fill={base}/>
    {[0,1,2,"wash"].map(i=><Rect key={i} width={100} height={100} fill={"url(#"+id+i+")"}/>)}
  </Svg>;
});

const Ambient=memo(function Ambient({active,night,reduced}:{active:boolean;night:boolean;reduced:boolean}){
  const {width,height}=useWindowDimensions();
  const [cycle,setCycle]=useState(()=>Math.floor(Date.now()/period));
  const fade=useRef(new Animated.Value(cycle%2?0:1)).current;
  const drift=useLoop(38000,active);
  const movement=useMemo(()=>[
    {translateX:drift.interpolate({inputRange:fractions,outputRange:pulse.map(n=>(n-.5)*width*.20)})},
    {translateY:drift.interpolate({inputRange:fractions,outputRange:shifted.map(n=>(n-.5)*height*.16)})},
    {scale:drift.interpolate({inputRange:fractions,outputRange:pulse.map(n=>1.23+.08*n)})},
  ],[drift,width,height]);
  useEffect(()=>{
    if(!active)return;
    // Each cycle replaces only the *invisible* buffer. Resetting opacity
    // after swapping both colors made a single bright frame on every change.
    let timer:ReturnType<typeof setTimeout>;
    let run:Animated.CompositeAnimation|undefined;
    let initial=true;
    function tick(){
      const now=Date.now(),next=Math.floor(now/period),elapsed=now%period;
      const goal=next%2;
      const position=Math.min(1,elapsed/blend);
      const origin=initial?ease(position):0;
      setCycle(next);
      if(initial)fade.setValue(goal?origin:1-origin);
      initial=false;
      if(position<1){
        run=Animated.timing(fade,{toValue:goal,duration:blend-elapsed,useNativeDriver:native,isInteraction:false,
          easing:origin===0?ease:v=>(ease(position+(1-position)*v)-origin)/Math.max(1e-7,1-origin)});
        run.start();
      }else fade.setValue(goal);
      timer=setTimeout(tick,period-elapsed+5);
    }
    tick();
    return ()=>{clearTimeout(timer);run?.stop();};
  },[active,fade]);
  const factor=native?4:1;
  const base=reduced?0:cycle;
  return <Animated.View style={[StyleSheet.absoluteFill,{transform:movement}]}>
    <View style={{width:width/factor,height:height/factor,position:"absolute",top:(height-height/factor)/2,
      left:(width-width/factor)/2,transform:[{scale:factor}]}}>
      {[0,1].map(i=><Animated.View key={i} testID={"terminal-color-"+i} renderToHardwareTextureAndroid shouldRasterizeIOS
        style={[StyleSheet.absoluteFill,{opacity:i?(reduced?0:fade):1}]}>
        <Scene night={night} cycle={base-(base%2===i?0:1)}/>
      </Animated.View>)}
    </View>
  </Animated.View>;
});

export const TerminalBackdrop=memo(function TerminalBackdrop(){
  const night=useTheme()===dark;
  const focused=useScreenFocus();
  const foreground=useAppForeground();
  const reduced=useReduceMotionEnabled();
  const active=focused && foreground && !reduced;
  return <View pointerEvents="none" aria-hidden style={[StyleSheet.absoluteFill,{overflow:"hidden",backgroundColor:night?"#101614":"#f3f3ec"}]}>
    <Ambient night={night} active={active} reduced={reduced}/>
    <Orbits active={active} night={night}/>
  </View>;
});
