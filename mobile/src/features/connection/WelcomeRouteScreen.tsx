import { useState } from "react";
import { Platform, TextInput, View } from "react-native";
import { ClipboardPaste, QrCode } from "lucide-react-native";
import { Body, Button, Label, Notice, Page } from "../../components/ui/controls";
import { Mark } from "../../components/Artwork";
import { TerminalBackdrop } from "../../components/TerminalBackdrop";
import { bodyFont, useTheme } from "../../lib/theme";
import { paste } from "../../lib/platform";
import { Scanner } from "./Scanner";

export function WelcomeRouteScreen({ connect, busy, error }: {
  connect: (link: string) => void; busy: boolean; error: string;
}) {
  const t = useTheme();
  const [scan, setScan] = useState(false);
  const [manual, setManual] = useState(false);
  const [link, setLink] = useState("");
  const scanner = Platform.OS !== "web" || (typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia);
  return <Page loading={busy}>
    <TerminalBackdrop />
    <Body style={{ paddingHorizontal: 28, flexGrow: 1, justifyContent: "center" }}>
      <View style={{ width: "100%", maxWidth: 388, alignSelf: "center", gap: 21 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
          <Mark size={28} /><Label bold size={21}>Breadboard</Label>
        </View>
        {scan ? <Scanner close={() => setScan(false)} connect={connect} /> : <>
          <View style={{ gap: 13 }}>
            <Label accessibilityRole="header" size={30} title tone="heading">Pair this device</Label>
            <Label size={17} tone="dim" style={{ lineHeight: 25 }}>On your computer, choose{" "}
              <Label size={17} bold>Show pairing code</Label> in Breadboard’s Mobile access window.
            </Label>
            <Label size={16} tone="dim">{scanner ? "Scan the code here to connect to your signed-in account." :
              "Paste the link below to connect to your signed-in account."}</Label>
          </View>
          <Notice text={error} />
          <View style={{ gap: 10 }}>
            {!manual && scanner && <Button title="Scan pairing code" icon={QrCode} disabled={busy} onPress={() => setScan(true)} />}
            {manual ? <>
              <TextInput value={link} placeholder="Paste your pairing link" secureTextEntry autoCapitalize="none" autoCorrect={false}
                onChangeText={setLink} placeholderTextColor={t.muted} accessibilityLabel="Pairing link"
                style={{ fontFamily: bodyFont, fontSize: 16, borderRadius: 11, backgroundColor: t.wash, color: t.ink,
                  padding: 13, borderWidth: 1, borderColor: t.line }} />
              <Button title="Connect" disabled={!link.trim() || busy} onPress={() => { connect(link); setLink(""); }} />
              <Button title="Cancel" kind="quiet" onPress={() => { setLink(""); setManual(false); }} />
            </> : <Button title="Paste pairing link" disabled={busy} icon={ClipboardPaste} kind={scanner ? "secondary" : "primary"}
              onPress={() => void paste().then(data => data ? connect(data) : setManual(true)).catch(() => setManual(true))} />}
          </View>
        </>}
      </View>
    </Body>
  </Page>;
}
