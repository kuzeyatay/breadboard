import { attachStream, type StreamInfo } from "../src/lib/streaming";

const host=window as Window & {
  ReactNativeWebView:{postMessage:(message:string)=>void};
  begin?:(info:StreamInfo)=>void;
  append?:(id:number,part:string,last:boolean)=>void;
  interrupt?:()=>void;
};
const send=(type:string,data={})=>host.ReactNativeWebView.postMessage(JSON.stringify({type,...data}));
let player:HTMLMediaElement,sequence=0;
let current:{id:number;chunks:string[];finish:(value:Uint8Array)=>void}|undefined;
host.append=(id,text,last)=>{
  if(!current || id!==current.id)return;
  current.chunks.push(text);
  if(!last)return;
  const raw=atob(current.chunks.join(""));
  const bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  current.finish(bytes); current=undefined;
};
host.interrupt=()=>player?.pause();
host.begin=info=>{
  if(player)return;
  player=document.createElement(info.video?"video":"audio");
  player.controls=true;
  player.setAttribute("playsinline","");
  player.setAttribute("aria-label",info.video?"Play video":"Play recording");
  document.body.append(player);
  try{
    const stop=attachStream(player,info,(index,signal)=>new Promise<Uint8Array>((resolve,reject)=>{
      const id=++sequence;
      current={id,chunks:[],finish:resolve};
      signal.addEventListener("abort",()=>{
        if(current?.id===id){current=undefined;send("cancel",{id});}
        reject(new Error("Stopped"));
      },{once:true});
      send("part",{index,id});
    }),()=>send("failure"));
    window.addEventListener("pagehide",stop,{once:true});
  }catch{send("failure");}
};
send("ready");
