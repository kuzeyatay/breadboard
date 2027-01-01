import { useCallback, useEffect, useState } from "react";
import { Platform, Switch, View } from "react-native";
import { Bell, CircleCheck, Copy, Download } from "lucide-react-native";
import { type Client, problem } from "../lib/client";
import { pushRequirement, relayedAlerts, subscription, unsubscribe } from "../lib/notifications";
import { copy, openExternal } from "../lib/platform";
import { useSession } from "../lib/session";
import { useTheme } from "../lib/theme";
import { Body, Button, Heading, Label, Notice, Page, Row, Top } from "../components/ui/controls";

type Preferences={replies:boolean;requests:boolean;ferry:boolean};
type PushSettings={enabled:boolean;choices:Preferences;provider?:"expo"|"web"|"ntfy";error?:string;publicKey:string;
  alerts?:{host:string;topic:string}};
const ntfyStore="https://apps.apple.com/app/ntfy/id1625396347";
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
  // A free Apple signature has no push of its own. A linked phone can still
  // be alerted through the ntfy app, which the computer posts to directly.
  const relayed=relayedAlerts && client.encrypted && !!client.connection.device.linked;
  const requirement=relayed ? "" : pushRequirement();
  const [copied,note]=useState(false);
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
      const registration=action!=="subscribe" ? undefined : relayed ? {provider:"ntfy"} : await subscription(state.publicKey);
      const next=await client.send<PushSettings>(route,{action,choices,registration});
      change(next);
      if(action==="off" && !relayed)await unsubscribe().catch(()=>{});
      mark(action==="test" && next.enabled && !next.error);
    }catch(e){warn(problem(e));}
    finally{wait(false);}
  }
  function toggle(name:string,on:boolean,select:(value:boolean)=>void){
    return <Switch accessibilityLabel={name} value={on} disabled={busy} onValueChange={select}
      {...(Platform.OS==="web" ? {activeThumbColor:t.heading,activeTrackColor:t.sage,thumbColor:t.heading} : {})}
      trackColor={{true:t.sage,false:t.strong}}/>;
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
        <Label tone="dim" size={14} style={{lineHeight:21,marginTop:6}}>{relayed
          ? "Alerts hide message text, chat titles and file names. They arrive through the free ntfy app, because a free Apple signature can’t receive Apple push directly."
          : "Alerts hide message text, chat titles and file names. Keep Breadboard open on your computer."}</Label>
        <Notice text={error || state?.error} retry={load}/>
        {state?.enabled && state.alerts && <>
          <Heading title="Set up once"/>
          <Row title="1. Get the ntfy app" detail="Free on the App Store. Allow its notifications."
            end={<Download size={20} color={t.accent}/>} onPress={()=>void openExternal(ntfyStore).catch(()=>warn("Couldn’t open the App Store."))}/>
          <Row title={copied?"Copied":"2. Copy your alert topic"} last
            detail={"In ntfy tap + and paste it as the topic"+(state.alerts.host==="ntfy.sh"?".":", server "+state.alerts.host+".")}
            end={copied?<CircleCheck size={20} color={t.accent}/>:<Copy size={20} color={t.accent}/>}
            onPress={()=>void copy(state.alerts!.topic).then(()=>note(true)).catch(()=>warn("Couldn’t copy. Try again."))}/>
        </>}
        {state?.enabled && <>
          <Heading title="Notify me about"/>
          {options.filter(([id])=>id!=="ferry" || client.writable).map(([id,name,description],i,array)=>
            <Row key={id} title={name} last={i===array.length-1} detail={description}
              end={toggle(name,state.choices[id],on=>void update("update",{...state.choices,[id]:on}))}/>)}
          <View style={{marginTop:23,gap:12}}>
            <Button icon={tested?CircleCheck:Bell} title={tested?"Test sent":"Send test notification"} kind="secondary"
              disabled={busy} onPress={()=>void update("test")}/>
            {tested && <Label tone="dim" size={14}>{state.alerts?"It arrives from ntfy. Tap it to return here.":"Check this device’s notifications."}</Label>}
          </View>
        </>}
      </>}
    </Body>
  </Page>;
}
