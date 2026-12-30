import { useState } from "react";
import { Text, View } from "react-native";
import { ArrowUpLeft, ChevronDown, ChevronUp, Globe, Search, X } from "lucide-react-native";
import { useTheme } from "../lib/theme";
import { EngineIcon, siteEngine } from "./EngineIcon";
import { resultSource, siteName, type SearchResult } from "../lib/web-input";
import { webSource } from "../lib/web-target";
import { passageFor } from "../lib/passages";
import { uuid } from "../lib/platform";
import type { Passage } from "../types";
import { SiteMark } from "./SiteMark";
import { Press } from "./ui/controls";

export function WebContext({anchor,sources,choose,clear,compact}:{
  anchor:Passage; sources?:SearchResult[]; choose:(ref:Passage)=>void; clear?:()=>void; compact?:boolean;
}){
  const {heading:ink,dim:secondary,line,accentInk:accent}=useTheme();
  const [expanded,expand]=useState(false);
  const [review,show]=useState(false);
  const {sourceUrl:url,sourceTitle:title,quote}=anchor;
  if(!url)return null;
  const showQuote=quote!==title && quote!==url;
  const items=!showQuote && sources?.filter(row=>row.description.trim() && webSource(row.url));
  const search=!!items && !!items.length;
  const domain=siteName(url);
  const engine=siteEngine(url);
  const {publisher,headline}=resultSource({url,title:title || domain});
  if(compact)return <View style={{marginTop:-10,marginBottom:6}}>
    <Press label={review?"Hide web source":"Show web source"} onPress={()=>show(!review)}
      style={{flexDirection:"row",alignItems:"center",gap:11,minHeight:50,paddingVertical:6}}>
      <SiteMark name={publisher} url={url} size={31}/>
      <View style={{flex:1,gap:2}}>
        <Text style={{color:secondary,fontSize:13}} numberOfLines={1}>{domain}</Text>
        <Text style={{color:ink,fontSize:16}} numberOfLines={review?3:1}>{headline}</Text>
      </View>
      {review?<ChevronUp size={18} color={secondary}/>:<ChevronDown size={18} color={secondary}/>}
    </Press>
    {review && <Text selectable style={{fontSize:15,color:secondary,lineHeight:22,marginVertical:9,
      borderLeftWidth:2,borderLeftColor:accent,paddingLeft:12}}>{showQuote?quote:url}</Text>}
  </View>;
  return <View style={{paddingBottom:12}}>
    <View style={{flexDirection:"row",gap:7,alignItems:"center",minHeight:clear?44:22}}>
      {engine?<EngineIcon engine={engine} size={21}/>:search?<Search color={secondary} size={16}/>:<Globe color={secondary} size={16}/>}
      <Text numberOfLines={1} style={{fontSize:14,color:secondary,flex:1}}>{search?"Your search":domain}</Text>
      {clear && <Press label="Remove source" onPress={clear} style={{width:44,height:44,alignItems:"center",justifyContent:"center"}}>
        <X color={secondary} size={19}/>
      </Press>}
    </View>
    {!!title && <Text numberOfLines={3} style={{fontSize:24,color:ink,lineHeight:31,letterSpacing:-.55,
      fontWeight:"500",marginTop:9}}>{showQuote?headline:title}</Text>}
    {showQuote && <View style={{marginTop:18,borderLeftWidth:3,borderLeftColor:accent,paddingLeft:14}}>
      <Text selectable numberOfLines={expanded?undefined:7} style={{fontSize:16,lineHeight:24,color:secondary}}>{quote}</Text>
      {quote.length>240 && <Press label={expanded?"Collapse passage":"Show entire passage"} onPress={()=>expand(!expanded)}
        style={{alignSelf:"flex-start",minHeight:44,justifyContent:"center"}}>
        <Text style={{color:accent,fontSize:15,fontWeight:"500"}}>{expanded?"Show less":"Show more"}</Text>
      </Press>}
    </View>}
    {search && <>
      <Text style={{fontSize:15,fontWeight:"500",color:secondary,marginTop:32,marginBottom:4}}>Ask about a result</Text>
      {items.map((row,i)=>{
        const {publisher,headline}=resultSource(row);
        return <Press key={row.url} label={"Use source "+row.title} style={{flexDirection:"row",alignItems:"center",
          paddingVertical:15,borderTopWidth:i?1:0,borderColor:line,gap:13}} onPress={()=>{
          const ref=passageFor({anchor:{sourceMessageId:"web:selection",sourceUrl:webSource(row.url),
            sourceTitle:row.title.slice(0,200)},body:row.description},uuid(),"inline");
          if(ref)choose(ref);
        }}>
          <SiteMark name={publisher} url={row.url} size={32}/>
          <View style={{flex:1,gap:3}}>
            <Text numberOfLines={1} style={{fontSize:13,color:secondary}}>{publisher}</Text>
            <Text numberOfLines={2} style={{fontSize:16,lineHeight:21,color:ink}}>{headline}</Text>
          </View>
          <ArrowUpLeft color={secondary} size={19}/>
        </Press>;
      })}
    </>}
  </View>;
}
