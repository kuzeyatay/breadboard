export type RangedDownload = {
  size:number; name:string; mime:string; signal:AbortSignal;
  read:(begin:number,end:number,signal:AbortSignal)=>Promise<Uint8Array>;
  progress:(written:number,total:number)=>void;
};

// With a relay, write directly to the file selected by the operating system.
// Never put an entire recording, or its connection credentials, into a URL.
export async function writeParts(job:RangedDownload,write:(data:Uint8Array)=>Promise<void>){
  const {size,signal,read,progress}=job;
  for(let offset=0;offset<size;){
    if(signal.aborted)throw new Error("Download cancelled.");
    const end=Math.min(size,offset+2*1024*1024);
    const part=await read(offset,end,signal);
    if(signal.aborted)throw new Error("Download cancelled.");
    if(part.byteLength!==end-offset)throw new Error("The file changed. Reopen it.");
    await write(part);
    offset=end;
    progress(offset,size);
  }
  if(signal.aborted)throw new Error("Download cancelled.");
}
