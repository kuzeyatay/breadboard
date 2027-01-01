import { memo, useMemo, useState } from "react";
import { Platform, ScrollView, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { webTarget } from "../lib/web-target";
import type { Token } from "marked";
import { readMarkdown } from "../lib/markdown";
import { typeset } from "../lib/equations";
import { EquationImage } from "./EquationImage";
import { OriginButton, type Origin } from "./Presentation";
import { continuous, headingFont, mono, semibold, useTheme } from "../lib/theme";
import { Button, Label } from "./ui/controls";

type Props = { text: string; chat?: boolean; compact?:boolean; progress?:boolean; navigate?: (url: string) => void;
  select?:(block:string,origin?:Origin)=>void };

export function stripFrontMatter(source: string) {
  return source.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
}
function plain(value: string) {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

// Render tokens as native text. Never evaluate HTML in a note, contact
// third-party image hosts or navigate to an arbitrary URL from an agent.
export const Markdown = memo(function Markdown({ text, navigate, chat, compact, progress, select }: Props) {
  const t = useTheme();
  const {width,fontScale}=useWindowDimensions();
  const available=Math.max(122,Math.min(680,width)-(compact?119:chat?60:46));
  const size=(progress?15:17)*fontScale;
  const [limit, setLimit] = useState(48_000);
  const body = useMemo(() => {
    const src = (chat?text.slice(0,limit):stripFrontMatter(text.slice(0, limit))).replace(/!?\[\[([^\]\n]+)\]\]/g, (_, raw: string) => {
      const [url, label] = raw.split("|");
      return "[" + (label || url) + "](" + encodeURI(url) + ")";
    });
    try { return readMarkdown(src); } catch { return null; }
  }, [text, limit,chat]);
  function display(source:string,raw:string,key:number) {
    const formula=typeset(source,true);
    const math=formula ? <EquationImage formula={formula} em={size*1.1} color={t.heading} source={raw.trim()}/> :
      <Label selectable size={15} style={{fontFamily:mono,lineHeight:22}}>{raw.trim()}</Label>;
    const element=select?<OriginButton label={"Quote formula "+source}
      onPress={origin=>select(raw.trim(),origin)}
      style={{alignItems:"center",justifyContent:"center",minWidth:44,minHeight:44,flexShrink:0,paddingHorizontal:4}}>
        <View pointerEvents="none">{math}</View>
    </OriginButton>:math;
    if(formula && Math.ceil(formula.width*size*1.1)+12<available-32)
      return <View key={key} style={{alignItems:"center",justifyContent:"center",paddingVertical:6}}>{element}</View>;
    return <ScrollView key={key} horizontal showsHorizontalScrollIndicator nestedScrollEnabled keyboardShouldPersistTaps="handled"
      style={{flexGrow:0,maxWidth:"100%"}} contentContainerStyle={{flexGrow:1,alignItems:"center",justifyContent:"center",
        paddingHorizontal:5,paddingVertical:9}}>
      {element}
    </ScrollView>;
  }
  function inline(tokens: Token[], depth = 0, heading=false): React.ReactNode {
    if (depth > 9) return tokens.map(token => token.raw).join("");
    return tokens.map((token, i) => {
      const inner = "tokens" in token && token.tokens ? inline(token.tokens, depth + 1,heading) :
        plain("text" in token ? token.text : token.raw);
      switch (token.type) {
        case "texInline": {
          const formula=typeset(token.text,!!token.display);
          if(!formula)return <Text key={i} style={{fontFamily:mono}}>{token.raw}</Text>;
          const em=Math.min(available/formula.width,size*(heading?1.13:1));
          return <EquationImage key={i} formula={formula} source={token.raw} color={t.heading} em={em} inline/>;
        }
        case "br": return "\n";
        case "strong": return <Text key={i} style={{fontFamily:heading?headingFont:semibold,
          color:t.heading,fontWeight:Platform.OS==="web"?"700":undefined}}>{inner}</Text>;
        case "em": return <Text key={i} style={{ fontStyle: "italic" }}>{inner}</Text>;
        case "del": return <Text key={i} style={{ textDecorationLine: "line-through" }}>{inner}</Text>;
        case "codespan": return <Text key={i} style={{ fontFamily: mono, fontSize: 14.5, backgroundColor: t.wash }}>{inner}</Text>;
        case "image": case "link": {
          const canOpen = navigate && (!/^\w+:|^\/\//.test(token.href) || !!webTarget(token.href));
          return <Text key={i} accessibilityRole={canOpen ? "link" : undefined}
            style={{ color: canOpen ? t.accent : t.dim, textDecorationLine: canOpen ? "underline" : "none" }}
            onPress={canOpen ? () => navigate(token.href) : undefined}>{inner || token.href}</Text>;
        }
        default: return inner;
      }
    });
  }
  function blocks(tokens: Token[], depth = 0): React.ReactNode {
    if (depth > 8) return <Label>{tokens.map(token => token.raw).join("")}</Label>;
    return tokens.map((token, index) => {
      const interaction = select && Platform.OS !== "web" ?
        {onLongPress:()=>select(token.raw),selectable:false} : {selectable:true};
      switch (token.type) {
        case "space": return null;
        case "heading": {
          const size=token.depth===1?(chat?23:27):token.depth===2?(chat?20:23):token.depth===3?18:16;
          return <Label key={index} accessibilityRole="header" size={size} title tone="heading" {...interaction}
            style={{marginTop:index?(chat?8:12):0,marginBottom:0,lineHeight:Math.round(size*1.29),
              letterSpacing:-size*.023,fontWeight:Platform.OS==="web"?"700":undefined}}>{inline(token.tokens??[],0,true)}</Label>;
        }
        case "texBlock": return display(token.text,token.raw,index);
        case "hr": return <View key={index} style={{ height: StyleSheet.hairlineWidth, backgroundColor: t.line, marginVertical: 4 }} />;
        case "code": return /^(?:math|tex|latex)$/i.test(token.lang?.trim()??"") ?
          display(token.text,token.raw,index) : <ScrollView horizontal key={index} style={{ ...continuous, flexGrow: 0, backgroundColor: t.wash, borderRadius: 12 }}
          contentContainerStyle={{ paddingHorizontal: 14, paddingVertical: 12 }}><Label size={13} {...interaction} style={{ fontFamily: mono, lineHeight: 21 }}>{token.text}</Label></ScrollView>;
        case "blockquote": return <View key={index} style={{ borderLeftWidth: 3, borderColor: t.accent, paddingLeft: 13, gap: 8 }}>
          {blocks(token.tokens ?? [], depth + 1)}</View>;
        case "list": return <View key={index} style={{ gap: chat ? 4 : 8 }}>
          {token.items.map((item: { tokens: Token[]; task?: boolean; checked?: boolean }, n: number) =>
            <View key={n} style={{ flexDirection: "row", gap: 8 }}>
              <Label tone={chat ? "ink" : "accent"} style={{ lineHeight: 25 }}>{item.task ? item.checked ? "✓" : "○" : token.ordered ? (Number(token.start) + n) + "." : "•"}</Label>
              <View style={{ flex: 1, gap: 8 }}>{blocks(item.tokens, depth + 1)}</View>
            </View>)}
        </View>;
        case "table": return <ScrollView horizontal key={index} nestedScrollEnabled style={{flexGrow:0,maxWidth:"100%"}}>
          <View style={{ ...continuous, borderWidth: StyleSheet.hairlineWidth, borderColor: t.line, borderRadius: 12, overflow: "hidden" }}>
            {[token.header, ...token.rows].map((row, n) => <View key={n} style={{ flexDirection: "row", backgroundColor: n ? "transparent" : t.wash,
              borderTopWidth: n ? StyleSheet.hairlineWidth : 0, borderTopColor: t.line }}>
              {row.map((cell: { tokens: Token[] }, j: number) => <Label key={j} size={15} bold={!n} selectable
                style={{width:Math.max(90*fontScale,Math.min(195,Math.floor((available-4)/row.length))),padding:10,textAlign:token.align?.[j]??"left",
                  fontWeight:!n && Platform.OS==="web"?"700":undefined}}>{inline(cell.tokens)}</Label>)}
            </View>)}
          </View>
        </ScrollView>;
        default: {
          const children="tokens" in token ? token.tokens : undefined;
          if(!children)return <Label key={index} {...interaction} style={{lineHeight:24}}>{plain("text" in token ? token.text : token.raw)}</Label>;
          // Put a display or over-wide expression on its own scrollable
          // line. Neighbouring prose still wraps to the actual phone width.
          const parts:React.ReactNode[]=[];
          let run:Token[]=[];
          let height=progress?25:compact?23:25;
          function flush() {
            if(run.length && !(run.length===1 && run[0].type==="text" && !run[0].raw.trim())){
              parts.push(<Label key={parts.length} {...interaction} size={progress?15:16} tone={progress?"dim":compact?"heading":"ink"}
                style={{lineHeight:height}}>{inline(run)}</Label>);
            }
            height=progress?25:compact?23:25;run=[];
          }
          for(const child of children) {
            if(child.type==="texInline"){
              const formula=typeset(child.text,!!child.display);
              if(child.display || (formula && (formula.width*size>available-depth*21 || formula.height>2.3))){
                flush();parts.push(display(child.text,child.raw,parts.length));continue;
              }
              if(formula)height=Math.max(height,Math.ceil(formula.height*17)+6);
            }
            run.push(child);
          }
          flush();
          return <View key={index} style={{gap:4}}>{parts}</View>;
        }
      }
    });
  }
  return <View style={{ gap:progress?8:compact?6:chat?12:14,minWidth:0,maxWidth:"100%" }}>
    {body ? blocks(body) : <Label selectable>{text.slice(0, limit)}</Label>}
    {text.length > limit && <Button title="Continue reading" kind="secondary" onPress={() => setLimit(limit + 48_000)} />}
  </View>;
})
