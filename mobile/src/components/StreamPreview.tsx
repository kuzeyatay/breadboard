import { useEvent, useEventListener } from "expo";
import { useVideoPlayer, VideoView } from "expo-video";
import { useCallback, useEffect, useRef, useState } from "react";
import { Modal, Platform, Pressable, View } from "react-native";
import { AudioLines, Maximize, Minimize, Pause, Play, RotateCcw, RotateCw } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSession, useScreenFocus } from "../lib/session";
import { useAppForeground } from "../lib/appState";
import { temporaryPlayback } from "../lib/platform";
import { playableClip } from "../lib/media-clip";
import { dark, useTheme } from "../lib/theme";
import { Label, Press } from "./ui/controls";
import { BrowserStream } from "./BrowserStream";
import type { StreamProps } from "./MediaProps";

type ClipFile=Awaited<ReturnType<typeof temporaryPlayback>>;
function discard(file?:ClipFile) {
  try{if(file?.exists)file.delete();}catch{ /* The cache is also swept at launch and disconnect. */ }
}

// Keep a pair of native players. The player for the next part can open its
// local MP4 while the current part is playing. Neither sees the pairing URL.
function useClip(query:string,index:number,video:boolean){
  const {client}=useSession();
  const player=useVideoPlayer(null,p=>{
    p.timeUpdateEventInterval=.2;
    if(Platform.OS==="ios")p.allowsExternalPlayback=false;
  });
  const {status}=useEvent(player,"statusChange",{status:player.status});
  const [loaded,setLoaded]=useState(-1);
  const [failed,setFailed]=useState(-1);
  const previous=useRef(Promise.resolve());
  useEffect(()=>{
    setLoaded(-1);setFailed(-1);
    if(index<0)return;
    const abort=new AbortController();
    const {signal}=abort;
    let file:ClipFile|undefined;
    async function prepare(){
      const bytes=await client.mediaPart(query,index,signal).catch(async error=>{
        if(signal.aborted)throw error;
        await new Promise(resolve=>setTimeout(resolve,850));
        if(signal.aborted)throw error;
        return client.mediaPart(query,index,signal);
      });
      if(signal.aborted)return;
      const prepared=playableClip(bytes);
      file=await temporaryPlayback(video?"clip.mp4":"clip.m4a",prepared);
      if(signal.aborted){discard(file);return;}
      const uri=file.uri;
      // A late completion from a seek must not replace the current source.
      const load=previous.current.then(async()=>{
        if(!signal.aborted)await player.replaceAsync({uri,contentType:"progressive",useCaching:false});
      });
      previous.current=load.catch(()=>{});
      await load;
      if(!signal.aborted)setLoaded(index);
    }
    void prepare().catch(()=>{if(!signal.aborted)setFailed(index);});
    return ()=>{
      abort.abort();
      try{player.pause();}catch{ /* Native player already detached. */ }
      discard(file);
    };
  },[client,query,index,video,player]);
  return {player,ready:loaded===index && index>=0 && status==="readyToPlay",
    failed:index>=0 && (failed===index || (loaded===index && status==="error"))};
}

function time(raw:number){
  const t=Math.max(0,Math.floor(raw));
  const hrs=Math.floor(t/3600);
  return (hrs?hrs+":":"")+String(Math.floor(t/60)%60).padStart(hrs?2:1,"0")+":"+String(t%60).padStart(2,"0");
}

function NativeStream({info,query,title,onError}:StreamProps){
  const t=useTheme();
  const insets=useSafeAreaInsets();
  const focused=useScreenFocus(),foreground=useAppForeground();
  const [target,jump]=useState({index:0,offset:0});
  const {index,offset}=target;
  const [position,move]=useState(0);
  const [playing,play]=useState(false);
  const [started,preload]=useState(false);
  const [full,expand]=useState(false);
  const [width,measure]=useState(1);
  const [drag,preview]=useState<number>();
  const next=started && focused && foreground && index+1<info.parts?index+1:-1;
  const even=useClip(query,index%2?next:index,info.video);
  const odd=useClip(query,index%2?index:next,info.video);
  const {player,ready,failed}=index%2?odd:even;
  const pending=useRef(true);
  const end=position>=info.seconds;
  const seek=(raw:number)=>{
    const at=Math.min(Math.max(raw,0),Math.max(0,info.seconds-.05));
    pending.current=true;
    move(at);
    jump({index:Math.min(info.parts-1,Math.floor(at/info.step)),offset:at%info.step});
  };
  const toggle=()=>{
    if(end)seek(0);
    preload(true);
    play(end || !playing);
  };
  useEffect(()=>{
    if(!focused || !foreground)play(false);
  },[focused,foreground]);
  useEffect(()=>{
    if(failed){onError();return;}
    if(ready)return;
    const timeout=setTimeout(onError,98000);
    return ()=>clearTimeout(timeout);
  },[ready,failed,index,onError]);
  useEffect(()=>{
    if(!ready)return;
    if(pending.current){
      pending.current=false;
      if(offset || player.currentTime>.05)player.currentTime=offset;
    }
    if(playing && focused && foreground)player.play();
    else player.pause();
  },[player,playing,ready,focused,foreground,target]);
  useEventListener(player,"timeUpdate",({currentTime})=>{
    if(!ready || pending.current || !playing || !Number.isFinite(currentTime))return;
    move(Math.min(info.seconds,index*info.step+Math.min(info.step,currentTime)));
  });
  useEventListener(player,"playToEnd",()=>{
    if(!ready || pending.current || !playing)return;
    if(index+1>=info.parts){
      play(false);
      move(info.seconds);
    }else{
      pending.current=true;
      move((index+1)*info.step);
      jump({index:index+1,offset:0});
    }
  });
  const at=drag??position;
  const thumb=Math.max(0,Math.min(1,at/info.seconds));
  const fromX=(x:number)=>Math.max(0,Math.min(1,x/width))*info.seconds;
  const palette=full?dark:t;
  const playerUI=<View style={{flex:1,backgroundColor:full?"#000":t.page,
    paddingTop:full?insets.top:0,paddingBottom:full?insets.bottom:0,paddingHorizontal:full?Math.max(insets.left,insets.right):0}}>
    {info.video?<View style={{flex:1,justifyContent:"center",backgroundColor:"#000"}}>
      <VideoView player={player} style={{flex:1}} nativeControls={false} contentFit="contain"
        allowsPictureInPicture={false} allowsVideoFrameAnalysis={false} fullscreenOptions={{enable:false}}/>
    </View>:<View style={{flex:1,alignItems:"center",justifyContent:"center",padding:24,gap:24}}>
      <AudioLines size={76} color={t.accent} strokeWidth={1.2}/>
      <Label numberOfLines={3} size={20} bold style={{textAlign:"center"}}>{title}</Label>
    </View>}
    <View style={{paddingHorizontal:20,paddingBottom:6}}>
      <View accessibilityRole="adjustable" accessibilityLabel="Playback position"
        accessibilityValue={{min:0,max:Math.ceil(info.seconds),now:Math.floor(at),text:time(at)+" of "+time(info.seconds)}}
        accessibilityActions={[{name:"increment"},{name:"decrement"}]}
        onAccessibilityAction={event=>seek(position+(event.nativeEvent.actionName==="increment"?10:-10))}
        onLayout={event=>measure(Math.max(1,event.nativeEvent.layout.width))}
        onStartShouldSetResponder={()=>true} onResponderGrant={event=>preview(fromX(event.nativeEvent.locationX))}
        onResponderMove={event=>preview(fromX(event.nativeEvent.locationX))}
        onResponderRelease={event=>{preview(undefined);seek(fromX(event.nativeEvent.locationX));}}
        onResponderTerminate={()=>preview(undefined)} style={{justifyContent:"center",height:44}}>
        <View pointerEvents="none" style={{height:4,borderRadius:2,backgroundColor:palette.strong}}>
          <View style={{width:`${thumb*100}%`,height:4,borderRadius:2,backgroundColor:palette.accent}}/>
          <View style={{position:"absolute",left:`${thumb*100}%`,top:-5,marginLeft:-7,
            width:14,height:14,borderRadius:7,backgroundColor:palette.accent}}/>
        </View>
      </View>
      <View style={{flexDirection:"row",alignItems:"center",justifyContent:"space-between",marginTop:-6}}>
        <Label size={13} style={{fontVariant:["tabular-nums"],color:palette.dim}}>{time(at)}</Label>
        {!ready && <Label size={13} style={{color:palette.dim}}>Buffering…</Label>}
        <Label size={13} style={{fontVariant:["tabular-nums"],color:palette.dim}}>{time(info.seconds)}</Label>
      </View>
      <View style={{flexDirection:"row",alignItems:"center",justifyContent:"center",gap:14,paddingTop:5}}>
        <Press label="Back 10 seconds" onPress={()=>seek(position-10)} style={{width:52,height:52,alignItems:"center",justifyContent:"center"}}>
          <RotateCcw size={23} color={palette.ink} strokeWidth={1.7}/><Label size={10} bold style={{color:palette.dim}}>10</Label>
        </Press>
        <Press label={end?"Replay":playing?"Pause":"Play"} onPress={toggle}
          style={{height:54,width:54,borderRadius:27,backgroundColor:palette.heading,alignItems:"center",justifyContent:"center"}}>
          {playing && !end?<Pause size={21} color={palette.page} fill={palette.page}/>:
            <Play size={21} color={palette.page} fill={palette.page} style={{marginLeft:3}}/>}
        </Press>
        <Press label="Forward 10 seconds" onPress={()=>seek(position+10)} style={{width:52,height:52,alignItems:"center",justifyContent:"center"}}>
          <RotateCw size={23} color={palette.ink} strokeWidth={1.7}/><Label size={10} bold style={{color:palette.dim}}>10</Label>
        </Press>
        {info.video && <Pressable accessibilityRole="button" accessibilityLabel={full?"Exit full screen":"Full screen"} onPress={()=>expand(!full)}
          style={{position:"absolute",right:-8,width:44,height:44,justifyContent:"center",alignItems:"center"}}>
          {full?<Minimize size={20} color={palette.ink}/>:<Maximize size={20} color={palette.ink}/>}
        </Pressable>}
      </View>
    </View>
  </View>;
  return full?<Modal onRequestClose={()=>expand(false)} supportedOrientations={["portrait","landscape"]} animationType="fade">{playerUI}</Modal>:playerUI;
}

export function StreamPreview(props:StreamProps){
  const [fallback,setFallback]=useState(false);
  const recover=useCallback(()=>setFallback(true),[]);
  return fallback?<BrowserStream {...props}/>:<NativeStream {...props} onError={recover}/>;
}
