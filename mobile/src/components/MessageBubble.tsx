import { memo, useEffect, useState } from "react";
import { View } from "react-native";
import { CheckCheck, ChevronDown, ChevronRight, Copy, Paperclip, Reply, RotateCw, Star } from "lucide-react-native";
import { copy } from "../lib/platform";
import { dark, useTheme } from "../lib/theme";
import { assistantLiveActivityReady } from "../lib/assistant-activity-timing";
import { formatResponseDuration } from "../lib/chat-token-usage";
import { parseChatTimestamp } from "../lib/chat-time-separators";
import type { BroskiGesture } from "../lib/motion-stage";
import type { Message } from "../types";
import { ThinkingUpdates } from "./ThinkingUpdates";
import { Markdown } from "./Markdown";
import { SelectionArea } from "./PassageText";
import { PassageActions, Quote } from "./Passage";
import type { Origin } from "./Presentation";
import type { Highlight, Selection } from "../lib/passages";
import { BotAvatar } from "./BotAvatar";
import type { Bot, Passage } from "../types";
import { Persona } from "./Persona";
import { Label, Press, Round } from "./ui/controls";

type Props = {
  message:Message;
  bot?:Bot;
  last?:boolean;
  waiting?:boolean;
  permission?:boolean;
  onExpand?:()=>void;
  typing?:BroskiGesture;
  prompt?:string;
  separator?:string|null;
  retry?:()=>void;
  navigate?:(href:string)=>void;
  reply?:(message:string)=>void;
  inline?:boolean;
  ask?:(selection:Selection,mode?:Passage["mode"],origin?:Origin)=>void;
  star?:(message:Message)=>Promise<void>;
};

function toolLabel(name:string) {
  const text = name.replace(/^(mcp__)?breadboard[_:./]+/i,"").replace(/[_./:-]+/g," ").trim();
  if (/search|look.?up|browse|find/i.test(text)) return "Searching";
  if (/read|open|fetch|get |list/i.test(text)) return "Reading";
  if (/edit|patch|write|update/i.test(text)) return "Editing";
  if (/build|create|render/i.test(text)) return "Building";
  if (/check|test|review/i.test(text)) return "Checking";
  if (/plan|analy[sz]e/i.test(text)) return "Planning";
  return "Working";
}

function ResponseMeta({message, bot, last, failed, waiting, permission, prompt, typing, navigate, onExpand}:Props & {failed:boolean}) {
  const t = useTheme();
  const [expanded, expand] = useState(false);
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!message.active) return;
    const interval = setInterval(()=>tick(Date.now()),1000);
    return () => clearInterval(interval);
  },[message.active]);
  const start = parseChatTimestamp(message.created);
  const end = message.active ? now : parseChatTimestamp(message.updated);
  const measured = start == null || end == null ? null : Math.max(0,end-start);
  const elapsed = message.active ? measured : message.duration ?? measured;
  const lastTool = message.steps.at(-1);
  const updates=message.updates;
  const live=message.activity || (lastTool && toolLabel(lastTool)) || "Thinking";
  const label = failed ? "Response interrupted" : !message.active ? "Thought" :
    permission ? "Waiting for permission" : waiting ? "Waiting for your answer" :
    live==="Compacting conversation" || assistantLiveActivityReady(elapsed) ? live : "Thinking";
  const metrics = [elapsed != null && formatResponseDuration(elapsed),message.tokens && ("↓ " + message.tokens)].filter(Boolean).join(" · ");
  const details = !!updates?.length;
  const content = <>
    <Label size={14} tone="muted" style={{flexShrink:1,lineHeight:22}}>
      {label}{metrics && (" (" + metrics + ")")}
    </Label>
    {details && (expanded ? <ChevronDown size={14} color={t.muted} /> : <ChevronRight size={14} color={t.muted} />)}
  </>;
  return <>
    <View style={{flexDirection:"row",alignItems:"center",gap:7,marginBottom:4,minHeight:34}}>
      {bot?.avatar && !message.coding ? <BotAvatar avatar={bot.avatar} size={33} state={!message.active?"sleeping":waiting?"default":"working"}/> :
        <Persona label={label} active={message.active} latest={!!last} failed={failed} answer={message.text} prompt={prompt} typing={typing}/> }
      {details ? <Press label={expanded ? "Hide thinking updates" : "Show thinking updates"} expanded={expanded} onPress={()=>{if(!expanded)onExpand?.();expand(x=>!x);}}
        style={{flexDirection:"row",flex:1,alignItems:"center",gap:5,minHeight:44}}>{content}</Press> :
        <View style={{flexDirection:"row",flex:1,alignItems:"center"}}>{content}</View>}
    </View>
    {expanded && details && <ThinkingUpdates updates={updates} active={message.active} navigate={navigate}/>}
  </>;
}

export const Bubble = memo(function Bubble(props:Props) {
  const {message, separator, retry, navigate, reply, star, ask, inline} = props;
  const [range,select] = useState<Highlight>();
  const source={anchor:{sourceMessageId:message.id},body:message.text};
  const t = useTheme();
  const [copied, setCopied] = useState(false);
  const [saving, save] = useState(false);
  const [error, warn] = useState("");
  const mine = message.role === "user";
  const sending = message.status === "sending";
  const failed = ["canceled","cancelled","aborted","stopped","failed","error","interrupted"].includes(message.status);
  async function copyMessage() {
    try {
      await copy(message.text);
      setCopied(true);
      warn("");
      setTimeout(() => setCopied(false), 1500);
    } catch { warn("Select the text to copy it."); }
  }
  const clock = separator ? <Label tone="muted" size={12} style={{textAlign:"center",marginTop:16,marginBottom:4}}>
    {separator}
  </Label> : null;
  if (mine) return <>{clock}<View style={{alignItems:"flex-end",marginTop:13,marginBottom:26}}>
    <View style={{maxWidth:"89%", backgroundColor:t.bubble, paddingVertical:13, paddingHorizontal:16, borderRadius:11,
      borderTopRightRadius:4, borderWidth:1,borderColor:t===dark?"#52605a87":t.line,
      borderCurve:"continuous", gap:6,boxShadow:t===dark?"0 4px 12px #00000038":"0 2px 5px #15281c0c"}}>
      {message.textSelection && !inline && <Quote reference={message.textSelection} compact/>}
      {message.files?.map(name => <View key={name} style={{flexDirection:"row", gap:7, alignItems:"center", paddingVertical:3}}>
        <Paperclip size={15} color={t.accentInk} />
        <Label numberOfLines={2} bold size={14} tone="accentInk" style={{flexShrink:1}}>{name}</Label>
      </View>)}
      {!!message.text && (/\\[([]|\$[^$]+\$|^[#]{1,6} |\*\*.+\*\*|```/m.test(message.text)
        ? <Markdown chat compact text={message.text} navigate={navigate}/>
        : <Label selectable size={16} tone="heading" style={{lineHeight:23}}>{message.text}</Label>)}
    </View>
    {(sending || failed) && <View style={{flexDirection:"row", alignItems:"center", gap:5, paddingTop:4}}>
      <Label size={14} tone={failed ? "red" : "dim"}>{sending ? "Sending…" : "Couldn’t send"}</Label>
      {retry && failed && <Round bare icon={RotateCw} label="Resend message" onPress={retry} />}
    </View>}
  </View></>;
  return <>{clock}<View style={{alignSelf:"stretch", marginTop:8, marginBottom:14}}>
    <ResponseMeta {...props} failed={failed} />
    {!!message.text && <SelectionArea onHighlight={ask && !message.active ? select:undefined}>
      <Markdown chat text={message.text} navigate={navigate} select={ask && !message.active?
        (block,origin)=>ask({...source,highlight:{text:block,start:Math.max(0,message.text.indexOf(block))}},
          origin?"inline":undefined,origin):undefined}/>
    </SelectionArea>}
    {!!error && <Label tone="red" size={14} style={{marginTop:8}}>{error}</Label>}
    {ask && range?.text.trim() && !message.active ?
      <View style={{marginTop:10}}><PassageActions ask={(mode,origin)=>{ask({...source,highlight:range},mode,origin);select(undefined);}}/></View> :
      !message.active && <View style={{flexDirection:"row",alignItems:"center",marginLeft:-12,marginTop:8}}>
      {!!message.text && <Press label="Copy response" onPress={copyMessage} style={action}>
        {copied ? <CheckCheck size={16} color={t.accent} /> : <Copy size={16} color={t.muted} strokeWidth={1.65}/>}
      </Press>}
      {(ask || reply) && !!message.text && <Press label="Quote response" onPress={()=>ask ? ask(source) : reply?.(message.text)} style={action}>
        <Reply size={17} color={t.muted} strokeWidth={1.65}/>
      </Press>}
      {star && !!message.text && message.starred !== undefined && <Press label={message.starred ? "Unstar message" : "Star message"}
        style={action} disabled={saving} selected={message.starred} onPress={async()=>{
          warn(""); save(true);
          try { await star(message); } catch { warn("Couldn’t update this star. Try again."); }
          finally { save(false); }
        }}>
        <Star size={17} color={message.starred ? t.amber : t.muted} fill={message.starred ? t.amber : "none"} strokeWidth={1.65}/>
      </Press>}
      {retry && message.canRegenerate && <Press style={action} label="Regenerate response" onPress={retry}>
        <RotateCw size={16} color={t.muted} strokeWidth={1.65}/>
      </Press>}
      {!!message.model && <Label tone="muted" size={12} style={{flexShrink:1,marginLeft:6}} numberOfLines={1}>{message.model}</Label>}
    </View>}
  </View></>;
});
const action = {width:44,height:44,alignItems:"center",justifyContent:"center"} as const;
