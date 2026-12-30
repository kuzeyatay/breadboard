import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Platform, ScrollView, View } from "react-native";
import { Bookmark, BookmarkCheck, Download, ExternalLink, FileText, MessageCirclePlus, Share, SquarePen, Trash2 } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Garden, Item, Preview } from "../types";
import { useSession } from "../lib/session";
import { itemQuery, problem } from "../lib/client";
import { legacySource } from "../lib/legacy-source";
import { gardenWorkbook, sheetCsv, updateCell, type Sheet } from "../lib/workbook";
import { asData, displayName, formatSize, linkedPage, related } from "../lib/library";
import { canAttach } from "../lib/attachment-types";
import { exportBytes, exportOriginal, exportParts, playbackCopy, uuid } from "../lib/platform";
import { webTarget } from "../lib/web-target";
import type { Highlight } from "../lib/passages";
import { useAskHere } from "../components/AskHere";
import { SelectionArea } from "../components/PassageText";
import { PassageActions } from "../components/Passage";
import type { Origin } from "../components/Presentation";
import { loadOffline, removeOffline, sameItem, saveOffline, saveOfflinePage } from "../lib/reading-list";
import { mono, useTheme } from "../lib/theme";
import { Body, Button, Empty, Label, Notice, Page, Round, Top } from "../components/ui/controls";
import { GlassSurface } from "../components/ui/GlassSurface";
import { PdfPreview } from "../components/PdfPreview";
import { MediaPreview } from "../components/MediaPreview";
import { StreamPreview } from "../components/StreamPreview";
import type { StreamInfo } from "../lib/streaming";
import type { PlaybackSource } from "../components/MediaProps";
import { Markdown } from "../components/Markdown";
import { ItemIcon } from "../components/Artwork";
import { WebScreen } from "./Web";
import { PageControls } from "../components/PageControls";
import { OfficePreview } from "../components/OfficePreview";

type Loaded = { preview: Preview; uri?: string; source?: PlaybackSource; stream?:StreamInfo; bytes?: Uint8Array; image?: string; page: number };
const maxSaved = 24 * 1024 * 1024;

type FileProps = { garden: Garden; item: Item; local?: boolean; page?: number };
export function FileScreen(props:FileProps) {
  const {garden,item,local}=props;
  const [index,move]=useState(()=>Math.max(0,Math.min((props.page ?? 1)-1,(item.snapshots?.length ?? 1)-1)));
  const photo=item.snapshots?.[index];
  if(photo && !local)return <FileViewer key={photo.id} garden={garden}
    item={{...photo,title:displayName(item),sourceNote:item.sourceNote}}
    gallery={{index,move,total:item.snapshots!.length}}/>;
  const url=webTarget(item.webUrl);
  if(url && !local)return <WebScreen screen="web" url={url} notes={{screen:"file",garden,item:{...item,notesOnly:true,webUrl:undefined,icon:"md"}}}/>;
  return <FileViewer {...props}/>;
}

function FileViewer({ garden, item, local, page, gallery }: FileProps & {gallery?:{index:number;total:number;move:(index:number)=>void}}) {
  const { back, client, open, replace, saved, status, updateSaved, home } = useSession();
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const query = itemQuery(garden.slug, item.id);
  const [loaded, setLoaded] = useState<Loaded>();
  const [sheetIndex,setSheetIndex]=useState(0);
  const savedSheets=useMemo(()=>{
    const data=loaded?.preview;
    if(!data?.text)return;
    return gardenWorkbook(item,data.editableBody ?? data.text,data.text);
  },[item,loaded?.preview]);
  const activeSheet=savedSheets?.[sheetIndex];
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [seq, retry] = useState(0);
  const [offers, setOffers] = useState(false);
  const transfer = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState("");
  const copy=useRef<Awaited<ReturnType<typeof playbackCopy>>|null>(null);
  useEffect(() => () => {
    transfer.current?.abort();
    copy.current?.remove();
    copy.current=null;
  }, []);
  const currentPage = useRef(page ?? 1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cached = saved.find(sameItem(item, garden));
  const isPdf = item.viewer === "pdf";
  const isMedia = item.viewer === "video" || item.viewer === "audio";
  const isImage = item.viewer === "image" && item.mime !== "image/svg+xml";
  const canAsk = !local && client.writable && canAttach(item) && !!(loaded?.preview.text || isImage || isPdf);
  const askHere=useAskHere({garden});
  const [range,select]=useState<Highlight>();
  const selectable=!local && askHere.enabled;
  const askPassage=(highlight:Highlight,mode?:"inline"|"chat",origin?:Origin)=>{
    if(!selectable || !highlight.text.trim())return;
    const sourceMessageId=(isPdf?"pdf:":"quartz:")+uuid()+(isPdf?":page:"+currentPage.current:"");
    const sourceTitle=displayName(item)+(isPdf?" · Page "+currentPage.current:"");
    const sourcePageSlug=item.path.replace(/\.md$/i,"");
    askHere.ask({anchor:{sourceMessageId,sourceTitle,sourcePageSlug},body:isPdf?highlight.text:loaded?.preview.text ?? "",highlight},mode,origin);
    select(undefined);
  };
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load(): Promise<Loaded> {
      let preview: Preview;
      let uri: string | undefined, bytes: Uint8Array | undefined;
      let start = page ?? 1;
      if (local) {
        const snapshot = await loadOffline(garden, item);
        preview = snapshot.record;
        bytes = snapshot.bytes ?? undefined;
        start = page ?? snapshot.record.page ?? 1;
      } else {
        preview = await client.get<Preview>("preview" + query, signal);
        if (!home?.sourceViewers && preview.text) {
          const resolve=legacySource(item,preview.text,garden.slug);
          if(resolve){
            const index=await client.get<{items:Item[]}>("garden?garden="+encodeURIComponent(garden.slug),signal,true);
            const original=resolve(index.items);
            if(original && !signal.aborted)replace({screen:"file",garden,item:original,page});
          }
        }
        if (isPdf) {
          start = page ?? (await client.get<{ page: number }>("page" + query, signal)).page;
          if (!client.encrypted) uri = await client.reader(query, start);
        }
        if (isMedia) {
          const stream=home?.mediaSegments && client.encrypted && (preview.item.size>8*1024*1024 ||
            (!!item.sourceNote && (item.viewer==="video" || Platform.OS!=="web")) || /\.(webm|mkv|avi|flac|ogg|opus)$/i.test(item.name));
          if(stream){
            try{return {preview,page:start,stream:await client.mediaInfo(query,signal)};}
            catch(error){if(signal.aborted || preview.item.size>24*1024*1024)throw error;}
          }
          return {preview,page:start,...await client.playback(query,preview.item.size,signal)};
        }
        if (isImage && preview.item.size <= maxSaved) bytes = await client.bytes(query, signal);
      }
      return { page: start, preview, uri, bytes, image: isImage && bytes ? asData(bytes, item.mime) : undefined };
    }
    setError("");
    setBusy(true);
    void load().then(result => {
      if (!signal.aborted) { currentPage.current = result.page; setLoaded(result); }
    }).catch(e => { if (!signal.aborted) setError(problem(e)); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [client, query, garden, item, local, isPdf, isMedia, isImage, page, seq]);

  const onPage = useCallback((next: number) => {
    if (!Number.isSafeInteger(next) || next <= 0 || next === currentPage.current) return;
    currentPage.current = next;
    if (local || cached) {
      void saveOfflinePage(client.connection.device.id, garden, item, next)
        .catch(() => setError("Could not save this page on your device."));
    }
    if (local || !client.writable) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void client.send("progress" + query, { page: next }).catch(() => setError("Could not sync your reading position."));
    }, 450);
  }, [client, local, query, cached, garden, item]);
  const pdfError = useCallback(() => setError("Couldn’t open the PDF. Try again or download it."), []);
  const mediaError = useCallback(() => setError(copy.current
    ? "The device couldn’t decode the original. Try sharing it with another player."
    : "Playback couldn’t start. Retry the stream or open a copy."), []);
  async function act(task: () => Promise<void>) {
    if (busy) return;
    setError("");
    setBusy(true);
    try { await task(); } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!loaded) return;
    if (loaded.preview.item.size > maxSaved) throw new Error("Offline copies are limited to 24 MB. Download the original instead.");
    const bytes = loaded.bytes ?? await client.bytes(query);
    await saveOffline(client.connection.device.id, { ...loaded.preview, garden, saved: Date.now(), page: currentPage.current }, bytes);
    await updateSaved();
    setOffers(false);
  }
  async function remove() {
    await removeOffline(client.connection.device.id, garden, item);
    await updateSaved();
    setOffers(false);
    if (local) back();
  }
  async function editCell(sheet:Sheet,row:number,col:number,value:string) {
    const original=loaded?.preview;
    if(local || !client.writable || !original?.editableBody || !original.baseRevision || !sheet.source)
      throw Error("Reopen this worksheet before editing.");
    const content=updateCell(original.editableBody,sheet,row,col,value);
    await client.send("edit"+query,{baseRevision:original.baseRevision,content});
    const preview=await client.get<Preview>("preview"+query);
    setLoaded({preview,page:1});
  }
  async function playCopy(){
    const controller=new AbortController();
    transfer.current=controller;
    try{
      const preview=loaded?.preview ?? await client.get<Preview>("preview"+query,controller.signal);
      const {size,revision}=preview.item;
      setProgress("Preparing a local copy…");
      const file=await playbackCopy({name:item.name,mime:item.mime,size,signal:controller.signal,
        read:(begin,end,signal)=>client.range(query+"&rev="+revision,begin,end,signal),
        progress:(written,total)=>setProgress("Preparing · "+Math.floor(written/total*100)+"%")});
      if(controller.signal.aborted){file.remove();return;}
      copy.current?.remove();
      copy.current=file;
      setLoaded({preview,page:1,source:{uri:file.uri}});
    }finally{
      transfer.current=null;setProgress("");
    }
  }
  async function download() {
    if(activeSheet){
      const name=activeSheet.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_").slice(0,110) || "Sheet";
      return exportBytes(new TextEncoder().encode(sheetCsv(activeSheet)),name+".csv","text/csv");
    }
    if (local && !loaded?.bytes) throw new Error("Reconnect to download the original file.");
    if (loaded?.bytes) return exportBytes(loaded.bytes, item.name, item.mime);
    const controller = new AbortController();
    transfer.current = controller;
    try {
      const source = await client.original(query);
      if (controller.signal.aborted) return;
      if (!source) {
        const original=loaded?.preview.item ?? item;
        setProgress("Downloading original…");
        await exportParts({name:item.name,mime:item.mime,size:original.size,signal:controller.signal,
          read:(begin,end,signal)=>client.range(query+"&rev="+original.revision,begin,end,signal),
          progress:(written,total)=>setProgress("Downloading · "+Math.floor(written/total*100)+"%")});
      } else {
        if (Platform.OS !== "web") setProgress("Downloading original…");
        await exportOriginal(source, item.name, item.mime, controller.signal, (written, total) => {
          if (controller.signal.aborted) return;
          setProgress(total > 0 ? "Downloading · " + Math.min(100, Math.floor(written / total * 100)) + "%" : formatSize(written));
        });
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      transfer.current = null;
      setProgress("");
    }
  }
  async function navigate(path: string) {
    const url=webTarget(path);
    if(url){open({screen:"web",url});return;}
    const items = local ? saved.filter(r => r.garden.slug === garden.slug).map(r => r.item) :
      (await client.get<{ items: Item[] }>("garden?garden=" + encodeURIComponent(garden.slug), undefined, true)).items;
    const target = related(items, path, item.path);
    if (!target) throw new Error(local ? "Save that linked file first." : "The linked item was not found in this Garden.");
    open({ screen: "file", garden, item: target, local, page: target.viewer === "pdf" ? linkedPage(path) : undefined });
  }
  return <Page loading={busy}>
    <Top back={back} title={displayName(item)} detail={gallery?"Saved page images":local ? "Offline copy" : activeSheet?"Saved sheets · "+garden.name:garden.name}
      right={!gallery && (cached || item.size<=maxSaved) ? <Round icon={cached ? BookmarkCheck : Bookmark} label={cached ? "Manage offline copy" : "Save offline"}
        onPress={() => cached ? setOffers(!offers) : void act(save)} disabled={!loaded || busy} />:undefined} />
    {gallery && <PageControls type="Page" {...gallery}/>}
    {item.missingOriginal && <View style={{paddingHorizontal:18,paddingVertical:6}}>
      <Label size={14} tone="dim">The original file is unavailable on this computer. Showing the saved notes.</Label>
    </View>}
    {item.needsSharingUpdate && <View style={{paddingHorizontal:18,paddingVertical:6}}>
      <Label size={14} tone="dim">Restart mobile sharing on your computer to play this recording.</Label>
    </View>}
    {!!progress && <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 18, paddingBottom: 8 }}>
      <Label tone="dim" style={{ flex: 1 }} size={14}>{progress}</Label>
      <Button title="Cancel" compact kind="quiet" onPress={() => transfer.current?.abort()} />
    </View>}
    {!!error && <View style={{ paddingHorizontal: 18 }}>
      <Notice text={error} retry={() => { copy.current?.remove();copy.current=null;setLoaded(undefined);retry(v => v + 1); }} />
      {isMedia && !local && Platform.OS!=="web" && client.encrypted && !copy.current &&
        <Button compact kind="secondary" title={"Play local copy · "+formatSize(item.size)} disabled={busy} onPress={()=>void act(playCopy)}/>}
      {!local && cached && <Button kind="secondary" title="Open saved copy" onPress={() => replace({ screen: "file", garden, item, local: true })} />}
    </View>}
    {(offers || (local && status === "connected")) && <View style={{ paddingHorizontal: 16, paddingBottom: 8, gap: 4 }}>
      {local && status === "connected" && <Button icon={ExternalLink} title="Open live original" kind="secondary" compact
        onPress={() => replace({ screen: "file", garden, item })} />}
      {offers && <View style={{ gap: 5 }}>
        {!local && <Button title="Update offline copy" kind="secondary" onPress={() => act(save)} />}
        <Button compact icon={Trash2} title="Remove from this device" kind="danger" onPress={() => act(remove)} />
      </View>}
    </View>}
    {loaded && isPdf ? <PdfPreview uri={loaded.uri} bytes={loaded.bytes} page={loaded.page} onPage={onPage} onError={pdfError}
      range={!local && client.encrypted ? {size:loaded.preview.item.size,read:(begin,end,signal)=>
        client.range(query+"&rev="+loaded.preview.item.revision,begin,end,signal)} : undefined}
      onSelection={selectable?(range,mode)=>mode && range ? askPassage(range,mode):select(range):undefined}/> :
      loaded?.stream ? <StreamPreview info={loaded.stream} query={query} title={displayName(item)} onError={mediaError}/> :
      loaded && isMedia ? <MediaPreview item={item} source={loaded.source} bytes={loaded.bytes} onError={mediaError} /> :
      loaded?.image ? <ScrollView style={{ flex: 1 }} minimumZoomScale={1} maximumZoomScale={5}
        contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 12 }}>
        <Image accessibilityLabel={item.name} resizeMode="contain" source={{ uri: loaded.image }} style={{ flex: 1, width: "100%", minHeight: 300 }} />
      </ScrollView> : loaded?.preview.text!=null && (savedSheets || ["table","document","spreadsheet","presentation","affine"].includes(item.viewer)) ?
        <OfficePreview preview={loaded.preview} navigate={href=>void act(()=>navigate(href))} highlight={selectable?select:undefined}
          savedSheets={savedSheets} activeSheet={savedSheets?sheetIndex:undefined} onSheetChange={savedSheets?setSheetIndex:undefined}
          editCell={savedSheets && !local && client.writable && loaded.preview.baseRevision && loaded.preview.editableBody?editCell:undefined}
          select={selectable?(block,origin)=>askPassage({text:block},origin?"inline":undefined,origin):undefined}/> : <Body>
        {loaded?.preview.text != null ? <>
          {loaded.preview.truncated && <Label size={13} tone="amber">Partial preview · Download to see the complete file</Label>}
          <View style={{ paddingTop: 12 }}>
            <SelectionArea onHighlight={selectable?select:undefined}>
            {item.viewer==="markdown" ?
              <Markdown text={loaded.preview.text} navigate={href => void act(() => navigate(href))}
                select={selectable?(block,origin)=>askPassage({text:block},origin?"inline":undefined,origin):undefined}/> :
              <Label selectable={!selectable || Platform.OS==="web"} style={{ fontFamily: mono, lineHeight: 23 }} size={14}
                onLongPress={selectable && Platform.OS!=="web"?()=>askPassage({text:loaded.preview.text!}):undefined}>{loaded.preview.text}</Label>}
            </SelectionArea>
          </View>
        </> : loaded && <View style={{ alignItems: "center", paddingTop: 32 }}>
          <ItemIcon item={item} size={76} />
          <Empty icon={Download} title={item.name} detail={formatSize(item.size) + " · Open this file in another app."} />
        </View>}
      </Body>}
    <GlassSurface radius={Platform.OS === "ios" ? 27 : 16} style={{ flexDirection: "row", alignItems: "center", gap: 6, margin: 12,
      padding: 4, marginBottom: Math.max(10, insets.bottom) }}>
      {selectable && range?.text.trim() ? <View style={{flex:1,alignItems:"center"}}>
        <PassageActions ask={(mode,origin)=>askPassage(range,mode,origin)}/>
      </View> : <>
      {canAsk ? <>
        <View style={{ flex: 1 }}><Button compact kind="quiet" icon={MessageCirclePlus} title="Ask Bread"
          onPress={() => open({ screen: "chat", garden, file: item })} /></View>
        <View style={{ width: 1, height: 24, backgroundColor: t.line }} />
      </> :
        <Label size={13} style={{ marginLeft: 12, flex: 1, color: t.dim }}>{activeSheet ? activeSheet.rows.length+" rows" : formatSize(item.size)+" · "+(local ? "Saved" : "Original")}</Label>}
      {activeSheet && <Button compact kind="quiet" icon={FileText} title="Notes"
        onPress={()=>open({screen:"file",garden,item:{...item,notesOnly:true},local})}/>}
      {!local && item.sourceNote && <Button compact kind="quiet" icon={FileText} title={isMedia?"Transcript":"Notes"}
        onPress={()=>open({screen:"file",garden,item:{...item.sourceNote!,notesOnly:true}})}/>}
      {!activeSheet && !local && client.writable && loaded?.preview.baseRevision &&
        <Round bare icon={SquarePen} label="Edit note" disabled={busy}
          onPress={() => replace({ screen: "note", garden, editing: loaded.preview })} />}
      <Round bare icon={Platform.OS === "web" ? Download : Share} label={activeSheet ?
        (Platform.OS === "web" ? "Download sheet as CSV" : "Share sheet as CSV") :
        (Platform.OS === "web" ? "Download original" : "Share original")}
        onPress={() => act(download)} disabled={busy} />
      </>}
    </GlassSurface>
    {askHere.sheet}
  </Page>;
}
