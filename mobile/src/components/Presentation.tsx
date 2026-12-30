import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Animated, Easing, Keyboard, Platform, Pressable, StyleSheet, View, useWindowDimensions, type StyleProp, type ViewStyle,
} from "react-native";
import { useReduceMotionEnabled } from "../lib/appState";
import { useTheme } from "../lib/theme";

export type Origin = {x:number; y:number; width:number; height:number};
export function fromTouch(x:number,y:number):Origin {
  return {x:x-22,y:y-22,width:44,height:44};
}

// A native Pressable supplies the source rect for both halves of the zoom.
// Measure before the keyboard moves the source or a text selection disappears.
export function OriginButton({label,children,style,onPress,disabled,selected}:{
  label:string;children:ReactNode;style?:StyleProp<ViewStyle>;disabled?:boolean;selected?:boolean;
  onPress:(origin:Origin)=>void;
}){
  const view=useRef<React.ComponentRef<typeof View>>(null);
  return <Pressable ref={view} collapsable={false} accessibilityRole="button" accessibilityLabel={label}
    disabled={disabled} accessibilityState={{selected,disabled}} onPress={e=>{
      const {pageX,pageY}=e.nativeEvent;
      const fallback=fromTouch(pageX,pageY);
      if(!view.current)return onPress(fallback);
      view.current.measureInWindow((x,y,width,height)=>{
        onPress(width>0 && height>0 && [x,y,width,height].every(Number.isFinite)?{x,y,width,height}:fallback);
      });
    }} style={({pressed})=>[style,disabled && {opacity:.42},pressed && {opacity:.68}]}>{children}</Pressable>;
}

const native=Platform.OS!=="web";
const fraction=Array.from({length:51},(_,i)=>i/50);
// Material shared-container transition. The mask scales, while an inverse
// transform keeps the actual text, glass and composer at reading size.
function morph(progress:Animated.Value,width:number,height:number,origin?:Origin) {
  const bounds=origin && Number.isFinite(origin.x+origin.y) ? origin :
    {x:width-64,y:height-82,width:48,height:48};
  const dx=Math.min(width,Math.max(0,bounds.x+bounds.width/2))-width/2;
  const dy=Math.min(height,Math.max(0,bounds.y+bounds.height/2))-height/2;
  const sx=Math.max(1,Math.min(bounds.width,width))/width;
  const sy=Math.max(1,Math.min(bounds.height,height))/height;
  const line=(a:number,b:number)=>progress.interpolate({inputRange:[0,1],outputRange:[a,b]});
  const inverse=(s:number)=>progress.interpolate({inputRange:fraction,outputRange:fraction.map(p=>1/(s+(1-s)*p))});
  const mask={
    borderRadius:progress.interpolate({inputRange:[0,.4,.88,1],outputRange:[Math.min(width,height)/2,62,30,0]}),
    transform:[{translateX:line(dx,0)},{translateY:line(dy,0)},{scaleX:line(sx,1)},{scaleY:line(sy,1)}]
  };
  const content={
    opacity:progress.interpolate({inputRange:[0,.33,.94,1],outputRange:[0,0,1,1]}),
    transform:[{scaleX:inverse(sx)},{scaleY:inverse(sy)}]
  };
  return {mask,content};
}
export function Presentation({origin,finish,closing,children,background}:{
  origin?:Origin;finish:()=>void;closing:boolean;background?:string;
  children:(close:()=>void,shown:boolean)=>ReactNode;
}) {
  const t=useTheme();
  const dim=useWindowDimensions();
  const [layout,measure]=useState({width:dim.width,height:dim.height});
  const reduced=useReduceMotionEnabled();
  const [leaving,leave]=useState(false);
  const [shown,show]=useState(false);
  const value=useRef(new Animated.Value(reduced?1:0)).current;
  const finishRef=useRef(finish);
  finishRef.current=finish;
  const exit=useCallback(()=>{Keyboard.dismiss();leave(true);},[]);
  const leavingNow=leaving||closing;
  useEffect(()=>{
    if(reduced) {
      value.setValue(leavingNow?0:1);
      if(leavingNow)finishRef.current();else show(true);
      return;
    }
    const run=Animated.timing(value,{
      toValue:leavingNow?0:1,duration:leavingNow?260:410,
      easing:leavingNow?Easing.bezier(.34,0,.24,1):Easing.bezier(.2,0,0,1),
      isInteraction:false,useNativeDriver:native,
    });
    run.start(({finished})=>{
      if(!finished)return;
      if(leavingNow)finishRef.current(); else show(true);
    });
    return ()=>run.stop();
  },[leavingNow,reduced,value]);
  const motion=useMemo(()=>morph(value,layout.width,layout.height,origin),[value,layout,origin]);
  return <View style={StyleSheet.absoluteFill} onLayout={({nativeEvent:{layout:next}})=>{
    if(next.width>0&&next.height>0)measure(old=>old.width===next.width&&old.height===next.height?old:{width:next.width,height:next.height});
  }}>
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill,{backgroundColor:"#0007",opacity:value}]}/>
    <Animated.View testID="presentation-mask" accessibilityViewIsModal pointerEvents={leavingNow?"none":"auto"}
      style={[StyleSheet.absoluteFill,{backgroundColor:background??t.page,overflow:"hidden",borderCurve:"continuous"},motion.mask]}>
      <Animated.View style={[StyleSheet.absoluteFill,motion.content]}>
        {children(exit,shown && !leavingNow)}
      </Animated.View>
    </Animated.View>
  </View>;
}
