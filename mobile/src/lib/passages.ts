import type { Message, Passage } from "../types";

export const maximumPassage = 4000;
export type Anchor = Pick<Passage,"sourceMessageId"|"sourceTitle"|"sourceUrl"|"sourcePageSlug">;
export type Highlight = { text: string; start?: number };
export type Selection = { anchor: Anchor; body: string; highlight?: Highlight };

export function passageFor(selection:Selection,id:string,mode:Passage["mode"]):Passage | undefined {
  const {anchor,body,highlight}=selection;
  const original=highlight?.text ?? body;
  const quote=original.trim();
  if (!quote || quote.length>maximumPassage) return;
  const found=body.indexOf(quote);
  const offset=(highlight?.start ?? 0) + original.indexOf(quote);
  const start=Number.isSafeInteger(offset) && offset >= 0 && offset+quote.length<=1_000_000 &&
    (body.slice(offset,offset+quote.length)===quote || found===-1) ? offset : Math.max(0,found);
  const end=start+quote.length;
  if (end>1_000_000) return;
  // Native web selections explicitly share just the selected words.
  const nearby=found>=0 && !anchor.sourceUrl && body.slice(start,end)===quote;
  return {...anchor,id,mode,quote,start,end,...(nearby ? {
    prefix:body.slice(Math.max(0,start-160),start) || undefined, suffix:body.slice(end,end+160) || undefined
  }:{})};
}

// Follow the original quote and its answer IDs, never a coincidental match
// in a different inline conversation. Desktop follow-ups may have new IDs.
export type SideThread = { anchor: Passage; turns: Message[] };
export function partitionConversation(messages: Message[]) {
  const visible:Message[]=[];
  const bySelection=new Map<string,SideThread>();
  const byParent=new Map<string,SideThread>();
  const groups:SideThread[]=[];
  for(const message of messages) {
    const ref=message.textSelection;
    if (!ref || ref.mode!=="inline") { visible.push(message); continue; }
    let group=bySelection.get(ref.id) ?? byParent.get(ref.sourceMessageId);
    if(!group) {
      group={anchor:ref,turns:[]};
      groups.push(group);
    }
    bySelection.set(ref.id,group);
    group.turns.push(message);
    if(message.role==="assistant"){
      byParent.set(message.id,group);
      if(message.clientId) {
        byParent.set(message.clientId,group);
        byParent.set("client:"+message.clientId+":assistant",group);
      }
    }
  }
  return {visible,groups,bySelection};
}
