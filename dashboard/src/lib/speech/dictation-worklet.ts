/** Capture and queue on the audio rendering thread during provider setup. */
export const DICTATION_WORKLET_SOURCE = `
class DictationAudioQueue {
  constructor() { this.chunks=[]; this.head=0; this.offset=0; this.length=0; }
  push(samples) { if(samples.length) { this.chunks.push(samples.slice()); this.length+=samples.length; } }
  peek(output) {
    let index=this.head, offset=this.offset, written=0;
    while(written<output.length) {
      const chunk=this.chunks[index++], count=Math.min(chunk.length-offset,output.length-written);
      output.set(chunk.subarray(offset,offset+count),written);
      written+=count; offset=0;
    }
  }
  read(output) {
    output.fill(0); let written=0;
    while(written<output.length && this.length) {
      const chunk=this.chunks[this.head], count=Math.min(chunk.length-this.offset,output.length-written);
      output.set(chunk.subarray(this.offset,this.offset+count),written);
      written+=count; this.offset+=count; this.length-=count;
      if(this.offset===chunk.length) { this.head++; this.offset=0; }
    }
    if(this.head>64 || !this.length) { this.chunks=this.chunks.slice(this.head); this.head=0; }
    return written;
  }
  clear() { this.chunks=[]; this.head=this.offset=this.length=0; }
  trimTo(length) {
    let discard=Math.max(0,this.length-length);
    while(discard) {
      const count=Math.min(discard,this.chunks[this.head].length-this.offset);
      this.offset+=count; this.length-=count; discard-=count;
      if(this.offset===this.chunks[this.head].length) { this.head++; this.offset=0; }
    }
    if(this.head>64 || !this.length) { this.chunks=this.chunks.slice(this.head); this.head=0; }
  }
}
// A 1:1 relay leaves every word delayed by the full connection time, even
// minutes later. Overlap matching waveforms while catching up (WSOLA), then
// return to sample-for-sample forwarding. Never speed up the local backup.
class DictationPlayout {
  constructor() {
    this.hop=Math.round(sampleRate*0.020);
    this.near=[Math.round(sampleRate*0.002),Math.round(sampleRate*0.008)];
    this.far=[Math.round(sampleRate*0.006),Math.round(sampleRate*0.012)];
    this.threshold=Math.ceil(sampleRate*0.12);
    this.backlog=Math.ceil(sampleRate*0.5);
    this.block=new Float32Array(this.hop+this.far[1]);
    this.output=new Float32Array(this.hop); this.position=this.hop;
  }
  next(queue) {
    const block=this.block, hop=this.hop;
    queue.peek(block);
    // A long connection wait needs a larger step to catch up even on a
    // short hold. Ease from ~1.45x to ~1.25x, then 1:1, matching adjacent
    // periods of the voice instead of resampling at a higher pitch.
    const [low,high]=queue.length>this.backlog?this.far:this.near;
    const target=(low+high)/2;
    let best=-Infinity, skip=low;
    for(let d=low;d<=high;d+=2) {
      let product=0, energy=0;
      for(let i=0;i<hop;i+=4) {
        const a=block[i], b=block[i+d];
        product+=a*b; energy+=a*a+b*b;
      }
      const score=2*product/(energy+1e-12)-0.02*Math.abs(d-target)/target;
      if(score>best) { best=score; skip=d; }
    }
    for(let i=0;i<hop;i++) {
      const t=i/(hop-1), blend=t*t*(3-2*t);
      this.output[i]=block[i]+blend*(block[i+skip]-block[i]);
    }
    queue.trimTo(queue.length-hop-skip); this.position=0;
  }
  read(queue, output) {
    let written=0;
    while(written<output.length) {
      if(this.position===this.hop) {
        if(this.hop<2 || queue.length<=this.threshold) {
          queue.read(written ? output.subarray(written) : output); return;
        }
        this.next(queue);
      }
      const count=Math.min(this.hop-this.position,output.length-written);
      output.set(this.output.subarray(this.position,this.position+count),written);
      this.position+=count; written+=count;
    }
  }
}
class BreadboardDictationBuffer extends AudioWorkletProcessor {
  constructor() {
    super(); this.queue=new DictationAudioQueue(); this.playout=new DictationPlayout(); this.started=false; this.capturing=true; this.draining=false; this.heardInput=false;
    this.trailing=Infinity;
    this.port.onmessage=event=>{
      if(event.data==='start') this.started=true;
      if(event.data==='stop') this.capturing=false;
      if(event.data==='finish' && !this.draining) {
        this.capturing=false; this.draining=true;
        // Flush the final render/RTP frames. finishTranscript then mutes its
        // input, which supplies the recognizer's endpoint silence itself; a
        // second 600ms silence queue only delays every completed hold.
        this.queue.push(new Float32Array(Math.ceil(sampleRate*0.08)));
      }
    };
  }
  process(inputs,outputs) {
    const input=inputs[0]?.[0], output=outputs[0]?.[0];
    if(this.capturing && input) {
      this.queue.push(input);
      // Do not replay the entire silent connection wait ahead of live speech.
      // Keep 200ms of pre-roll and preserve every sample once input exceeds a
      // single PCM16 quantization step, including quiet words and later pauses.
      if(!this.started && !this.heardInput) {
        this.heardInput=input.some(sample=>Math.abs(sample)>1/32768);
        if(!this.heardInput) this.queue.trimTo(Math.ceil(sampleRate*0.2));
      }
    }
    if(output && this.started) {
      this.playout.read(this.queue,output);
      // Only a hint for waiting on a late sentence. Never gate, mute or
      // discard audio based on its loudness.
      let energy=0;
      for(let i=0;i<output.length;i++) energy+=output[i]*output[i];
      this.trailing=energy>0.000025*output.length ? 0 : this.trailing+output.length;
    } else if(output) output.fill(0);
    if(this.started && this.draining && !this.queue.length) {
      this.draining=false;
      this.port.postMessage({type:'drained',trailingMs:1000*this.trailing/sampleRate});
    }
    return true;
  }
}
registerProcessor('breadboard-dictation-buffer',BreadboardDictationBuffer);
`;
