import { useCallback, useEffect, useState } from "react";
import { Platform, Switch, View } from "react-native";
import { Bell, CircleCheck } from "lucide-react-native";
import { type Client, problem } from "../lib/client";
import { pushRequirement, subscription, unsubscribe } from "../lib/notifications";
import { useSession } from "../lib/session";
import { useTheme } from "../lib/theme";
import { Body, Button, Heading, Label, Notice, Page, Row, Top } from "../components/ui/controls";

type Preferences={replies:boolean;requests:boolean;ferry:boolean};
type PushSettings={enabled:boolean;choices:Preferences;provider?:"expo"|"web";error?:string;publicKey:string};
const route="notifications";

// Never prompt on launch. Refresh a rotated subscription only for a device
// that previously opted in and still has permission from its operating system.
export async function refreshPush(client:Client){
  if(pushRequirement())return;
  const state=await client.get<PushSettings>(route);
  if(!state.enabled)return;
  const registration=await subscription(state.publicKey,false);
  await client.send(route,registration ? {action:"renew",registration} : {action:"off"});
}
export function Notifications(){
  const {client,back}=useSession();
  const [state,change]=useState<PushSettings>();
  const [error,warn]=useState(""),[busy,wait]=useState(false),[tested,mark]=useState(false);
  const t=useTheme();
  const requirement=pushRequirement();
  const load=useCallback(async()=>{
    if(requirement)return;
    try{change(await client.get<PushSettings>(route));warn("");}
    catch(e){warn(problem(e));}
  },[client,requirement]);
  useEffect(()=>{void load();},[load]);
  async function update(action:"off"|"subscribe"|"update"|"test",choices?:Preferences){
    if(busy || !state)return;
    wait(true);warn("");mark(false);
    try{
      const registration=action==="subscribe" ? await subscription(state.publicKey) : undefined;
      const next=await client.send<PushSettings>(route,{action,choices,registration});
      change(next);
      if(action==="off")await unsubscribe().catch(()=>{});
      mark(action==="test" && next.enabled && !next.error);
    }catch(e){warn(problem(e));}
    finally{wait(false);}
  }
  function toggle(name:string,on:boolean,select:(value:boolean)=>void){
    return <Switch accessibilityLabel={name} value={on} disabled={busy} onValueChange={select}
      {...(Platform.OS==="web" ? {activeThumbColor:t.heading,activeTrackColor:t.sage,thumbColor:t.heading} : {})}
      trackColor={{true:t.sage,false:t.line}}/>;
  }
  const options:[keyof Preferences,string,string][]=[
    ["replies","Chat replies","When Bread or a bot finishes a reply."],
    ["requests","Questions and approvals","When Bread needs an answer or permission."],
    ["ferry","Ferry inbox","When your computer sends a file to this device."],
  ];
  return <Page loading={busy || (!state && !requirement && !error)}>
    <Top title="Notifications" back={back} seamless/>
    <Body refresh={load}>
      {requirement ? <View style={{gap:14,paddingTop:12}}>
        <Bell size={26} color={t.accent}/>
        <Label tone="dim" style={{lineHeight:25}}>{requirement}</Label>
      </View> : <>
        {state && <Row title="Allow notifications" last
          end={toggle("Allow notifications",state.enabled,on=>void update(on?"subscribe":"off",
            {replies:true,requests:true,ferry:client.writable}))}/>}
        <Label tone="dim" size={14} style={{lineHeight:21,marginTop:6}}>Alerts hide message text, chat titles and file names. Keep mobile sharing running on your computer.</Label>
        <Notice text={error || state?.error} retry={load}/>
        {state?.enabled && <>
          <Heading title="Notify me about"/>
          {options.filter(([id])=>id!=="ferry" || client.writable).map(([id,name,description],i,array)=>
            <Row key={id} title={name} last={i===array.length-1} detail={description}
              end={toggle(name,state.choices[id],on=>void update("update",{...state.choices,[id]:on}))}/>)}
          <View style={{marginTop:23,gap:12}}>
            <Button icon={tested?CircleCheck:Bell} title={tested?"Test sent":"Send test notification"} kind="secondary"
              disabled={busy} onPress={()=>void update("test")}/>
            {tested && <Label tone="dim" size={14}>Check this device’s notifications.</Label>}
          </View>
        </>}
      </>}
    </Body>
  </Page>;
}
