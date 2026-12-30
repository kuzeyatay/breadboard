import { useEffect, useRef } from "react";
import { useSession, useScreenFocus } from "../lib/session";
import { attachStream } from "../lib/streaming";
import { useAppForeground } from "../lib/appState";
import type { StreamProps } from "./MediaProps";

export function StreamPreview({info,query,title,onError}:StreamProps){
  const {client}=useSession();
  const ref=useRef<HTMLVideoElement>(null);
  const foreground=useAppForeground();
  const focused=useScreenFocus();
  useEffect(()=>{
    if(!ref.current)return;
    try{return attachStream(ref.current,info,(index,signal)=>client.mediaPart(query,index,signal),onError);}
    catch{onError();}
  },[info,client,query,onError]);
  useEffect(()=>{if(!foreground || !focused)ref.current?.pause();},[foreground,focused]);
  return <div style={{display:"flex",flex:1,minHeight:0,background:info.video?"black":"transparent",alignItems:"center",justifyContent:"center"}}>
    <video ref={ref} aria-label={title} playsInline controls preload="metadata" style={{width:info.video?"100%":"90%",
      height:info.video?"100%":65,objectFit:"contain"}}/>
  </div>;
}
