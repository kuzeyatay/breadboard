import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { KeyboardAvoidingView, Platform, TextInput, View } from "react-native";
import { ArrowUpDown, CirclePlus, CloudOff, Copy, Folder, SquarePen, NotebookPen,
  RefreshCw, Upload, WifiOff } from "lucide-react-native";
import type { Garden, Item, Preview } from "../types";
import { useResource, useSession } from "../lib/session";
import { bodyFont, headingFont, useTheme } from "../lib/theme";
import { displayName, folderItems, formatSize, when } from "../lib/library";
import { isGardenWorkbook } from "../lib/workbook";
import { itemQuery, problem } from "../lib/client";
import { copy, pick, uuid } from "../lib/platform";
import { Body, Button, Empty, Heading, Label, Notice, Page, Press, Round, Row, SearchBox, Segments, Top } from "../components/ui/controls";
import { ItemIcon } from "../components/Artwork";
import { GlassSurface } from "../components/ui/GlassSurface";

export function SavedFiles() {
  const { saved, open, back } = useSession();
  return <Page>
    <Top title="Saved offline" back={back} />
    <Body>
      <Label tone="dim" size={14}>These encrypted copies stay on this device until you remove them or disconnect. Open the original to check for changes.</Label>
      {!saved.length ? <Empty title="No saved files yet" icon={CloudOff} detail="Use the bookmark in a file or note to keep a copy here." /> :
        saved.map(({ item, garden, saved: date }) => <Row key={garden.slug + item.id} icon={<ItemIcon item={item} />}
          title={displayName(item)} detail={garden.name + " · " + when(new Date(date).toISOString())}
          onPress={() => open({ screen: "file", garden, item, local: true })} />)}
    </Body>
  </Page>;
}

export function Spaces() {
  const {home,loading,error,refresh}=useSession();
  if(home?.spaces)return <GardenScreen key={home.spaces.slug} garden={home.spaces} root/>;
  return <Page loading={loading}>
    <Body tabs refresh={refresh} refreshing={loading}>
      <Notice text={error} retry={refresh}/>
      {!error && home && <Empty icon={Folder} title="Spaces is unavailable" detail="Open Spaces on your computer, then refresh."/>}
    </Body>
  </Page>;
}

export function GardenScreen({ garden, folder = "", adding: initial = false, root = false }: {
  garden: Garden; folder?: string; adding?: boolean; root?: boolean;
}) {
  const { back, open, client, status } = useSession();
  const t = useTheme();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("All");
  const [limit, setLimit] = useState(80);
  const [recent, setRecent] = useState(false);
  const [adding, setAdding] = useState(initial);
  const [uploading, setUploading] = useState(false);
  const [problemText, setProblem] = useState("");
  const [uploaded, setUploaded] = useState<Item>();
  const { data, error, loading, refresh } = useResource<{ items: Item[] }>("garden?garden=" + encodeURIComponent(garden.slug));
  const query = useDeferredValue(q);
  const items = useMemo(() => folderItems(data?.items ?? [], folder, query, filter, recent), [data, folder, query, filter, recent]);
  const enter = (item: Item) => item.kind === "folder" ? open({ screen: "garden", garden, folder: item.path }) :
    open({ screen: "file", garden, item });
  async function upload() {
    if (uploading) return;
    setUploading(true);
    setProblem("");
    setUploaded(undefined);
    try {
      const selection = await pick();
      if (!selection) return;
      const result = await client.upload<{ item: Item }>(garden.slug, folder, selection, uuid());
      setUploaded(result.item);
      setAdding(false);
      refresh();
    } catch (e) { setProblem(problem(e)); }
    finally { setUploading(false); }
  }
  return <Page loading={loading || uploading}>
    <Top showTitle={root} back={root ? undefined : back} title={root ? "Spaces" : folder.split("/").at(-1) || garden.name} detail={root ? undefined : folder ? garden.name : "Explorer"}
      right={client.writable && <View style={{flexDirection:"row"}}>
        {!garden.storage && !folder && <Round bare label="New chat" icon={SquarePen} onPress={()=>open({screen:"chat",garden})} />}
        <Round bare label={garden.storage?"Add to Spaces":"Add to garden"} active={adding} icon={CirclePlus} onPress={()=>setAdding(!adding)}/>
      </View>} />
    <Body tabs={root} refresh={refresh} refreshing={loading}>
      {adding && <GlassSurface radius={13} style={{ marginBottom: 14, padding: 12, gap: 8 }}>
        <Button disabled={uploading} title={uploading ? "Uploading…" : "Add files"} kind="secondary" icon={Upload} onPress={upload} />
        {!garden.storage && (!folder || (!/(^|\/)assets(\/|$)/i.test(folder) &&
          data?.items.some(i => i.kind === "note" && i.path.startsWith(folder + "/")))) &&
          <Button title="New note" icon={NotebookPen} kind="quiet" onPress={() => open({ screen: "note", garden, folder })} />}
      </GlassSurface>}
      <Notice text={problemText} />
      {uploaded && <Row title={uploaded.name} detail="Upload complete" icon={<ItemIcon item={uploaded} />} onPress={() => enter(uploaded)} />}
      <SearchBox value={q} onChange={v => { setQ(v); setLimit(80); }} placeholder="Search notes and files" />
      <Segments options={["All", "Notes", "Files"]} selected={filter} onChange={v => { setFilter(v); setLimit(80); }} />
      <Notice text={error} retry={refresh} />
      <Heading title={items.length + (items.length === 1 ? " item" : " items")} action={
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Press label="Change sort order" onPress={() => setRecent(!recent)} style={{ minHeight: 40, flexDirection: "row", gap: 5, alignItems: "center" }}>
            <ArrowUpDown size={15} color={t.dim} /><Label size={14} tone="dim">{recent ? "Recent" : "Name"}</Label>
          </Press>
          {Platform.OS === "web" && <Round bare icon={RefreshCw} onPress={refresh} label="Refresh files" />}
        </View>} />
      {items.slice(0, limit).map(item => <Row key={item.id} title={displayName(item)} onPress={() => enter(item)} icon={<ItemIcon item={item} />}
        detail={item.kind === "folder" ? "Folder" : [q && item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) :
          item.webUrl ? (item.icon==="youtube" ? "YouTube" : "Website") : item.snapshots ? item.snapshots.length+" saved pages" :
          item.missingOriginal ? (/^(mp3|mp4|m4a|m4v|wav)$/.test(item.icon ?? "")?"Transcript only":"Notes only") :
          isGardenWorkbook(item) ? "Spreadsheet" : item.kind === "note" ? "Note" : formatSize(item.size), when(item.updated)].filter(Boolean).join("  ·  ")} />)}
      {items.length > limit && <Button kind="quiet" title="Show more" onPress={() => setLimit(limit + 100)} />}
      {!items.length && data && !loading && <Empty icon={Folder} title={q ? "No results" : "Nothing here yet"}
        detail={q ? "Try a different name or clear the search." : "This folder has no items that match the current filter."} />}
      {status === "offline" && <Button title="Saved offline" icon={WifiOff} kind="quiet" onPress={() => open({ screen: "saved" })} />}
    </Body>
  </Page>;
}

export function NewGarden() {
  const { back, guardBack, replace, client, refresh } = useSession();
  const t = useTheme();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const dirty = !!(name || description);
  useEffect(() => {
    if (!dirty && !saving) return;
    guardBack(() => { if (!saving) setConfirm(true); });
    return () => guardBack(null);
  }, [dirty, saving, guardBack]);
  async function create() {
    if (saving || !name.trim()) return;
    setError("");
    setSaving(true);
    try {
      const result = await client.send<{garden: Garden}>("new-garden", { name: name.trim(), description: description.trim() });
      guardBack(null);
      void refresh();
      replace({ screen: "garden", garden: result.garden });
    } catch (e) { setError(problem(e)); }
    finally { setSaving(false); }
  }
  const input = { fontFamily: bodyFont, fontSize: 17, color: t.ink, backgroundColor: t.card,
    borderWidth: 1, borderColor: t.line, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12 };
  return <Page loading={saving}>
    <Top title="New garden" back={back} />
    <Body style={{ gap: 10, paddingTop: 22 }}>
      <Label bold>Name</Label>
      <TextInput autoFocus editable={!saving} value={name} onChangeText={setName} maxLength={120} style={input}
        accessibilityLabel="Garden name" placeholder="My garden" placeholderTextColor={t.muted} />
      <Label bold style={{ marginTop: 10 }}>Description</Label>
      <TextInput value={description} onChangeText={setDescription} maxLength={2000} editable={!saving} multiline
        textAlignVertical="top" style={[input, { minHeight: 106 }]} accessibilityLabel="Garden description"
        placeholder="What's this garden about?" placeholderTextColor={t.muted} />
      <Notice text={error} />
      {confirm ? <>
        <Label bold>Discard your unsaved changes?</Label>
        <Button title="Keep editing" kind="secondary" onPress={() => setConfirm(false)} />
        <Button title="Discard changes" kind="danger" onPress={() => { guardBack(null); back(); }} />
      </> : <View style={{ marginTop: 10, flexDirection: "row", gap: 10 }}>
        <View style={{ flex: 1 }}><Button title="Cancel" kind="secondary" disabled={saving} onPress={back} /></View>
        <View style={{ flex: 1 }}><Button title={saving ? "Creating…" : "Create"} disabled={saving || !name.trim()} onPress={create} /></View>
      </View>}
    </Body>
  </Page>;
}

export function NewNote({ garden, folder, editing }: { garden: Garden; folder?: string; editing?: Preview }) {
  const { back, guardBack, replace, client, refresh } = useSession();
  const t = useTheme();
  const [title, setTitle] = useState(editing ? displayName(editing.item) : "");
  const [content, setContent] = useState(editing?.editableBody ?? "");
  const [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const dirty = editing ? content !== editing.editableBody : !!(title || content);
  useEffect(() => {
    if (!dirty && !saving) return;
    guardBack(() => { if (!saving) setConfirm(true); });
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    if (Platform.OS === "web") window.addEventListener("beforeunload", warn);
    return () => {
      guardBack(null);
      if (Platform.OS === "web") window.removeEventListener("beforeunload", warn);
    };
  }, [dirty, saving, guardBack]);
  const close = () => {
    if (saving) return;
    guardBack(null);
    if (editing) replace({ screen: "file", garden, item: editing.item });
    else back();
  };
  async function create() {
    if (saving) return;
    setSaving(true);
    try {
      const result = editing ? await client.send<{ item: Item }>("edit" + itemQuery(garden.slug, editing.item.id),
        { baseRevision: editing.baseRevision, content }) :
        await client.send<{ item: Item }>("note?garden=" + encodeURIComponent(garden.slug), { title, content, folder });
      void refresh();
      replace({ screen: "file", garden, item: result.item });
    } catch (e) { setError(problem(e)); }
    finally { setSaving(false); }
  }
  return <Page loading={saving}>
    <Top title={editing ? title : "New note"} back={() => !saving && (dirty ? setConfirm(true) : close())}
      detail={folder || garden.name}
      right={<View style={{ marginRight: 9 }}><Button compact title="Save" disabled={saving || !dirty || !title.trim() || !content.trim()} onPress={create} /></View>} />
    <KeyboardAvoidingView style={{ flex: 1, paddingHorizontal: 18 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <Notice text={error} />
      {!!error && <Button compact title={copied ? "Draft copied" : "Copy draft"} kind="secondary" icon={Copy}
        onPress={() => void copy(content).then(() => setCopied(true), () => setError("Select the note text to copy your draft."))} />}
      {confirm && <View style={{ gap: 7, marginBottom: 8 }}>
        <Label bold>Discard your unsaved changes?</Label>
        <Button title="Keep editing" kind="secondary" compact onPress={() => setConfirm(false)} />
        <Button title="Discard changes" kind="danger" compact onPress={close} />
      </View>}
      {!editing && <TextInput accessibilityLabel="Note title" value={title} onChangeText={setTitle} maxLength={160}
        style={{ fontSize: 26, color: t.heading, fontFamily: headingFont, letterSpacing: -1, paddingVertical: 16 }} placeholder="Title" placeholderTextColor={t.muted} />}
      <TextInput accessibilityLabel="Note content" value={content} onChangeText={value => { setContent(value); setCopied(false); }} multiline maxLength={100000}
        textAlignVertical="top" style={{ flex: 1, fontSize: 17, fontFamily: bodyFont, lineHeight: 26, color: t.ink, paddingTop: editing ? 14 : 0, paddingBottom: 24 }}
        placeholder="Write a note in Markdown…" placeholderTextColor={t.muted} />
    </KeyboardAvoidingView>
  </Page>;
}
