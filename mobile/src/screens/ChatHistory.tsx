import { useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ChevronDown, ChevronRight, Settings2, FolderOpen, MessagesSquare, Pin, RefreshCw, Search, SquarePen, Star } from "lucide-react-native";
import { Button, Empty, Label, Notice, Page, Press, Round, SearchBox, Segments, Top } from "../components/ui/controls";
import { historyRows, type HistoryEntry } from "../lib/chat-history";
import { matches, when } from "../lib/library";
import { useResource, useSession } from "../lib/session";
import { useTheme } from "../lib/theme";
import { BotAvatar } from "../components/BotAvatar";
import type { Chat, Garden, Starred, Team } from "../types";

export function Chats({ garden, detail = false, showAll = false }: {
  garden?: Garden; detail?: boolean; showAll?: boolean;
}) {
  const { home, open, client, back, tasks, error: homeError, loading: homeLoading } = useSession();
  const [q, setQ] = useState("");
  const [scoped, setScoped] = useState(Boolean(garden) && !showAll);
  const [collapsed,collapse] = useState(false);
  const team = useResource<Team>(home?.bots ? "bots" : null, 18000);
  const history = useResource<{ chats: Chat[] }>("home?history=1", 18000);
  function reload() { history.refresh(); team.refresh(); }
  // Render the account snapshot immediately. A fresh history request is
  // independent of the garden screen and has its own ETag and retry path.
  const chats = history.data?.chats ?? home?.chats;
  const loading = history.loading || (!chats && homeLoading);
  const error = history.error || (!chats && homeError);
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const list = useRef<FlatList<HistoryEntry>>(null);
  const result = useMemo(() => historyRows(chats ?? [], [...(home?.gardens ?? []), ...(home?.spaces ? [home.spaces] : [])],
    q, garden, scoped, team.data?.bots, collapsed), [chats, team.data, collapsed, home?.gardens, home?.spaces, q, garden, scoped]);
  useEffect(() => { list.current?.scrollToOffset({ offset:0, animated:false }); }, [q, result.inGarden]);
  const count = q.trim() ? result.found : result.total;
  const summary = count.toLocaleString() + (count === 1 ? " chat" : " chats");
  const workspace = !!garden && !showAll;
  const newChat = () => open({ screen: "chat", garden: workspace || result.inGarden ? garden : undefined });
  function row(entry: HistoryEntry) {
    if (entry.key === "bots") {
      const manage = () => open({screen:"bots"});
      const toggle = !!result.bots && !q.trim();
      const Chevron = collapsed && toggle ? ChevronRight : ChevronDown;
      return <View style={{flexDirection:"row",alignItems:"center",marginTop:6}}>
        <Press label={toggle ? (collapsed ? "Show bots" : "Hide bots") : "Bots"} onPress={toggle ? ()=>collapse(x=>!x) : manage}
          style={{flexDirection:"row",alignItems:"center",gap:6,flex:1,minHeight:44}}>
          {toggle && <Chevron color={t.dim} size={16}/>}
          <Label accessibilityRole="header" tone="dim" bold size={14}>Bots</Label>
          {!!result.bots && <Label tone="muted" size={13}>{result.bots}</Label>}
        </Press>
        <Press label="Manage bots" onPress={manage} style={{minHeight:44,alignItems:"center",flexDirection:"row",gap:7}}>
            <Label size={14} tone="accentInk" bold>Manage bots</Label><Settings2 color={t.accentInk} size={16}/>
        </Press>
      </View>;
    }
    if ("heading" in entry) return <View style={{ marginTop: 14, marginBottom: 3 }}>
      <Label accessibilityRole="header" tone="dim" bold size={14}>{entry.heading}</Label>
    </View>;
    const { chat, context, bot } = entry;
    if (bot?.contacted === true) {
      return <View style={{flexDirection:"row",alignItems:"center"}}>
        <Press label={"Chat with "+bot.name} onPress={()=>open({screen:"chat",id:chat.id,bot})}
          hold={!bot.primary && client.writable ? ()=>open({screen:"bot-editor",id:bot.id}):undefined}
          style={{flex:1,flexDirection:"row",alignItems:"center",minHeight:51,gap:11}}>
          {bot.avatar ? <BotAvatar avatar={bot.avatar} size={33} state={chat.working?"working":"default"}/> :
            <View style={{width:33,alignItems:"center"}}><MessagesSquare size={21} color={t.accentInk}/></View>}
          <Label size={16} numberOfLines={1} style={{flex:1}}>{bot.name}</Label>
          <Label size={13} tone={chat.working?"accentInk":"muted"}>{chat.working?"Running":when(chat.updated)}</Label>
        </Press>
      </View>;
    }
    const label = (bot && !bot.primary && bot.archived && chat.title?.trim()!==bot.name ? bot.name : chat.title?.trim()) || "New chat";
    return <Press label={label} onPress={() => open({ screen:"chat", id:chat.id, bot, garden:context })}
      style={{ flexDirection:"row", alignItems:"center", gap:10, paddingVertical:10,
        minHeight:56, borderBottomWidth:0.5, borderBottomColor:t.rule }}>
      {bot?.avatar ? <BotAvatar avatar={bot.avatar} size={34} state={chat.working?"working":"default"}/> : chat.pinned ? <Pin size={16} color={t.accentInk} strokeWidth={1.7} /> :
        chat.working ? <MessagesSquare size={17} color={t.accentInk} /> : null}
      <View style={{ flex:1, gap:4, minWidth:0 }}>
        <Label size={16} numberOfLines={2} bold={chat.pinned}>{label}</Label>
        <View style={{ flexDirection:"row", gap:10, alignItems:"center" }}>
          <Label tone={chat.working ? "accentInk" : "dim"} size={13} numberOfLines={1} style={{ flex:1 }}>
            {[chat.working && "Running", context?.name || (bot?.handle ? "@"+bot.handle : "Terminal")].filter(Boolean).join("  ·  ")}
          </Label>
          <Label size={13} tone="dim" numberOfLines={1}>{when(chat.updated)}</Label>
        </View>
      </View>
    </Press>;
  }
  return <Page loading={loading}>
    <Top title={workspace ? garden.name : "All chats"} detail={workspace ? "Workspace" : chats ? summary : "Chat history"}
      back={detail ? back : undefined}
      right={<View style={{flexDirection:"row"}}>
        {workspace && <Round bare icon={FolderOpen} label="Explore" onPress={() => open({ screen:"garden", garden })} />}
        {Platform.OS === "web" && !workspace && <Round bare icon={RefreshCw} label="Refresh chats" onPress={reload} />}
        {home?.starredMessages && <Round bare icon={Star} label="Starred" onPress={() =>
          open({screen:"starred", garden:result.inGarden ? garden : undefined})} />}
        {client.writable && <Round bare icon={SquarePen} label="New chat" onPress={newChat} />}
      </View>} />
    <View style={{paddingHorizontal:18, paddingTop:12}}>
      <SearchBox value={q} placeholder="Search chats" onChange={setQ} />
      {!detail && !q && !!tasks?.questions.length &&
        <Button kind="secondary" title="Bread needs your input" onPress={()=>open({screen:"tasks"})}/>}
      {garden && result.here > 0 && <Segments options={["This garden", "All chats"]}
        selected={result.inGarden ? "This garden" : "All chats"} onChange={v => setScoped(v === "This garden")} />}
      {workspace && !result.here && !!chats?.length && <Label size={14} tone="dim" style={{paddingTop:9}}>
        No chats in this garden yet. Showing all {result.total.toLocaleString()} chats.
      </Label>}
      <Notice text={error || team.error || undefined} retry={reload} />
    </View>
    <FlatList ref={list} data={result.rows} keyExtractor={item => item.key} renderItem={({item}) => row(item)}
      style={{flex:1}} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" automaticallyAdjustKeyboardInsets
      contentInsetAdjustmentBehavior="never" showsVerticalScrollIndicator={false}
      initialNumToRender={14} maxToRenderPerBatch={15} windowSize={6} removeClippedSubviews={false}
      contentContainerStyle={{paddingHorizontal:20, paddingBottom:insets.bottom + (!detail && Platform.OS === "ios" ? 92 : 28)}}
      refreshing={loading && !!chats && !q} onRefresh={reload}
      ListEmptyComponent={loading || error || !chats ? undefined :
        <Empty title={q.trim() ? "No matching chats" : "No saved chats"} icon={q.trim() ? Search : MessagesSquare}
          detail={q.trim() ? "Search by title or garden." : "Your saved conversations with Bread will appear here."} />} />
  </Page>;
}

export function StarredMessages({garden}: {garden?:Garden}) {
  const {home, open, back} = useSession();
  const {data, loading, error, refresh} = useResource<{stars: Starred[]}>("home?starred=1", 18000);
  const [q, setQ] = useState("");
  const t = useTheme();
  const insets = useSafeAreaInsets();
  const gardens = useMemo(() => new Map([...(home?.gardens ?? []), ...(home?.spaces ? [home.spaces] : [])]
    .map(g => [g.slug, g])), [home?.gardens, home?.spaces]);
  const items = useMemo(() => (data?.stars ?? []).filter(row =>
    (!garden || garden.slug === row.garden) && (!q.trim() || matches(q.trim(),
      [row.title, row.excerpt, gardens.get(row.garden ?? "")?.name ?? "Terminal"].join(" ")))),
    [data, garden, q, gardens]);
  return <Page loading={loading}>
    <Top title="Starred" back={back} detail={garden?.name} />
    <View style={{paddingHorizontal:18, paddingTop:12}}>
      <SearchBox value={q} placeholder="Search starred messages" onChange={setQ}/>
      <Notice text={error} retry={refresh}/>
    </View>
    <FlatList data={items} keyExtractor={row => row.id} style={{flex:1}}
      keyboardShouldPersistTaps="handled" automaticallyAdjustKeyboardInsets keyboardDismissMode="on-drag"
      contentContainerStyle={{paddingHorizontal:20, paddingBottom:24+insets.bottom}}
      refreshing={loading} onRefresh={refresh} renderItem={({item}) => {
        const context = gardens.get(item.garden ?? "");
        const title = item.title?.trim() || "New chat";
        const preview = item.excerpt.replace(/^[-*]\s+/gm, "· ").replace(/^[#>]+\s+/gm, "")
          .replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
        return <Press label={title + " · " + preview.slice(0,90)} onPress={() =>
            open({screen:"chat", id:item.chat, garden:context, starred:item.id})}
            style={{paddingVertical:15, gap:6, borderBottomWidth:0.5, borderBottomColor:t.rule}}>
          <Label bold numberOfLines={1}>{title}</Label>
          <Label size={15} numberOfLines={3}>{preview}</Label>
          <View style={{flexDirection:"row",alignItems:"center", gap:6}}>
            <Star size={13} color={t.amber} fill={t.amber} />
            <Label size={13} tone="dim" style={{flex:1}} numberOfLines={1}>{context?.name ?? "Terminal"}</Label>
            <Label size={13} tone="dim">{when(item.added)}</Label>
          </View>
        </Press>;
      }}
      ListEmptyComponent={!data || error || loading ? undefined :
        <Empty icon={q.trim() ? Search : Star} title={q.trim() ? "No matches" : "No starred messages"}
          detail={q.trim() ? "Search by title, garden or excerpt." : "Tap the star below a reply to save it here."}/>}
    />
  </Page>;
}
