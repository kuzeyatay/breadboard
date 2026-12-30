import { useEffect, useRef } from "react";
import { WebView } from "react-native-webview";
import { useSession, useScreenFocus } from "../lib/session";
import { useAppForeground } from "../lib/appState";
import type { StreamProps } from "./MediaProps";

export function BrowserStream({info,query,title,onError}:StreamProps){
  const {client}=useSession();
  const web=useRef<WebView<unknown>>(null);
  const request=useRef<{id:number;controller:AbortController}|undefined>(undefined);
  const source=useRef({html:require("../../generated/stream-player.js") as string}).current;
  const foreground=useAppForeground();
  const focused=useScreenFocus();
  useEffect(()=>()=>{request.current?.controller.abort();},[]);
  useEffect(()=>{
    if(!foreground || !focused)web.current?.injectJavaScript("window.interrupt?.();true;");
  },[foreground,focused]);

  async function load(index:number,id:number){
    if(!Number.isSafeInteger(id) || !Number.isSafeInteger(index) || index<0 || index>=info.parts)return;
    request.current?.controller.abort();
    const controller=new AbortController();
    request.current={id,controller};
    try{
      const data=await client.mediaPart(query,index,controller.signal);
      for(let i=0;i<data.byteLength;i+=24576){
        if(controller.signal.aborted)return;
        const text=btoa(String.fromCharCode(...data.subarray(i,i+24576)));
        web.current?.injectJavaScript("window.append("+id+",'"+text+"',"+(i+24576>=data.byteLength)+");true;");
        if(i%196608===172032)await new Promise(resolve=>setTimeout(resolve,0));
      }
    }catch{if(!controller.signal.aborted)onError();}
  }
  return <WebView<unknown> ref={web} source={source} accessibilityLabel={title}
    incognito originWhitelist={["*"]} allowFileAccess={false} allowUniversalAccessFromFileURLs={false}
    allowFileAccessFromFileURLs={false} mediaCapturePermissionGrantType="deny" javaScriptCanOpenWindowsAutomatically={false}
    allowsInlineMediaPlayback allowsFullscreenVideo mediaPlaybackRequiresUserAction
    automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never" scrollEnabled={false}
    onShouldStartLoadWithRequest={event=>event.url==="about:blank"}
    style={{flex:1,backgroundColor:info.video?"#000":"transparent"}} onError={onError}
    onMessage={({nativeEvent})=>{
      try{
        const {type,index,id}=JSON.parse(nativeEvent.data);
        if(type==="ready")web.current?.injectJavaScript("window.begin("+JSON.stringify(info)+");true;");
        if(type==="failure")onError();
        if(type==="cancel" && id===request.current?.id)request.current?.controller.abort();
        if(type==="part")void load(index,id);
      }catch{onError();}
    }}/>;
}
