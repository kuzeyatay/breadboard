import { useEffect, useMemo, useState } from "react";
import { FlatList, Image, KeyboardAvoidingView, Modal, Platform, ScrollView, TextInput, View } from "react-native";
import { ChevronLeft, ChevronRight, Copy, Check, MessageCirclePlus, SquarePen } from "lucide-react-native";
import type { Preview } from "../types";
import { columnName, slides, workbook, type Sheet } from "../lib/workbook";
import { bodyFont, mono, useTheme } from "../lib/theme";
import { problem } from "../lib/client";
import { copy } from "../lib/platform";
import { Button, Label, Press, Round } from "./ui/controls";
import { PageControls } from "./PageControls";
import { Markdown } from "./Markdown";
import type { Origin } from "./Presentation";
import type { Highlight } from "../lib/passages";
import { SelectionArea } from "./PassageText";

type Props={
  preview:Preview;
  navigate:(href:string)=>void;
  select?:(block:string,origin?:Origin)=>void;
  highlight?:(range?:Highlight)=>void;
  savedSheets?:Sheet[];
  activeSheet?:number;
  onSheetChange?:(index:number)=>void;
  editCell?:(sheet:Sheet,row:number,col:number,value:string)=>Promise<void>;
};

function Figure({uri,title}:{uri:string;title:string}){
  const [ratio,resize]=useState(1.5);
  useEffect(()=>{
    let live=true;
    void Image.getSize(uri,(width,height)=>{if(live && width && height)resize(width/height);},()=>{});
    return ()=>{live=false;};
  },[uri]);
  return <Image source={{uri}} accessibilityLabel={title} resizeMode="contain"
    style={{width:"100%",aspectRatio:ratio,marginVertical:9,maxHeight:550}}/>;
}

function Paper({content,preview,select,navigate,highlight}:Props & {content:string}){
  const t=useTheme();
  const sections=content.split(/(!\[[^\]\n]*\]\(figure-\d+\.[a-zA-Z0-9]+\))/);
  return <ScrollView style={{flex:1}} contentContainerStyle={{padding:12,paddingBottom:22}} showsVerticalScrollIndicator={false}>
    <View style={{backgroundColor:t.card,borderWidth:1,borderColor:t.line,borderRadius:5,
      paddingHorizontal:18,paddingVertical:20,alignSelf:"center",width:"100%",maxWidth:700}}>
      <SelectionArea onHighlight={highlight}>
        {sections.map((part,i)=>{
          const figure=/^!\[([^\]]*)\]\((figure-\d+\.[a-zA-Z0-9]+)\)$/.exec(part);
          if(!figure)return part.trim()?<Markdown key={i} text={part} select={select} navigate={navigate}/>:null;
          const uri=preview.images?.[figure[2]];
          return uri ? <Figure key={i} uri={uri} title={figure[1]}/> : <Label key={i} tone="dim">{figure[1]}</Label>;
        })}
        {!content.trim() && <Label tone="dim">This page has no readable text. Open the original to see its layout.</Label>}
      </SelectionArea>
    </View>
  </ScrollView>;
}

function Grid({sheet,select,editCell}:{sheet:Sheet;select?:Props["select"];editCell?:Props["editCell"]}){
  const t=useTheme();
  const [cell,setCell]=useState<{row:number;col:number}>();
  const [start,setStart]=useState(0);
  const [viewport,setViewport]=useState(0);
  const [copied,setCopied]=useState(false);
  const [draft,edit]=useState<string>();
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState("");
  const {rows}=sheet;
  const count=useMemo(()=>rows.reduce((total,row)=>Math.max(total,row.length),0),[rows]);
  // Virtualize rows, and page very wide exports to bound the native view count.
  const end=Math.min(start+24,count);
  const widths=useMemo(()=>{
    const sizes=Array.from({length:end-start},(_,i)=>Math.max(90,Math.min(220,
      rows.slice(0,60).reduce((width,row)=>Math.max(width,(row[i+start] || "").length*8+22),0))));
    const extra=Math.max(0,viewport-sizes.reduce((a,b)=>a+b,40));
    return sizes.map(width=>width+extra/sizes.length);
  },[rows,start,end,viewport]);
  const value=cell?rows[cell.row]?.[cell.col] ?? "":"";
  const pos=cell?columnName(cell.col)+(cell.row+1):"";
  async function save(){
    if(!editCell || !cell || draft===undefined || saving)return;
    setSaving(true);
    setError("");
    try{
      if(draft!==value)await editCell(sheet,cell.row,cell.col,draft);
      edit(undefined);
      setCopied(false);
    }catch(cause){setError(problem(cause));}
    finally{setSaving(false);}
  }
  const line=(index:number)=><View style={{flexDirection:"row",height:41}}>
    <View style={{width:40,backgroundColor:t.card,justifyContent:"center",alignItems:"center",borderRightColor:t.line,borderRightWidth:1,
      borderBottomColor:t.line,borderBottomWidth:1}}>
      <Label size={12} tone="dim">{index<0?"":index+1}</Label>
    </View>
    {widths.map((width,i)=>{
      const col=start+i;
      const selected=index===cell?.row && col===cell.col;
      const text=index<0?columnName(col):rows[index]?.[col]||"";
      const number=index>0 && /^[+-]?[\d.,]+%?$/.test(text);
      return <Press key={col} label={index<0?text:columnName(col)+(index+1)+" "+text} selected={selected}
        disabled={index<0} onPress={()=>{setCell({row:index,col});setCopied(false);}}
        style={{width,justifyContent:"center",paddingHorizontal:9,backgroundColor:selected?t.soft:index<=0?t.card:t.page,
          borderColor:selected?t.accent:t.line,borderWidth:selected?1:0,borderRightWidth:1,borderBottomWidth:1}}>
        <Label numberOfLines={1} bold={index===0} size={index<0?12:14} tone={index<0?"dim":"ink"}
          style={{textAlign:index<0?"center":number?"right":"left",fontVariant:["tabular-nums"]}}>{text}</Label>
      </Press>;
    })}
  </View>;
  return <View style={{flex:1}} onLayout={event=>setViewport(event.nativeEvent.layout.width)}>
    {cell && <View style={{flexDirection:"row",paddingHorizontal:10,alignItems:"center",gap:10,borderBottomWidth:1,borderBottomColor:t.line}}>
      <Label size={14} tone="accentInk" style={{fontFamily:mono}}>{pos}</Label>
      <ScrollView style={{flex:1,maxHeight:104}} contentContainerStyle={{paddingVertical:12}}>
        <Label selectable size={15}>{value}</Label>
      </ScrollView>
      {editCell && <Round bare icon={SquarePen} label="Edit cell" onPress={()=>{setError("");edit(value);}}/>}
      {!!value && select && <Round bare icon={MessageCirclePlus} label="Ask about cell" onPress={()=>select(sheet.title+" · "+pos+" · "+value)}/>}
      {!!value && <Round bare icon={copied?Check:Copy} label="Copy cell" onPress={()=>void copy(value).then(()=>setCopied(true)).catch(()=>setCopied(false))}/>}
    </View>}
    {draft!==undefined && <Modal transparent animationType="fade" onRequestClose={()=>{if(!saving)edit(undefined);}}>
      <KeyboardAvoidingView behavior={Platform.OS==="web"?undefined:"padding"}
        style={{flex:1,justifyContent:"center",alignItems:"center",padding:18,backgroundColor:"#0007"}}>
        <View accessibilityViewIsModal style={{width:"100%",maxWidth:450,backgroundColor:t.card,borderRadius:19,padding:18,gap:12}}>
          <Label bold tone="heading" numberOfLines={2}>{sheet.title} · {pos}</Label>
          <TextInput accessibilityLabel="Cell value" autoFocus value={draft} onChangeText={edit} autoCorrect={false}
            autoCapitalize="none" returnKeyType="done" onSubmitEditing={()=>void save()} editable={!saving}
            style={{minHeight:46,borderRadius:9,backgroundColor:t.wash,color:t.ink,fontFamily:bodyFont,fontSize:17,paddingHorizontal:12}}/>
          {!!error && <Label size={14} tone="red">{error}</Label>}
          <View style={{flexDirection:"row",justifyContent:"flex-end",gap:8}}>
            <Button compact kind="quiet" title="Cancel" onPress={()=>edit(undefined)} disabled={saving}/>
            <Button compact title={saving?"Saving…":"Save cell"} onPress={()=>void save()} disabled={saving}/>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>}
    <ScrollView horizontal key={start} style={{flex:1}} contentContainerStyle={{flexGrow:1}} directionalLockEnabled nestedScrollEnabled>
      <View style={{flex:1,width:widths.reduce((a,b)=>a+b,40)}}>
        {line(-1)}
        <FlatList data={rows} initialNumToRender={22} windowSize={4} nestedScrollEnabled
          keyExtractor={(_,i)=>String(i)} getItemLayout={(_,i)=>({length:41,offset:41*i,index:i})}
          ListFooterComponent={sheet.notes?<Label size={13} style={{padding:12}} tone="dim">{sheet.notes}</Label>:undefined}
          renderItem={({index})=>line(index)}/>
      </View>
    </ScrollView>
    {count>24 && <View style={{flexDirection:"row",alignItems:"center",justifyContent:"center",gap:13}}>
      <Round bare icon={ChevronLeft} label="Previous columns" disabled={start===0} onPress={()=>setStart(start-24)}/>
      <Label size={14}>{columnName(start)} – {columnName(end-1)}</Label>
      <Round bare icon={ChevronRight} label="Next columns" disabled={end>=count} onPress={()=>setStart(start+24)}/>
    </View>}
  </View>;
}

export function OfficePreview(props:Props){
  const t=useTheme();
  const {preview}=props;
  const {item,text=""}=preview;
  const [page,movePage]=useState(0);
  const index=props.activeSheet ?? page, move=props.onSheetChange ?? movePage;
  const deck=useMemo(()=>item.viewer==="presentation"?slides(text):undefined,[text,item.viewer]);
  const sheets=useMemo(()=>props.savedSheets ?? (["spreadsheet","table"].includes(item.viewer)?workbook(text,item.viewer,item.name):undefined),[text,item,props.savedSheets]);
  const sheet=sheets?.[index];
  return <View style={{flex:1,backgroundColor:t.ground}}>
    {preview.truncated && <Label size={13} tone="amber" style={{marginHorizontal:18,marginVertical:7}}>Partial preview · Open the original for the full file</Label>}
    {deck && <PageControls type="Slide" index={index} total={deck.length} move={move}/>}
    {sheet?.rows.length?<Grid key={index} sheet={sheet} select={props.select} editCell={props.editCell}/>:
      <Paper key={index} {...props} content={deck?.[index] ?? sheet?.notes ?? text}/>}
    {sheets && sheets.length>1 && <View style={{height:46,borderTopColor:t.line,borderTopWidth:1}}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        {sheets.map(({title},i)=><Press key={i} label={"Sheet "+title} selected={index===i} onPress={()=>move(i)}
          style={{paddingHorizontal:20,justifyContent:"center",borderBottomColor:index===i?t.accent:"transparent",borderBottomWidth:2}}>
          <Label size={15} tone={i===index?"accentInk":"dim"} bold={i===index}>{title}</Label>
        </Press>)}
      </ScrollView>
    </View>}
  </View>;
}
