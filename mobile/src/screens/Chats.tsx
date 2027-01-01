import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Keyboard, Platform, ScrollView, TextInput, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ArrowDown, ArrowUp, Check, Code2, FileText, FolderOpen, ListChecks, History, MessageCircle,
  ChevronDown, AtSign, Settings2, LayoutGrid, Paperclip, Plus, Sparkles, Square, SquarePen, X } from "lucide-react-native";
import { BotAvatar } from "../components/BotAvatar";
import { BotMentions, BotReferences } from "../components/BotChat";
import { mentionQueryAt } from "../lib/bot-model";
import type { Team, Choice, Garden, Item, Message, Passage, Route, Thread } from "../types";
import { useAskHere } from "../components/AskHere";
import { OriginButton, type Origin } from "../components/Presentation";
import { Quote } from "../components/Passage";
import { partitionConversation, type SideThread } from "../lib/passages";
import { webTarget } from "../lib/web-target";
import { useResource, useScreenFocus, useSession } from "../lib/session";
import { bodyFont, continuous, dark, lift, useTheme } from "../lib/theme";
import { displayName, linkedPage, related } from "../lib/library";
import { uuid } from "../lib/platform";
import { ClientError, problem } from "../lib/client";
import { Button, Label, Notice, Page, Press, Round, Row, Segments, Top } from "../components/ui/controls";
import { IntelligenceSheet } from "../components/IntelligenceSheet";
import { useChatDraft } from "../lib/useChatDraft";
import { useIntelligence } from "../lib/intelligence";
import { mobileFileLimit, mobileImageBudget } from "../lib/attachment-types";
import { chatTimeSeparatorLabels } from "../lib/chat-time-separators";
import { broskiFeelingForPrompt } from "../lib/motion-stage";
import { ChatGreeting } from "../components/ChatGreeting";
import { Bubble } from "../components/MessageBubble";
import { GlassSurface } from "../components/ui/GlassSurface";

type Turn = { text: string; clientId: string; superAgent: boolean; file?: string; fileGarden?: string; fileRevision?: number;
  files?: Array<{id:string; garden:string; revision:number}>;
  codeMode?: string; regenerate?: string; textSelection?:Passage } & Partial<Choice>;
type Attachment = {item:Item; source:Garden};

function InlineLink({entry,reopen}:{entry:SideThread;reopen:(anchor:Passage,seed:Message[],origin?:Origin)=>void}) {
  const t=useTheme();
  const question=entry.turns.find(m=>m.role==="user")?.text ?? entry.anchor.quote;
  return <OriginButton label={"Ask here · "+question} onPress={origin=>reopen(entry.anchor,entry.turns,origin)}
    style={{flexDirection:"row",minHeight:44,paddingHorizontal:12,paddingVertical:8,borderLeftWidth:2,borderLeftColor:t.amber,
      marginBottom:10,alignItems:"center",gap:9,backgroundColor:t.amber+"11",borderRadius:6}}>
    <MessageCircle size={16} color={t.amber}/>
    <View style={{flex:1,gap:2}}>
      <Label size={13} tone="amber" bold numberOfLines={1}>{entry.anchor.sourceTitle || "Ask here"}{entry.turns.some(m=>m.active)?" · Thinking…":""}</Label>
      <Label size={15} numberOfLines={2}>{question}</Label>
    </View>
  </OriginButton>;
}

export function ChatScreen({ id: original, bot:initialBot, garden, file, coding, starred, passage:initialPassage, prompt }: Extract<Route, { screen: "chat" }>) {
  const { client, home, refresh, back, open, replace, tasks, status } = useSession();
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const focused = useScreenFocus();
  const [keyboard, setKeyboard] = useState(false);
  const selection = useIntelligence();
  const { width, fontScale } = useWindowDimensions();
  const input = useRef<React.ComponentRef<typeof TextInput>>(null);
  const [inputHeight, setHeight] = useState(42);
  const linking = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    if (!focused) { setKeyboard(false); return; }
    const on = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow", () => setKeyboard(true));
    const off = Keyboard.addListener(Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide", () => setKeyboard(false));
    return () => { on.remove(); off.remove(); linking.current?.abort(); };
  }, [focused]);
  const [id, setId] = useState(original);
  const [text, setText] = useChatDraft(client.connection.device.id, client.writable ? id : undefined);
  const team = useResource<Team>(home?.bots ? "bots" : null,30000);
  const bot = (id && team.data?.bots.find(item=>item.chatId===id)) || initialBot;
  const [caret, point]=useState<number>();
  const [hiddenMention, hideMention]=useState(false);
  const [passage,attach]=useState(initialPassage);
  const initialized=useRef(false);
  useEffect(()=>{
    if(initialized.current || !(initialPassage || prompt))return;
    initialized.current=true;
    if(prompt)setText(prompt);
    requestAnimationFrame(()=>input.current?.focus());
  },[prompt,initialPassage,setText]);
  const [superAgent, setSuperAgent] = useState(false);
  const [menu, setMenu] = useState<"add" | "actions" | "model" | null>(null);
  const close = useCallback(() => setMenu(null), []);
  function show(which:"add" | "actions" | "model") {
    Keyboard.dismiss();
    if (which === "model") selection.list.refresh();
    setMenu(menu === which ? null : which);
  }
  const [code, setCode] = useState(coding && garden?.coding ? "Plan" : "");
  const [confirm, setConfirm] = useState(false);
  const [files,setFiles] = useState<Attachment[]>(file && garden ? [{item:file,source:garden}] : []);
  const attached = files[0]?.item;
  const source = files[0]?.source;
  const limit = Math.min(mobileFileLimit, home?.attachmentLimit ?? 1);
  const fileStrip = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const [inFlight, setInFlight] = useState<Turn>();
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [anchors, setAnchors] = useState<string[]>([]);
  const before = anchors.at(-1);
  const [running, setRunning] = useState(false);
  const [jump, showJump] = useState(false);
  const nearBottom = useRef(!starred);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const flight = useRef(false);
  const anchor = starred ? "&starred=" + encodeURIComponent(starred) : before ? "&before=" + encodeURIComponent(before) : "";
  const thread = useResource<Thread>(id ? "thread?id=" + encodeURIComponent(id) + anchor : null,
    before || starred ? 0 : running || inFlight ? 900 : 6200);
  const all=thread.data?.messages;
  const {visible:messages,groups}=useMemo(()=>starred ? {visible:all ?? [],groups:[]} : partitionConversation(all ?? []),[all,starred]);
  const attachedTo=(m:Message,g:SideThread)=>m.role==="assistant" && (g.anchor.sourceMessageId===m.id ||
    !!m.clientId && [m.clientId,"client:"+m.clientId+":assistant"].includes(g.anchor.sourceMessageId));
  const separators = useMemo(() => chatTimeSeparatorLabels(messages.map(m=>({createdAt:m.created}))),[messages]);
  const active = messages.some(message => message.active);
  const questions = tasks?.questions.filter(q => q.chat === id && id) ?? [];
  const pending = questions.length;
  const permission=questions.some(q=>q.kind==="approval" || q.kind==="permission");
  const accepted = !!inFlight && messages.some(m => m.clientId === inFlight.clientId);
  useEffect(() => { setRunning(active); }, [active]);
  useEffect(() => {
    if (accepted) { setInFlight(undefined); setError(""); setFiles([]); attach(undefined); }
  }, [accepted]);
  function bottom() { nearBottom.current = true; scroll.current?.scrollToEnd({ animated: false }); showJump(false); }
  function goToPage(next: string[]) {
    nearBottom.current = next.length >= anchors.length || next.length === 0;
    showJump(false);
    setAnchors(next);
  }
  async function send(retry?: Turn) {
    if (!selection.restored) return;
    if (selection.unavailable) { show("model"); return; }
    const turn = retry ?? { ...selection.override, text: text.trim(), clientId: "mobile-" + uuid(), superAgent, textSelection:passage,
      ...(files.length > 1 ? {files:files.map(({item,source}) => ({id:item.id, garden:source.slug, revision:item.revision}))}
        : {file:attached?.id, fileGarden:source?.slug, fileRevision:attached?.revision}),
      codeMode: code ? code.toLowerCase() : undefined };
    if (!client.writable || !turn.text || flight.current || active) return;
    if (!retry && code === "Implement" && !confirm) { setConfirm(true); return; }
    setConfirm(false);
    close();
    flight.current = true;
    setSending(true);
    setInFlight(turn);
    setError("");
    if (!retry) setText("");
    bottom();
    try {
      let chat = id;
      if (!chat) {
        chat = (await client.send<{ id: string }>("chat", { title: turn.text.slice(0, 90), garden: garden?.slug })).id;
        setId(chat);
        replace({ screen: "chat", id: chat, garden });
      }
      const result = await client.send<{ accepted: boolean }>("send", { id: chat, ...turn });
      if (!result.accepted) setInFlight(undefined);
      setFiles([]);
      attach(undefined);
      void refresh();
    } catch (e) {
      setError(problem(e));
      if (turn.regenerate || (e instanceof ClientError && [400,409,422,503].includes(e.status))) {
        if (!turn.regenerate) setText(turn.text);
        setInFlight(undefined);
        if (e instanceof ClientError && e.status === 409) selection.list.refresh();
      }
    }
    finally {
      setSending(false);
      flight.current = false;
      thread.refresh();
    }
  }
  async function stop() {
    if (!id || stopping) return;
    setStopping(true);
    setError("");
    try { await client.send("abort", { id }); thread.refresh(); void refresh(); }
    catch (e) { setError(problem(e)); }
    finally { setStopping(false); }
  }
  const editable = client.writable && !sending && !inFlight && !before && !starred;
  const chatGarden = id ? home?.chats.find(c => c.id === id)?.garden : undefined;
  const repository = garden ?? (chatGarden === home?.spaces?.slug ? home?.spaces : home?.gardens.find(g => g.slug === chatGarden));
  const canCode = repository?.coding && !attached && !passage;
  const askHere=useAskHere({id,garden:repository,after:thread.refresh,attach:(value,draft)=>{
    if(before)goToPage([]);
    attach(value);setCode("");setSuperAgent(false);setConfirm(false);close();
    if(draft)setText(previous=>previous.trim()?previous.trimEnd()+"\n\n"+draft:draft);
    requestAnimationFrame(()=>input.current?.focus());
  }});
  const typing = text ? broskiFeelingForPrompt(text) ?? undefined : undefined;
  const compact = Math.min(width,680) / fontScale < 352;
  const stripWidth = Math.max(150, Math.min(width - 2 * Math.max(insets.left, insets.right), Platform.OS === "web" ? 680 : width) - 40);
  const chipWidth = Math.floor((stripWidth - 6) / 2);
  function chooseFile(scope?: Garden) {
    Keyboard.dismiss();
    close();
    open({ screen: "library", picker: { source: scope, onSelect: (item, selected) => {
      const others = limit === 1 ? [] : files.filter(f => f.item.id !== item.id || f.source.slug !== selected.slug);
      const next = [...others,{item,source:selected}];
      if (next.length > limit) { setError("Choose up to " + limit + " files."); return; }
      if (next.reduce((n, f) => n+(f.item.viewer === "image" ? f.item.size : 0),0) > mobileImageBudget) {
        setError("Attach up to 12 MB of images at a time.");
        return;
      }
      setFiles(next); setCode(""); setConfirm(false); setError("");
    } } });
  }
  const followLink = useCallback(async (href: string) => {
    const url=webTarget(href);
    if(url) {open({screen:"web",url});return;}
    if (!repository) {setError("Open this link in its garden.");return;}
    linking.current?.abort();
    const controller = new AbortController();
    linking.current = controller;
    try {
      const { items } = await client.get<{ items: Item[] }>("garden?garden=" + encodeURIComponent(repository.slug), controller.signal, true);
      if (controller.signal.aborted) return;
      const target = related(items, href);
      if (!target) throw new Error("Couldn’t find a unique match for that link in this garden.");
      setError("");
      open({ screen: "file", garden: repository, item: target, page: linkedPage(href) });
    } catch (e) { if (!controller.signal.aborted) setError(problem(e)); }
  }, [client, repository, open]);
  const quote = useCallback((answer: string) => {
    const quote = answer.trim().slice(0,4000).split("\n").map(line=>"> "+line).join("\n");
    setText(current => (current ? current+"\n\n" : "") + quote + "\n\n");
    close();
    requestAnimationFrame(()=>input.current?.focus());
  },[close,setText]);
  const star = useCallback(async (message:Message) => {
    if (!id) return;
    await client.send("star",{id, message:message.id, starred:!message.starred});
    if (starred && message.starred) { back(); return; }
    thread.refresh();
  },[client,id,thread.refresh,starred,back]);
  const controls = {width:44,height:44,alignItems:"center",justifyContent:"center"} as const;
  // One calm field: the tools are plain glyphs, only Send is a filled shape.
  const disc = {width:36,height:36,alignItems:"center",justifyContent:"center",borderRadius:18} as const;
  const folder = repository?.name;
  const latest = messages.at(-1);
  const responding = (!!inFlight || latest?.role === "user") && !error && !active &&
    (!!inFlight && !accepted || running && !!latest);
  const canSend = editable && !!text.trim() && status !== "offline" && selection.restored;
  const showLevel = !!home?.intelligence;
  const pillWidth = selection.caption === "Extra high" ? 102 : selection.caption === "Medium" ? 88 : 75;
  const room = (Math.min(width,680)-30-(compact || code || passage ? 47:91)-(showLevel?pillWidth+51:48))/fontScale;
  const wide = /\n/.test(text) || text.length > Math.max(6, Math.floor(room/9));
  const expanding = wide || compact && fontScale > 1.15;
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || !input.current || !expanding) return;
    const elem = input.current as unknown as HTMLTextAreaElement;
    const height = elem.style.height;
    elem.style.height = "1px";
    const content = elem.scrollHeight;
    elem.style.height = height;
    setHeight(Math.min(152, Math.max(44, content)));
  }, [expanding,text,width,fontScale]);
  const menuItems = menu === "actions" || (compact && menu === "add");
  const working = active && !before;
  const mention = editable && !hiddenMention && !code && !menu && team.data && text.includes("@") ? mentionQueryAt(text,caret) : null;
  function insertMention(handle?:string) {
    const pos = Math.min(text.length,caret ?? text.length);
    const start=handle && mention ? mention.start : pos;
    const end=handle && mention ? mention.end : pos;
    const token=(start && !/\s/.test(text[start-1])?" ":"")+"@"+(handle ? handle+" " : "");
    const next=start+token.length;
    close(); hideMention(false);
    setText(text.slice(0,start)+token+text.slice(end));
    point(next);
    requestAnimationFrame(()=>{
      input.current?.focus();
      if (Platform.OS==="web") (input.current as unknown as HTMLTextAreaElement)?.setSelectionRange?.(next,next);
      else input.current?.setSelection(next,next);
    });
  }
  return <Page keyboard loading={thread.loading || stopping}>
    <Top back={back} leading={bot?.avatar && <BotAvatar size={35} avatar={bot.avatar}/>} title={bot?.name || thread.data?.title || home?.chats.find(c=>c.id===id)?.title || (id ? "Chat" : folder || "New chat")}
      detail={starred ? "Starred" : bot?.archived ? "Saved bot chat" : bot?.handle ? "@"+bot.handle : id ? folder : undefined} seamless
      right={!starred && <View style={{ flexDirection:"row" }}>
        {bot && !bot.archived && !bot.primary && client.writable && <Round bare icon={Settings2} label={"Edit "+bot.name}
          onPress={()=>open({screen:"bot-editor",id:bot.id})}/>}
        {(repository || !id) && <Round bare icon={History} label="Chat history" onPress={() => open(repository ? {screen:"workspace",garden:repository} : {screen:"history"})} />}
        {id && client.writable && <Round bare icon={SquarePen} label="New chat" onPress={() => open({screen:"chat", garden:repository})} />}
      </View>} />
    {id && bot && !starred && !before && !keyboard && <BotReferences chat={id}/>}
    <View style={{ flex: 1, minHeight: 0 }}>
      <ScrollView key={starred || before || "current"} ref={scroll} keyboardShouldPersistTaps="handled" style={{ flex: 1 }} keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="never" showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 1, paddingBottom: 10, flexGrow: 1 }}
        onContentSizeChange={() => { if (nearBottom.current) bottom(); }} onLayout={() => { if (nearBottom.current) bottom(); }}
        onTouchStart={()=>{ if (menu && menu!=="model") close(); }}
        onScroll={({ nativeEvent: e }) => {
          nearBottom.current = e.contentSize.height - e.layoutMeasurement.height - e.contentOffset.y < 95;
          showJump(!nearBottom.current);
        }} scrollEventThrottle={120}>
        {thread.data?.earlier && all?.length ? <Button title="Earlier messages" kind="quiet"
          disabled={sending || !!inFlight} onPress={() => goToPage([...anchors, all[0].id])} /> : null}
        {!starred && !all?.length && !passage && !inFlight && !thread.error && !thread.loading &&
          <View style={{ flexGrow:1,alignItems:"center",justifyContent:"center",paddingBottom:keyboard?12:90,paddingTop:12 }}>
            {!client.writable ? <Label tone="dim">No messages yet</Label> :
             code ? <Label title size={25} tone="heading">{code === "Review" ? "What should we review?" : "What should we build?"}</Label> :
             bot?.avatar ? <View style={{gap:10,alignItems:"center",paddingHorizontal:18}}>
               <BotAvatar size={84} avatar={bot.avatar}/>
               <Label title size={26} tone="heading">{bot.name}</Label>
               {!!bot.description && <Label size={16} tone="dim" style={{textAlign:"center"}}>{bot.description}</Label>}
             </View> :
             <ChatGreeting garden={repository} />}
          </View>}
        {messages.map((m,i) => {
          const previous = messages[i-1];
          const regenerate = editable && !attached && !passage && !text.trim() && !code && !active && status === "connected" &&
            m.canRegenerate && previous?.role === "user" && i === messages.length-1;
          const last = i === messages.length-1 && !inFlight;
          const canSelect = askHere.enabled && !starred && !sending && !inFlight && !code && !m.active;
          return <View key={m.id}><Bubble message={m} bot={m.respondent ? team.data?.bots.find(item=>item.id===m.respondent) : bot} last={last} waiting={!!pending && m.active} permission={permission && m.active}
            onExpand={()=>{nearBottom.current=false;}} separator={separators[i]}
            prompt={previous?.role === "user" && m.active ? previous.text : undefined} typing={last ? typing : undefined}
            navigate={followLink} ask={canSelect?askHere.ask:undefined}
            reply={!home?.textSelection && editable && !active && !code ? quote : undefined}
            star={client.writable && id ? star : undefined} retry={regenerate ? () => void send({
              ...selection.override,text:previous.text,superAgent,clientId:"mobile-"+uuid(),regenerate:m.id
            }) : undefined} />
            {groups.filter(g=>attachedTo(m,g)).map(g=><InlineLink key={g.anchor.id} entry={g} reopen={askHere.reopen}/>)}
          </View>;
        })}
        {groups.filter(g=>!messages.some(m=>attachedTo(m,g))).map(g=><InlineLink key={g.anchor.id} entry={g} reopen={askHere.reopen}/>)}
        {inFlight && !inFlight.regenerate && !accepted && <Bubble message={{role:"user",text:inFlight.text,status:error?"failed":"pending",
          textSelection:inFlight.textSelection,files: files.map(f => f.item.name), updated:"",id:"draft",steps:[],clientId:inFlight.clientId,active:false}}
          retry={()=>void send(inFlight)} />}
        {responding && <Bubble last bot={bot} prompt={inFlight?.text} message={{ role:"assistant", text:"", status:"pending",
          updated:"", id:"awaiting", steps:[],clientId:"",active:true}} />}
        <Notice text={thread.error} retry={thread.refresh} />
        <Notice text={error} />
        {error && inFlight && <Button compact title="Edit message" kind="quiet" onPress={() => {
          setText(inFlight.text); setInFlight(undefined); setError("");
        }} />}
      </ScrollView>
      {jump && !before && !starred && <View style={[{ alignSelf: "center", marginTop: -50, marginBottom: 6, borderRadius: 22 },
        // UIKit draws its own glass disc. Elsewhere the arrow needs a surface to stay legible over the answer.
        Platform.OS === "ios" ? null : { backgroundColor: t.composer, borderWidth: 1, borderColor: t.line, ...lift(t, "0 2px 8px #25372618") }]}>
        <Round label="Latest message" icon={ArrowDown} onPress={bottom} />
      </View>}
      {!!pending && !starred && <Button kind="secondary" title="Bread needs your input" icon={ListChecks} onPress={() => open({ screen: "tasks" })} />}
      <View testID="chat-composer" style={{ paddingHorizontal: 12, paddingTop: 4,
        paddingBottom: keyboard ? 7 : Math.max(12, insets.bottom + (Platform.OS === "android" ? 10 : 0)) }}>
        {starred ? <Button kind="secondary" title="Open chat" onPress={() => {
          nearBottom.current = true;
          replace({screen:"chat", id, garden:repository});
        }}/> : before ? <View style={{ flexDirection: "row", gap: 8 }}>
          {anchors.length > 1 && <View style={{ flex: 1 }}><Button compact title="Newer messages" kind="secondary"
            onPress={() => goToPage(anchors.slice(0, -1))} /></View>}
          <View style={{ flex: 1 }}><Button title="Latest messages" icon={ArrowDown} compact onPress={() => goToPage([])} /></View>
        </View> : client.writable ? <>
          {mention && team.data && <BotMentions bots={team.data.bots} query={mention.query}
            pick={insertMention} dismiss={()=>hideMention(true)}/>}
          {(menu === "actions" || menu === "add") && <GlassSurface radius={18} fallbackColor={t.composer}
            style={{...continuous,paddingHorizontal:16,paddingVertical:6,marginBottom:8, borderColor:t.line}}>
            {menu === "add" && !code && <>
              <Label size={13} tone="muted" bold style={{marginTop:7}}>Add</Label>
              {home?.bots && <Row title="Mention a bot" icon={<AtSign size={18} color={t.dim}/>} onPress={()=>insertMention()}/>}
              {limit > 1 && files.length === limit ? <Label size={15} style={{marginVertical:10}}>Up to {limit} files per message</Label> : <>
              {(home?.libraryAttachments || repository) && <Row title={attached && limit === 1 ? "Replace file" : "Files and folders"}
                icon={<Paperclip size={18} color={t.dim} />} onPress={()=>chooseFile(repository)}
                last={!home?.spaces || repository?.storage} />}
              {repository && !repository.storage && home?.libraryAttachments && <Row title="All gardens"
                icon={<FolderOpen size={18} color={t.dim}/>} onPress={()=>chooseFile()}/>}
              {home?.libraryAttachments && home.spaces && !repository?.storage &&
                <Row title="From Spaces" icon={<LayoutGrid size={18} color={t.dim} />} onPress={()=>chooseFile(home.spaces)} last/>}
              </>}
            </>}
            {menuItems && !passage && <>
              <Label size={13} tone="muted" bold style={{marginTop:7}}>Use a capability</Label>
              <Row title="Super Agent" icon={<Sparkles size={18} color={t.dim} />} last={!canCode}
                end={superAgent?<Check size={18} color={t.accent}/>:<View/>}
                onPress={()=>{setCode(""); setConfirm(false); setSuperAgent(!superAgent); close();}} />
              {canCode && <Row title="Bread Code" detail={repository.name} icon={<Code2 size={18} color={t.dim}/>}
                end={code?<Check size={18} color={t.accent}/>:<View/>} last
                onPress={()=>{setCode(code?"":"Plan");setSuperAgent(false);setConfirm(false);close();}} />}
            </>}
          </GlassSurface>}
          <View style={{borderRadius:27,...lift(t,"0 3px 12px #25372618")}}>
          <GlassSurface radius={27} fallbackColor={t.composer} tintColor={t === dark ? t.composer+"80" : "#ffffff45"}
            style={{padding:5,borderWidth:1,borderColor:t.line}}>
            {passage && !inFlight && <View style={{marginLeft:9,marginTop:5,marginRight:4}}>
              <Quote compact reference={passage} remove={()=>attach(undefined)}/>
            </View>}
            {superAgent && <View style={{flexDirection:"row",alignItems:"center",paddingLeft:13,gap:7}}>
              <Sparkles size={15} color={t.sage}/><Label size={14} tone="accentInk" bold style={{flex:1}}>Super Agent</Label>
              <Round bare icon={X} label="Turn off Super Agent" onPress={()=>setSuperAgent(false)} />
            </View>}
            {!!code && <View style={{ paddingHorizontal: 11,paddingBottom:4 }}>
              <View style={{flexDirection:"row",alignItems:"center",gap:7}}><Code2 size={17} color={t.sage}/>
                <Label size={14} bold style={{flex:1}}>Bread Code</Label>
                <Round bare icon={X} label="Close Bread Code" disabled={!editable} onPress={()=>{setCode("");setConfirm(false);}}/>
              </View>
              <Segments options={["Plan", "Review", "Implement"]} selected={code}
                onChange={choice => { setCode(choice); setConfirm(false); }} />
              <Label size={14} tone={code === "Implement" ? "amber" : "dim"} style={{ marginHorizontal: 5 }}>
                {code === "Implement" ? "Bread Code can modify" : "Read-only task in"} {repository?.name}’s connected repository.
              </Label>
            </View>}
            {attached && <ScrollView ref={fileStrip} horizontal showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled" style={{flexGrow:0,marginHorizontal:5,marginTop:4}}
              contentContainerStyle={{gap:6, flexGrow:1}} onContentSizeChange={()=>fileStrip.current?.scrollToEnd({animated:false})}>
              {files.map(({item,source},index) => <View key={JSON.stringify([source.slug,item.id])}
                style={{flexDirection:"row",alignItems:"center",gap:8,paddingLeft:10,borderRadius:18,
                  ...(files.length > 1 ? {width:chipWidth,backgroundColor:t.card} : {width:stripWidth})}}>
                {(files.length === 1 || chipWidth >= 205) && <FileText size={17} color={t.accentInk}/>}
                <View style={{ flex:1, minWidth:0 }}>
                  <Label numberOfLines={1} size={15}>{displayName(item)}</Label>
                  {source.slug !== repository?.slug && <Label numberOfLines={1} size={13} tone="dim">{source.name}</Label>}
                </View>
                <Round bare icon={X} label={files.length === 1 ? "Remove attachment" : "Remove " + item.name} disabled={!editable}
                  onPress={() => { setFiles(items=>items.filter((_,i)=>i!==index));setError(""); }} />
              </View>)}
            </ScrollView>}
            <View style={{minHeight:44,justifyContent:"center"}}>
              <TextInput ref={input} accessibilityLabel={code ? "Message Bread Code" : "Message "+(bot?.name || "Bread")} multiline editable={editable} value={text}
                onFocus={close}
                onSelectionChange={({nativeEvent:e})=>point(e.selection.end)}
                onContentSizeChange={Platform.OS==="web"?undefined:({nativeEvent:e})=>setHeight(Math.min(152,Math.max(44,Math.ceil(e.contentSize.height))))}
                onChangeText={value=>{setText(value);hideMention(false);setConfirm(false);}} selectionColor={t.accent}
                maxLength={64000} placeholder={status === "offline" ? "Computer offline" : code ? "Describe task…" : !expanding && room < 107 ? "Ask…" : bot && !bot.primary ? "Ask "+bot.name+"…" : "Ask anything."}
                placeholderTextColor={t.muted}
                style={{height:expanding ? inputHeight:44, minWidth:0, fontFamily:bodyFont,color:t.ink,lineHeight:22,fontSize:16,
                  marginLeft:expanding?13:compact||code||passage?47:91,marginRight:expanding?13:showLevel?(pillWidth+51):48,
                  marginBottom:expanding?44:0,paddingVertical:11,paddingHorizontal:0,textAlignVertical:"top"}} />
              <View style={{position:"absolute",left:0,bottom:0,flexDirection:"row",alignItems:"center"}}>
                {!passage && (!compact || code) && <Press label={menu==="actions"?"Close capabilities":"Use a capability"} disabled={!editable}
                  onPress={()=>show("actions")} style={controls}>
                  <View style={disc}>{menu==="actions"?<X size={18} color={t.ink}/>:<Label size={20} tone="dim">/</Label>}</View>
                </Press>}
                {!code && <Press label={menu==="add"?"Close additions":"Add to chat"} disabled={!editable}
                  onPress={()=>show("add")} style={controls}>
                  <View style={disc}>{menu==="add"?<X size={18} color={t.ink}/>:<Plus size={21} strokeWidth={1.7} color={t.dim}/>}</View>
                </Press>}
              </View>
              <View style={{position:"absolute",bottom:0,right:0,flexDirection:"row",alignItems:"center",gap:2}}>
                {showLevel && <Press label="Intelligence" disabled={!editable} onPress={()=>show("model")}
                  style={{height:44,justifyContent:"center"}}>
                  <View style={[disc,{width:pillWidth,paddingHorizontal:7,
                      flexDirection:"row",gap:4}]}>
                    <Label size={14} maxFontSizeMultiplier={1.05} numberOfLines={1} tone="dim" style={{flexShrink:1}}>{selection.caption}</Label>
                    <ChevronDown size={13} color={t.muted}/>
                  </View>
                </Press>}
                <Press label={working ? "Stop response" : confirm ? "Cancel coding task" : "Send message"}
                  disabled={working?stopping:!canSend} onPress={()=>working ? void stop() : confirm ? setConfirm(false) : void send()} style={controls}>
                  <View style={[disc,{backgroundColor:working || canSend ? t.heading : t.selected}]}>
                    {working ? <Square size={13} fill={t.page} color={t.page}/> : confirm ? <X size={17} color={t.page}/> :
                      <ArrowUp size={19} strokeWidth={2} color={canSend?t.page:t.muted}/>}
                  </View>
                </Press>
              </View>
            </View>
            {confirm && <View style={{margin:10}}><Button title="Start task and allow code changes" kind="primary" compact onPress={()=>void send()} /></View>}
          </GlassSurface>
          </View>
        </> : null}
      </View>
    </View>
    {menu === "model" && <IntelligenceSheet selection={selection} close={close}/>}
    {askHere.sheet}
  </Page>;
}
