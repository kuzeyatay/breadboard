import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { Files, Inbox, Paperclip, RefreshCw } from "lucide-react-native";
import { useResource, useScreenFocus, useSession } from "../lib/session";
import { useAppForeground } from "../lib/appState";
import { problem } from "../lib/client";
import { displayName, when } from "../lib/library";
import type { AttachmentPicker, Item, FerryStatus } from "../types";
import { canAttach } from "../lib/attachment-types";
import { useTheme } from "../lib/theme";
import { Body, Button, Empty, Heading, Label, Notice, Page, Round, Row, SearchBox, Segments, Top } from "../components/ui/controls";
import { ItemIcon } from "../components/Artwork";

type Results = { hits: { item: Item; garden: string }[]; total: number; next: number | null; failed: string[] };
type PageData = Results & { query: string; version: number; until: number };

export function AllFiles({ initialQuery = "", picker, root = false }: { initialQuery?: string; picker?: AttachmentPicker; root?: boolean }) {
  const { home, open, back, client } = useSession();
  const theme = useTheme();
  const focused = useScreenFocus();
  const foreground = useAppForeground();
  const [q, search] = useState(initialQuery);
  const inbound = useResource<FerryStatus>(!picker && !q && client.writable ? "ferry" : null,12000);
  const incoming = inbound.data?.incoming?.length ?? 0;
  const [filter, setFilter] = useState("All");
  const [offset, setOffset] = useState(0);
  const [manual, setManual] = useState(0);
  const completed = useRef(0);
  const query = "search?q=" + encodeURIComponent(q.trim()) + "&type=" + filter +
    (picker ? "&attach=1" : "") + (picker?.source ? "&garden=" + encodeURIComponent(picker.source.slug) : "");
  const [page, setPage] = useState<PageData>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const version = client.libraryRevision;
  const gardens = useMemo(() => new Map([...(home?.gardens ?? []), ...(home?.spaces ? [home.spaces] : [])]
    .map(g => [g.slug, g])), [home?.gardens, home?.spaces]);
  const refresh = () => { setOffset(0); setManual(n => n + 1); };
  const previous = useRef<PageData | undefined>(undefined);
  useEffect(() => {
    if (!focused || !foreground) return;
    const old = previous.current;
    const current = old?.query === query && old.version === version && old.until > Date.now();
    const reload = completed.current !== manual;
    if (!reload && current && old.hits.length > offset) { setPending(false); return; }
    const start = !reload && current && old.next === offset ? offset : 0;
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    setPending(true);
    const timer = setTimeout(() => {
      void client.get<Results>(query + "&offset=" + start + (reload ? "&refresh=1" : ""), signal).then(result => {
        if (signal.aborted) return;
        const next = { ...result, hits: start && old ? old.hits.concat(result.hits) : result.hits,
          query, version, until: Date.now() + 75_000 };
        completed.current = manual;
        previous.current = next;
        setPage(next);
      }).catch(e => { if (!signal.aborted) setError(problem(e)); })
        .finally(() => { if (!signal.aborted) setPending(false); });
    }, q && !start && !reload ? 175 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, q, offset, manual, client, version, foreground, focused]);
  const results = page?.query === query && page.version === version ? page : undefined;
  const failures = results?.failed.map(id => gardens.get(id)?.name).filter(Boolean);
  return <Page loading={pending}>
    <Top title={picker ? picker.source?.storage ? "Attach from Spaces" : "Choose file" : "Explorer"} back={root ? undefined : back}
      detail={picker ? picker.source?.name ?? "My gardens and Spaces" : undefined}
      showTitle={root} right={Platform.OS==="web" && <Round bare icon={RefreshCw} label="Refresh library" onPress={refresh} />} />
    <Body tabs={root} refresh={refresh} refreshing={pending}>
      <SearchBox placeholder="Search files" value={q} onChange={s => { search(s.slice(0, 256)); setOffset(0); }} />
      {!picker && !q && <Row title="Ferry inbox" icon={<Inbox color={theme.sage} size={21} strokeWidth={1.7} />}
        end={incoming ? <View style={{minWidth:26,height:25,borderRadius:13,paddingHorizontal:8,
           alignItems:"center",justifyContent:"center",backgroundColor:theme.soft}}><Label bold tone="accentInk" size={14}>{incoming}</Label></View> : undefined}
         onPress={() => open({ screen: "ferry" })} last />}
      <Segments options={["All", "Notes", "PDFs", "Media"]} selected={filter}
        onChange={v => { setFilter(v); setOffset(0); }} />
      <Notice text={error || (failures?.length ? "Couldn’t load " + failures.join(", ") + "." : undefined)} retry={refresh} />
      <Heading title={q ? results ? "Results · " + results.total : "Results" : "Recently updated"} />
      {results?.hits.map(({ item, garden: slug }) => {
        const garden = gardens.get(slug);
        if (picker && (!canAttach(item) || (picker.source && picker.source.slug !== slug))) return null;
        return garden && <Row key={slug + ":" + item.id} icon={<ItemIcon item={item} />} title={displayName(item)}
          end={picker && <Paperclip size={17} color={theme.accentInk} />}
          onPress={() => {
            if (picker) { picker.onSelect(item, garden); back(); }
            else open({ screen: "file", garden, item });
          }} detail={[!picker?.source && garden.name,
            item.path.includes("/") && item.path.slice(0, item.path.lastIndexOf("/")), when(item.updated)].filter(Boolean).join("  ·  ")} />;
      })}
      {results?.next != null && <View style={{ marginTop: 8 }}>
        <Button title="Show more" kind="quiet" disabled={pending} onPress={() => setOffset(results.next!)} />
      </View>}
      {results && !results.total && !pending && !error && !failures?.length && <Empty icon={Files} title="No matching files"
        detail={picker ? "Choose a note, text file, PDF, document or supported image." : "Search by name or choose another file type."} />}
    </Body>
  </Page>;
}
