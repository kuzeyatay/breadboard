// This module also runs inside the isolated native player. It sees only
// decoded media bytes and timing. It has no account, host, file URL or key.
export type StreamInfo={video:boolean;audio:boolean;seconds:number;step:number;parts:number};
type GetPart=(index:number,signal:AbortSignal)=>Promise<Uint8Array>;
export function attachStream(player:HTMLMediaElement,info:StreamInfo,read:GetPart,fail:()=>void) {
  const {video,audio,seconds,step,parts}=info;
  const codecs=[video?"avc1.42c01f":"",audio?"mp4a.40.2":""].filter(Boolean).join(", ");
  const mime=(video?"video":"audio")+'/mp4; codecs="'+codecs+'"';
  const Managed=(window as Window & {ManagedMediaSource?:typeof MediaSource}).ManagedMediaSource;
  const Source=[window.MediaSource,Managed].find(S=>S?.isTypeSupported(mime));
  if(!Source)throw new Error("Streaming is unavailable in this player.");
  const media=new Source();
  const uri=URL.createObjectURL(media);
  let buffer:SourceBuffer|undefined,closed=false,request:AbortController|undefined;
  let pending=-1,pruneAt=0,retries=0,retry:ReturnType<typeof setTimeout>|undefined;
  const events=new AbortController();
  const on=(target:EventTarget,event:string,callback:()=>void)=>target.addEventListener(event,callback,{signal:events.signal});
  function error(){
    if(closed)return;
    closed=true;
    request?.abort();
    clearTimeout(retry);
    fail();
  }
  function pump(){
    if(closed || !buffer || buffer.updating || pending!==-1 || media.readyState!=="open" || retry)return;
    const t=player.currentTime;
    if(t>=seconds)return;
    if(t-pruneAt>step*4 && t>step*3){
      pruneAt=t-step*2;
      buffer.remove(0,pruneAt);
      return;
    }
    // Keep at most a few fragments around every seek. iOS may also evict
    // buffered regions independently, so the player is the source of truth.
    const ranges=buffer.buffered;
    let until=t;
    for(let i=0;i<ranges.length;i++){
      if(ranges.start(i)>t+step*4){buffer.remove(t+step*3,Math.max(seconds,ranges.end(i)));return;}
      if(ranges.start(i)<=t+.12 && ranges.end(i)>t)until=ranges.end(i);
    }
    if(until>=seconds-.08){
      if(media.readyState==="open" && !buffer.updating)media.endOfStream();
      return;
    }
    if(until>t+(player.paused?.3:step*1.25))return;
    const index=Math.floor((until+.08)/step);
    if(index>=parts)return;
    const current=new AbortController();
    request=current;
    pending=index;
    void read(index,current.signal).then(data=>{
      if(closed || current.signal.aborted || !buffer || media.readyState!=="open")return;
      pending=-1;
      request=undefined;
      retries=0;
      buffer.timestampOffset=index*step;
      buffer.appendBuffer(data as Uint8Array<ArrayBuffer>);
    }).catch(()=>{
      if(closed || current.signal.aborted)return;
      pending=-1;
      request=undefined;
      if(++retries>2){error();return;}
      retry=setTimeout(()=>{retry=undefined;pump();},600*retries);
    });
  }
  on(media,"sourceopen",()=>{
    if(closed)return;
    if(buffer){pump();return;}
    try{
      media.duration=seconds;
      buffer=media.addSourceBuffer(mime);
      on(buffer,"error",error);
      on(buffer,"updateend",pump);
      pump();
    }catch{error();}
  });
  on(player,"seeking",()=>{
    const target=Math.floor(player.currentTime/step);
    if(request && pending!==target){request.abort();request=undefined;pending=-1;}
    if(media.readyState==="ended" && buffer && !buffer.updating) {
      try{buffer.timestampOffset=target*step;}catch{error();return;}
    }
    pruneAt=Math.min(pruneAt,player.currentTime);
    pump();
  });
  for(const event of ["play","playing","timeupdate","waiting","seeked","stalled"])on(player,event,pump);
  on(player,"error",error);
  on(media,"startstreaming",pump);
  // WebKit requires an AirPlay alternative or this flag for ManagedMediaSource.
  player.disableRemotePlayback=true;
  player.setAttribute("disableRemotePlayback","");
  player.src=uri;
  return ()=>{
    closed=true;events.abort();request?.abort();clearTimeout(retry);
    player.pause();
    player.removeAttribute("src");
    player.load();
    URL.revokeObjectURL(uri);
  };
}
