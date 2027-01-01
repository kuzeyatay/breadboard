import { useState } from "react";
import { Platform, Switch, View } from "react-native";
import { Bell, Bookmark, ChevronDown, ChevronUp, CircleUserRound, Fingerprint, Laptop, LogOut, ShieldCheck } from "lucide-react-native";
import { useSession } from "../lib/session";
import { raised, updateAppearance, useAppearance, useTheme } from "../lib/theme";
import { Body, Button, Heading, Label, Notice, Page, Row, Segments } from "../components/ui/controls";
import { Mark } from "../components/Artwork";
import { orbLicense } from "../lib/orb-license";
import { t3License } from "../lib/license";
import config from "../../app.json";
import fontNotices from "../../assets/fonts/notices.json";

export function Settings() {
  const { status, home, saved, client, refresh, loading, error, open, disconnect } = useSession();
  const [confirm, setConfirm] = useState(false);
  const [license, setLicense] = useState(false);
  const t = useTheme();
  const appearance = useAppearance();
  const { host, device } = client.connection;
  const remote = host.startsWith("https:");
  const shortHost = new URL(host).hostname;
  return <Page loading={loading}>
    <Body tabs refreshing={loading} refresh={refresh}>
      <View style={[raised(t), { borderRadius: 13, paddingHorizontal: 14 }]}>
        <Row title={home?.account || "Breadboard"} last={client.encrypted} icon={<CircleUserRound color={t.accent} size={25} />}
          detail={status === "offline" ? "Computer offline" : status === "connecting" ? "Connecting…" :
            client.encrypted ? (remote ? "Internet relay" : "Same Wi-Fi") : remote ? "Connected via Tailscale" : "Local preview"} />
        {!client.encrypted && <Row icon={<Laptop color={t.dim} size={24} />} title={shortHost} last />}
      </View>
      <Notice text={error} retry={refresh} />
      <Heading title="Appearance" />
      <Segments options={["Dark", "Light", "System"]} selected={appearance.theme}
        onChange={theme => { if (theme === "Dark" || theme === "Light" || theme === "System") updateAppearance({ theme }); }} />
      <Row title="Broski" detail="Show Broski in place of the thinking orb." last
        end={<Switch accessibilityLabel="Broski" value={appearance.broski} onValueChange={broski => updateAppearance({ broski })}
          {...(Platform.OS==="web" ? {activeThumbColor:t.heading,activeTrackColor:t.sage,thumbColor:t.heading} : {})} trackColor={{ true: t.sage, false: t.strong }} />} />
      <Heading title="This device" />
      <Row title={device.name} icon={<Fingerprint color={t.accent} size={23} />}
        detail={device.linked ? "Linked to your computer until you disconnect" :
          (device.remembered ? "Remembered until " : "Paired until ") + new Date(device.expiresAt).toLocaleDateString() +
          (device.remembered ? " or desktop sign-out" : " or until sharing stops")} />
      <Row title={client.writable ? "Read and control" : "Read only"} icon={<ShieldCheck color={t.accent} size={23} />}
        detail={client.writable ? "You can send messages, add files and review requests." : "Pair again with control access to make changes."} />
      <Row title="Notifications" icon={<Bell color={t.accent} size={23} />} onPress={()=>open({screen:"notifications"})}/>
      <Row title="Saved offline" onPress={() => open({ screen: "saved" })} icon={<Bookmark color={t.accent} size={23} />}
        detail={saved.length ? saved.length + (saved.length === 1 ? " encrypted copy" : " encrypted copies") : "No saved files"} last />
      <View style={{height:12}} />
      {confirm ? <View style={{ gap: 7 }}>
        <Label size={15}>Disconnecting removes this device’s saved copies and pairing key.
          {status === "offline" ? " Also revoke the device in Breadboard when you reconnect." : ""}</Label>
        <Button title="Disconnect and remove files" kind="danger" onPress={disconnect} />
        <Button title="Cancel" kind="quiet" onPress={() => setConfirm(false)} />
      </View> : <Button icon={LogOut} title="Disconnect device" kind="danger" onPress={() => setConfirm(true)} />}
      <View style={{ marginTop: 15 }}>
        <Row icon={<Mark size={26} />} title="Breadboard" detail={"Version " + config.expo.version + "  ·  Open source licenses"}
          end={license ? <ChevronUp color={t.dim} size={18} /> : <ChevronDown color={t.dim} size={18} />}
          onPress={() => setLicense(!license)} last />
        {license && <Label selectable size={13} tone="dim">{["T3 Code", t3License, "thinking-orbs", orbLicense, ...fontNotices].join("\n\n")}</Label>}
      </View>
    </Body>
  </Page>;
}
