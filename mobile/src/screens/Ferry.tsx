import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Platform, View, useWindowDimensions } from "react-native";
import { Check, Download, Folder, Images, Trash2, RefreshCw, RotateCw, Send, X } from "lucide-react-native";
import { formatSize, when } from "../lib/library";
import { useResource, useSession } from "../lib/session";
import { useTheme } from "../lib/theme";
import { exportParts, pickFerry, uuid } from "../lib/platform";
import { problem } from "../lib/client";
import { ItemIcon } from "../components/Artwork";
import { Body, Button, Heading, Label, Notice, Page, Press, Round, Row, Top } from "../components/ui/controls";
import type { FerryStatus, IncomingFile } from "../types";

function FileIcon({ name }: { name: string }) {
  const ext = name.split(".").at(-1)?.toLowerCase() || "";
  const viewer = /^(jpe?g|png|heic|gif|webp)$/.test(ext) ? "image" :
    /^(mov|mp4|webm|m4v)$/.test(ext) ? "video" : ext;
  return <ItemIcon size={31} item={{ name, kind: "file", viewer }} />;
}

function FromComputer({ files, refresh }:{files:IncomingFile[];refresh:()=>void}) {
  const {client}=useSession();
  const [current, setCurrent]=useState("");
  const [confirm, setConfirm]=useState("");
  const [removing,setRemoving]=useState(false);
  const [error, warn]=useState("");
  const [written,setWritten]=useState(0);
  const controller=useRef<AbortController | null>(null);
  const t=useTheme();
  useEffect(()=>()=>controller.current?.abort(),[]);
  async function receive(file:IncomingFile) {
    if(controller.current)return;
    const task=new AbortController();
    controller.current=task;
    setCurrent(file.id);setConfirm("");setWritten(0);warn("");
    try {
      await exportParts({size:file.size,mime:file.mime||"application/octet-stream",name:file.name,signal:task.signal,
        read:(start,end,signal)=>client.ferryPart(file.id,start,end,signal),progress:w=>setWritten(w)});
      // Sharing may be cancelled, so never withdraw the PC's copy automatically.
    } catch(e) {if(!task.signal.aborted)warn(problem(e));}
    finally {controller.current=null;setCurrent("");refresh();}
  }
  async function remove(id:string) {
    setRemoving(true);warn("");
    try {
      await client.send("ferry?incoming="+encodeURIComponent(id)+"&remove=1",{});
      refresh();setConfirm("");
    } catch(e){warn(problem(e));}
    finally{setRemoving(false);}
  }
  return <>
    <Heading title="From your computer"/>
    {files.map(file=>{
      const active=current===file.id;
      const progress=Math.round(written/Math.max(1,file.size)*100);
      return <View key={file.id} style={{gap:6,paddingVertical:8,borderBottomColor:t.rule,borderBottomWidth:.5}}>
        <View style={{flexDirection:"row",alignItems:"center"}}>
          <Press label={"Save "+file.name} disabled={!!current || removing} onPress={()=>void receive(file)}
            style={{flex:1,minHeight:52,flexDirection:"row",alignItems:"center",gap:10}}>
            <FileIcon name={file.name}/>
            <View style={{flex:1,gap:2}}>
              <Label bold numberOfLines={2}>{file.name}</Label>
              <Label size={14} tone="dim">{active?formatSize(written)+" of "+formatSize(file.size)+" · "+progress+"%":
                formatSize(file.size)+" · "+when(new Date(file.sent).toISOString())}</Label>
            </View>
            {!active && <Download color={t.accentInk} size={19} strokeWidth={1.8}/>}
          </Press>
          {active?<Round bare icon={X} label={"Cancel download "+file.name} onPress={()=>controller.current?.abort()}/>:
            <Round bare icon={Trash2} label={"Remove "+file.name} disabled={removing || !!current}
              onPress={()=>setConfirm(file.id===confirm?"":file.id)}/>}
        </View>
        {active && <View accessibilityRole="progressbar" accessibilityLabel={file.name} accessibilityValue={{min:0,max:100,now:progress}}
          style={{backgroundColor:t.line,height:4,borderRadius:2}}>
          <View style={{backgroundColor:t.sage,height:4,borderRadius:2,width:(progress+"%") as `${number}%`}}/>
        </View>}
        {confirm===file.id && <View style={{paddingVertical:7}}>
          <Label size={14} tone="dim">Remove from Ferry? The original stays on your computer.</Label>
          <View style={{flexDirection:"row",gap:9,justifyContent:"flex-end",marginTop:10}}>
            <Button title="Cancel" compact kind="quiet" disabled={removing} onPress={()=>setConfirm("")}/>
            <Button title="Remove file" compact kind="danger" disabled={removing} onPress={()=>void remove(file.id)}/>
          </View>
        </View>}
      </View>;
    })}
    <Notice text={error}/>
    <Label size={14} tone="dim" style={{marginTop:10,marginBottom:12}}>
      {Platform.OS==="ios" ? "Tap a file, then choose Save to Files or share it. " : "Tap a file to save or share it. "}
      Available for 24 hours or until sharing ends.
    </Label>
  </>;
}

export function Ferry() {
  const { back, client } = useSession();
  const queue = client.queue;
  const { files, delivered } = useSyncExternalStore(queue.subscribe, queue.snapshot);
  const { data, error, loading, refresh } = useResource<FerryStatus>("ferry",6000);
  const [choosing, setChoosing] = useState(false);
  const [failure, setFailure] = useState("");
  const t = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const narrow = width / fontScale < 350;
  const receipts = [...delivered, ...(data?.receipts || []).filter(r => !delivered.some(d => d.id === r.id))].slice(0, 20);
  const ready = files.filter(f => f.state === "ready");
  const transferring = files.some(file => file.state === "sending" || file.state === "queued");
  const pick = async (photos: boolean) => {
    if (choosing || !data?.enabled) return;
    setChoosing(true);
    setFailure("");
    try { queue.add(await pickFerry(photos), data, uuid); }
    catch (e) { setFailure(problem(e)); }
    finally { setChoosing(false); }
  };
  return <Page loading={loading}>
    <Top title="Ferry inbox" back={back}
      right={Platform.OS === "web" && <Round bare label="Refresh Ferry inbox" icon={RefreshCw} onPress={refresh} />} />
    <Body refresh={refresh} refreshing={loading}>
      <View>
        {!client.writable ? <Label tone="dim">Pair with read and control access to send files.</Label> :
          data && !data.enabled ? <Label tone="dim">On your computer, open Explorer → Ferry inbox → Ferry settings and turn on Ferry.</Label> :
          null}
      </View>
      <Notice text={error} retry={refresh} />
      <Notice text={failure} />
      {client.writable && data?.enabled && <>
        {!!data.incoming?.length && <FromComputer files={data.incoming} refresh={refresh}/>}
        <Heading title="Send to computer"/>
        <View style={{ flexDirection: narrow ? "column" : "row", gap: 10 }}>
          <View style={narrow ? {} : { flex: 1 }}>
            <Button title="Files" icon={Folder} kind="secondary" disabled={choosing} onPress={() => void pick(false)} />
          </View>
          <View style={narrow ? {} : { flex: 1 }}>
            <Button title="Photos" icon={Images} kind="secondary" disabled={choosing} onPress={() => void pick(true)} />
          </View>
        </View>
        {!files.length && !receipts.length && <Label tone="muted" size={14} style={{ marginTop: 12 }}>Up to 2 GB per file</Label>}
      </>}
      {!!files.length && <>
        <Heading title={transferring ? "Sending" : "Selected files"} />
        {files.map(item => {
          const { file, state } = item;
          const sending = state === "sending";
          const percent = Math.floor(item.sent / (file.size || 1) * 100);
          return <View key={item.id} style={{ paddingVertical: 10, gap: 5, borderBottomColor: t.rule, borderBottomWidth: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <FileIcon name={file.name} />
              <View style={{ flex: 1 }}>
                <Label numberOfLines={2} bold>{file.name}</Label>
                <Label size={14} tone="dim">{sending ? formatSize(item.sent) + " of " + formatSize(file.size) + " · " + percent + "%" :
                  formatSize(file.size) + (state === "queued" ? " · Waiting" : "")}</Label>
              </View>
              {state === "failed" && <Round bare icon={RotateCw} label={"Retry " + file.name} disabled={!data?.enabled}
                onPress={() => void queue.send(item)} />}
              <Round bare icon={X} label={(sending || state === "queued" ? "Cancel " : "Remove ") + file.name}
                onPress={() => queue.cancel(item)} />
            </View>
            {!!item.error && <Label size={14} tone="red">{item.error}</Label>}
            {sending && <View accessibilityRole="progressbar" accessibilityLabel={file.name} accessibilityValue={{ now: percent, min: 0, max: 100 }}
              style={{ height: 4, backgroundColor: t.line, borderRadius: 3, overflow: "hidden" }}>
              <View style={{ height: 4, width: (percent + "%") as `${number}%`, backgroundColor: t.sage }} />
            </View>}
          </View>;
        })}
        {transferring && <Label tone="dim" size={14} style={{ marginTop: 10 }}>Keep Breadboard open while sending.</Label>}
        {!!ready.length && <View style={{ marginTop: 15 }}>
          <Button title={ready.length === 1 ? "Send 1 file" : "Send " + ready.length + " files"} icon={Send}
            disabled={!data?.enabled} onPress={() => void queue.send()} />
        </View>}
      </>}
      {!!receipts.length && <>
        <Heading title="Delivered" />
        {receipts.map((item, i) => <Row key={item.id} title={item.name} icon={<FileIcon name={item.name} />}
          detail={formatSize(item.size) + " · " + when(new Date(item.sent).toISOString())} last={i === receipts.length - 1}
          end={<Check color={t.accentInk} size={18} />} />)}
      </>}
    </Body>
  </Page>;
}
