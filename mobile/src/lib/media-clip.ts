// The companion returns short, independently encoded fMP4 segments for the
// browser's SourceBuffer. AVPlayer and ExoPlayer need a seekable local movie.
// Index the existing samples in a regular moov. No codec work runs on the
// phone, and a multi-gigabyte recording never needs to fit on the device.
//
// This is intentionally limited to the companion's fixed FFmpeg output:
// bounded parts, H.264 baseline (no reordered frames) and/or AAC, version 0
// track headers and movie-fragment-relative runs. Never used for user uploads.
type Box={name:string;start:number;end:number};
type Sample={offset:number;size:number;ticks:number;sync:boolean};
function expect(ok:unknown):asserts ok{
  if(!ok)throw Error("Unsupported recording segment.");
}
function join(parts:Uint8Array[]) {
  const out=new Uint8Array(parts.reduce((n,p)=>n+p.byteLength,0));
  let offset=0;
  for(const p of parts){out.set(p,offset);offset+=p.length;}
  return out;
}
function words(numbers:number[]){
  const data=new Uint8Array(numbers.length*4),view=new DataView(data.buffer);
  numbers.forEach((n,i)=>view.setUint32(4*i,n));
  return data;
}
function box(name:string,...parts:Uint8Array[]){
  const tag=Uint8Array.from(name.split("").map(c=>c.charCodeAt(0)));
  return join([words([8+parts.reduce((n,p)=>n+p.length,0)]),tag,...parts]);
}
function table(name:string,...values:number[]){return box(name,words([0,...values]));}

export function playableClip(data:Uint8Array) {
  expect(data.length>=32 && data.length<=6*1024*1024);
  const view=new DataView(data.buffer,data.byteOffset,data.byteLength);
  const number=(b:Box,at:number)=>{
    expect(at>=0 && b.start+at+4<=b.end);
    return view.getUint32(b.start+at);
  };
  const bytes=(b:Box)=>data.subarray(b.start,b.end);
  function children(parent?:Box){
    const end=parent?.end??data.length,entries:Box[]=[];
    for(let start=parent?parent.start+8:0;start<end;){
      expect(start+8<=end && entries.length<128);
      const size=view.getUint32(start);
      expect(size>=8 && size<=end-start);
      entries.push({name:String.fromCharCode(...data.subarray(start+4,start+8)),start,end:start+size});
      start+=size;
    }
    return entries;
  }
  function find(list:Box[],name:string){
    const b=list.find(entry=>entry.name===name);
    expect(b);return b;
  }
  function timed(b:Box,duration:number) {
    const at=b.name==="tkhd"?28:24;
    expect(data[b.start+8]===0 && at+4<=b.end-b.start && duration>0 && duration<0xffffffff);
    const copy=new Uint8Array(bytes(b));
    new DataView(copy.buffer).setUint32(at,Math.round(duration));
    return copy;
  }
  const top=children(),moov=children(find(top,"moov")),movie=find(moov,"mvhd");
  expect(top[0].name==="ftyp");
  const tracks=new Map<number,Sample[]>();
  let totalSamples=0;
  for(let i=0;i<top.length;i++){
    const part=top[i];
    if(part.name!=="moof")continue;
    const mdat=top[i+1];
    expect(mdat?.name==="mdat");
    for(const fragment of children(part).filter(b=>b.name==="traf")){
      const nodes=children(fragment),header=find(nodes,"tfhd");
      const flags=number(header,8),id=number(header,12);
      // default-base-is-moof, default duration, size, flags.
      expect(flags===0x20038 && (id===1 || id===2));
      const ticks=number(header,16),size=number(header,20),defaults=number(header,24);
      const samples=tracks.get(id)??[];
      tracks.set(id,samples);
      for(const run of nodes.filter(b=>b.name==="trun")){
        const mask=number(run,8),count=number(run,12);
        totalSamples+=count;
        expect(totalSamples<=4096 && (mask&1) && !(mask & ~0x705));
        let offset=part.start+number(run,16),cursor=20;
        const read=()=>{const n=number(run,cursor);cursor+=4;return n;};
        const first=mask&4?read():defaults;
        for(let j=0;j<count;j++){
          const duration=mask&0x100?read():ticks;
          const length=mask&0x200?read():size;
          const options=mask&0x400?read():j===0?first:defaults;
          expect(duration>0 && length>0 && offset>=mdat.start+8 && offset+length<=mdat.end);
          samples.push({ticks:duration,size:length,offset,sync:!(options&0x10000)});
          offset+=length;
        }
        expect(cursor===run.end-run.start);
      }
    }
  }
  let duration=0;
  const headers=moov.filter(b=>b.name==="trak").map(trak=>{
    const track=children(trak),tkhd=find(track,"tkhd"),media=children(find(track,"mdia"));
    const mdhd=find(media,"mdhd"),minf=children(find(media,"minf")),stbl=children(find(minf,"stbl"));
    const samples=tracks.get(number(tkhd,20));
    expect(samples?.length && samples[0].sync);
    const runs:number[]=[],keyFrames:number[]=[];
    let ticks=0;
    samples.forEach((sample,i)=>{
      ticks+=sample.ticks;
      if(sample.sync)keyFrames.push(i+1);
      if(runs.at(-1)===sample.ticks)runs[runs.length-2]++;
      else runs.push(1,sample.ticks);
    });
    const time=ticks*number(movie,20)/number(mdhd,20);
    duration=Math.max(duration,time);
    const index=box("stbl",bytes(find(stbl,"stsd")),table("stts",runs.length/2,...runs),
      table("stsc",1,1,1,1),table("stsz",0,samples.length,...samples.map(s=>s.size)),
      table("stco",samples.length,...samples.map(s=>s.offset)),
      ...(keyFrames.length===samples.length?[]:[table("stss",keyFrames.length,...keyFrames)]));
    const info=box("minf",...minf.map(b=>b.name==="stbl"?index:bytes(b)));
    return box("trak",timed(tkhd,time),box("mdia",timed(mdhd,ticks),bytes(find(media,"hdlr")),info));
  });
  expect(headers.length===tracks.size && headers.length>0);
  // Preserve mdat offsets. Old fragment indexes are padding, so the system
  // player sees only the finished movie's seek table.
  const out=join([data,box("moov",timed(movie,duration),...headers)]);
  for(const entry of top){
    if(entry.name!=="ftyp" && entry.name!=="mdat")out.set([102,114,101,101],entry.start+4); // free
  }
  return out;
}
