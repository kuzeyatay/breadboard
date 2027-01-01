import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Platform, StatusBar, View } from "react-native";
import { SafeAreaProvider, initialWindowMetrics } from "react-native-safe-area-context";
import type { Connection, Home, Route, Tab, Tasks } from "./types";
import { Client, pair, problem } from "./lib/client";
import { browserOrigin, initialLink, launchId, loadConnection, watchAlerts, watchLinks } from "./lib/platform";
import { parsePairingUrl } from "./features/connection/pairing";
import { changeConnection, savedItems } from "./lib/reading-list";
import { useAppForeground } from "./lib/appState";
import { dark, restoreAppearance, useTheme } from "./lib/theme";
import { useBreadboardFonts } from "./lib/fonts";
import { SessionContext, type Session } from "./lib/session";
import { IconProvider } from "./components/Artwork";
import { WelcomeRouteScreen } from "./features/connection/WelcomeRouteScreen";
import { WorkspaceNativeTabs } from "./features/layout/workspace/WorkspaceNativeTabs";
import { Stack } from "./native/Stack";
import { SystemButtons } from "./native/SystemButtons";
import { GardenScreen, NewNote, NewGarden, SavedFiles, Spaces } from "./screens/Gardens";
import { HomeScreen } from "./screens/Terminal";
import { AllFiles } from "./screens/AllFiles";
import { Ferry } from "./screens/Ferry";
import { FileScreen } from "./screens/File";
import { WebScreen } from "./screens/Web";
import { Bots, BotEditor } from "./screens/Bots";
import { ChatScreen } from "./screens/Chats";
import { Chats, StarredMessages } from "./screens/ChatHistory";
import { TasksScreen } from "./screens/Tasks";
import { Notifications, refreshPush } from "./screens/Notifications";
import { observeNotifications, unsubscribe } from "./lib/notifications";
import { Settings } from "./screens/Settings";
import { Body, Button, Label, Notice, Page } from "./components/ui/controls";
import { Mark } from "./components/Artwork";

const web = Platform.OS === "web";
const roots = { Home: HomeScreen, Explorer: () => <AllFiles root />, Spaces, Terminal: Chats, Settings };
function detail(route: Route) {
  switch (route.screen) {
    case "new-garden": return <NewGarden />;
    case "garden": return <GardenScreen {...route} />;
    case "workspace": return <Chats detail garden={route.garden} />;
    case "history": return <Chats detail garden={route.garden} showAll />;
    case "starred": return <StarredMessages garden={route.garden} />;
    case "file": return <FileScreen key={route.item.id + String(route.local)} {...route} />;
    case "web": return <WebScreen {...route}/>;
    case "bots": return <Bots />;
    case "bot-editor": return <BotEditor id={route.id}/>;
    case "chat": return <ChatScreen {...route} />;
    case "note": return <NewNote {...route} />;
    case "library": return <AllFiles initialQuery={route.query} picker={route.picker} />;
    case "tasks": return <TasksScreen detail />;
    case "saved": return <SavedFiles />;
    case "notifications": return <Notifications/>;
    case "ferry": return <Ferry />;
  }
}

function Workspace({ connection, forget }: { connection: Connection; forget: (reason: string) => void }) {
  const foreground = useAppForeground();
  const [selected, setSelected] = useState<Tab>("Home");
  const [stack, setStack] = useState<Route[]>([]);
  const [status, setStatus] = useState<Session["status"]>("connecting");
  const [home, setHome] = useState<Home>();
  const [tasks, setTasks] = useState<Tasks>();
  const [saved, setSaved] = useState<Session["saved"]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [savedError, setSavedError] = useState("");
  const [taskError, setTaskError] = useState("");
  const checkQuestions = selected === "Terminal" || stack.at(-1)?.screen === "chat" || stack.at(-1)?.screen === "tasks";
  const sequence = useRef<AbortController | null>(null);
  const guard = useRef<(() => void) | null>(null);
  const guardBack = useCallback((fn: (() => void) | null) => { guard.current = fn; }, []);
  const live = useRef(true);
  const client = useMemo(() => new Client(connection, code => {
    if (!live.current) return;
    if (code === 401) { live.current = false; forget("This pairing has ended. Get a fresh code from your computer."); }
    else if (code === 200) setStatus("connected");
    else if (code === 0) setStatus("offline");
  }), [connection, forget]);
  const sync = useCallback(async (silent = false) => {
    if (!live.current || (silent && sequence.current)) return;
    sequence.current?.abort();
    const controller = new AbortController();
    sequence.current = controller;
    const { signal } = controller;
    if (!silent) setLoading(true);
    const load = async <T,>(path: string, success: (data: T) => void, failed: (message: string) => void) => {
      try {
        const data = await client.get<T>(path, signal);
        if (!signal.aborted && live.current) { success(data); failed(""); }
      } catch (e) { if (!signal.aborted && live.current) failed(problem(e)); }
    };
    await Promise.all([load<Home>("home", setHome, setError),
      checkQuestions && load<Tasks>("tasks", setTasks, setTaskError)]);
    if (sequence.current === controller) { sequence.current = null; setLoading(false); }
  }, [client, checkQuestions]);
  const refresh = useCallback(() => sync(false), [sync]);
  const updateSaved = useCallback(async () => {
    try { setSaved(await savedItems()); setSavedError(""); }
    catch { setSavedError("Couldn’t read saved files. Check device storage."); }
  }, []);
  useEffect(() => {
    live.current = true;
    void updateSaved();
    return () => { live.current = false; sequence.current?.abort(); client.queue.close(); };
  }, [updateSaved, client]);
  useEffect(()=>{
    let disposed=false;
    const renew=()=>{void refreshPush(client).catch(()=>{});};
    const show=(ref:string)=>{
      void client.send<{screen:string;id?:string}>("notifications",{action:"open",ref}).then(target=>{
        if(disposed || !live.current || guard.current)return;
        const screen=target.screen;
        const next:Route|undefined=screen==="chat" && target.id ? {screen,id:target.id} :
          screen==="tasks" || screen==="ferry" || screen==="notifications" ? {screen} : undefined;
        if(!next)return;
        if(web)history.pushState({breadboardDepth:(history.state?.breadboardDepth || 0)+1},"");
        setStack(routes=>[...routes,next]);
      }).catch(()=>{});
    };
    const listen=observeNotifications(show,renew);
    const alerts=watchAlerts(show);
    return ()=>{ disposed=true;listen();alerts(); };
  },[client]);
  useEffect(()=>{
    if(foreground)void refreshPush(client).catch(()=>{});
  },[client,foreground]);
  const polling = status === "offline" ? 26000 : stack.at(-1)?.screen === "tasks" ? 6500 : 18000;
  useEffect(() => {
    if (!foreground) return;
    void sync(true);
    const interval = setInterval(() => void sync(true), polling);
    const online = () => void refresh();
    if (web) window.addEventListener("online", online);
    return () => {
      clearInterval(interval);
      if (web) window.removeEventListener("online", online);
    };
  }, [polling, foreground, sync, refresh]);
  const dismiss = useCallback((count = 1) => setStack(routes => routes.slice(0, -count)), []);
  const back = useCallback(() => {
    if (guard.current) { guard.current(); return; }
    if (web && history.state?.breadboardDepth) history.back();
    else dismiss();
  }, [dismiss]);
  useEffect(() => {
    if (web) {
      history.replaceState({ breadboardDepth: 0 }, "");
      const pop = () => {
        if (guard.current) {
          history.pushState({ breadboardDepth: (history.state?.breadboardDepth ?? 0) + 1 }, "");
          guard.current();
        } else setStack(routes => routes.slice(0, history.state?.breadboardDepth || 0));
      };
      window.addEventListener("popstate", pop);
      return () => window.removeEventListener("popstate", pop);
    }
    return undefined;
  }, []);
  useEffect(() => {
    if (Platform.OS !== "android") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (stack.length) { back(); return true; }
      if (selected !== "Home") { setSelected("Home"); return true; }
      return false;
    });
    return () => subscription.remove();
  }, [stack.length, selected, back]);
  const open = (route: Route) => {
    if (web) history.pushState({ breadboardDepth: stack.length + 1 }, "");
    setStack(routes => [...routes, route]);
  };
  const tab = (next: Tab) => { setSelected(next); setStack([]); void sync(true); };
  return <SessionContext.Provider value={{
    client, status, home, tasks, loading, error: error || savedError, taskError, saved, refresh, updateSaved,
    open, replace: route => setStack(routes => [...routes.slice(0, -1), route]), back, guardBack, tab,
    disconnect: () => {
      live.current = false;
      void unsubscribe().catch(()=>{});
      void client.disconnect().catch(() => {});
      forget("Disconnected. Pair again to reconnect.");
    },
  }}>
    <IconProvider enabled={!!home?.fileIcons}>
    <WorkspaceNativeTabs selected={selected} select={tab} hidden={stack.length > 0}>
      {name => {
        const Root = roots[name];
        const active = name === selected;
        return <Stack name={name} active={active} pages={[<Root key={name} />, ...(active ? stack.map(detail) : [])]}
          dismiss={dismiss} editing={active && (stack.at(-1)?.screen === "note" || stack.at(-1)?.screen === "new-garden" || stack.at(-1)?.screen === "bot-editor")} />;
      }}
    </WorkspaceNativeTabs>
    </IconProvider>
  </SessionContext.Provider>;
}

export default function App() {
  const t = useTheme();
  const fontsReady = useBreadboardFonts();
  useEffect(() => {
    if (!web) return;
    document.documentElement.style.colorScheme = t === dark ? "dark" : "light";
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t.page);
  }, [t]);
  const [connection, setConnection] = useState<Connection | null>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [replacement, setReplacement] = useState("");
  const working = useRef(false);
  const connect = useCallback(async (raw: string, previous?: Connection) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError("");
    try {
      const next = { ...await pair(raw), launch: await launchId(raw) };
      try { await changeConnection(next); }
      catch {
        void new Client(next, () => {}).disconnect().catch(() => {});
        throw new Error("Couldn’t save this pairing. Check device storage and use a new code.");
      }
      setConnection(next);
      setReplacement("");
      // A browser's cookie could already point to the new device.
      if (previous?.key) void new Client(previous, () => {}).disconnect().catch(() => {});
    } catch (e) { setConnection(previous ?? null); setError(problem(e)); }
    finally { working.current = false; setBusy(false); }
  }, []);
  const receive = useCallback(async (link: string, previous: Connection | null) => {
    if (!previous) { void connect(link); return; }
    // Expo Go can replay its launch URL on every reload. Only a new QR
    // offers to switch, even if the previous computer is unreachable.
    try {
      parsePairingUrl(link, browserOrigin);
      if (previous.launch && previous.launch === await launchId(link)) return;
      setError("");
      setReplacement(link);
    } catch { /* Ignore unrelated deep links. */ }
  }, [connect]);
  const forget = useCallback((reason: string) => {
    setReplacement("");
    setBusy(true);
    setConnection(null);
    setError(reason);
    void changeConnection(null).catch(() => setError("Please remove this app’s stored data and revoke the device on your computer."))
      .finally(() => setBusy(false));
  }, []);
  useEffect(() => {
    let alive = true;
    void Promise.all([initialLink(), loadConnection(), restoreAppearance()]).then(async ([link, stored]) => {
      if (!alive) return;
      if (stored && stored.device.expiresAt <= Date.now()) {
        await changeConnection(null);
        stored = null;
      }
      if (!alive) return;
      if (link) await receive(link, stored);
      if (alive && (stored || !link)) setConnection(stored);
    }).catch(() => {
      if (alive) { setConnection(null); setError("Couldn’t restore a saved connection. Pair this device again."); }
    });
    return () => { alive = false; };
  }, [receive]);
  useEffect(() => {
    if (busy || connection === undefined) return;
    return watchLinks(link => { void receive(link, connection); });
  }, [connection, busy, receive]);
  useEffect(() => {
    if (!connection) return;
    const check = () => {
      if (connection.device.expiresAt <= Date.now()) forget("Pairing expired. Get a new code from your computer.");
    };
    const timer = setInterval(check, 60_000);
    return () => clearInterval(timer);
  }, [connection, forget]);
  return <SafeAreaProvider initialMetrics={initialWindowMetrics} style={{ flex: 1, backgroundColor: t.wash }}>
    <StatusBar barStyle={t === dark ? "light-content" : "dark-content"} />
    <SystemButtons />
    <View style={{ flex: 1, alignSelf: "center", width: "100%", maxWidth: web ? 680 : undefined, backgroundColor: t.page }}>
      {!fontsReady ? <Page loading>{null}</Page> : connection && replacement ?
        <Page loading={busy}><Body style={{ flexGrow:1, justifyContent:"center", gap:14, paddingHorizontal:28 }}>
          <Mark size={36}/>
          <Label title size={26} tone="heading">Replace this connection?</Label>
          <Label tone="dim">Only continue if you scanned the code on your own computer. Connecting removes offline copies and drafts from this phone.</Label>
          <Notice text={error}/>
          <Button title={busy ? "Connecting…" : "Connect"} disabled={busy} onPress={() => void connect(replacement, connection)}/>
          <Button title="Keep current connection" kind="quiet" disabled={busy} onPress={()=>{setError("");setReplacement("");}}/>
        </Body></Page> : connection ? <Workspace key={connection.device.id} connection={connection} forget={forget} /> :
        connection === undefined ? <Page loading>{null}</Page> : <WelcomeRouteScreen connect={connect} busy={busy} error={error} />}
    </View>
  </SafeAreaProvider>;
}
