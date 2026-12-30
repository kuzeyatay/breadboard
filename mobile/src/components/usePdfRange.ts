import { useEffect, useRef } from "react";
import type { PdfProps } from "./PdfProps";

export function usePdfRange(range:PdfProps["range"], onError:()=>void) {
  const requests=useRef(new Set<AbortController>()).current;
  useEffect(()=>()=>{ for(const pending of requests)pending.abort(); requests.clear(); },[requests]);
  return async (begin:number,end:number,deliver:(data:Uint8Array)=>void)=>{
    if(!range || !Number.isSafeInteger(begin) || !Number.isSafeInteger(end) || begin<0 || end<=begin
       || end>range.size || end-begin>64*1024*1024) {onError();return;}
    const controller=new AbortController();
    requests.add(controller);
    try {
      const data=new Uint8Array(end-begin);
      for(let offset=begin;offset<end;offset+=1024*1024){
        const part=await range.read(offset,Math.min(end,offset+1024*1024),controller.signal);
        if(controller.signal.aborted)return;
        data.set(part,offset-begin);
      }
      deliver(data);
    } catch {if(!controller.signal.aborted)onError();}
    finally{requests.delete(controller);}
  };
}
