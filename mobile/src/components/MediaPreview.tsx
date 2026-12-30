import { useEvent } from "expo";
import { useVideoPlayer, VideoView } from "expo-video";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { AudioLines, Pause, Play, RotateCcw, RotateCw } from "lucide-react-native";
import { useAppForeground } from "../lib/appState";
import { useScreenFocus } from "../lib/session";
import { temporaryPlayback } from "../lib/platform";
import { useTheme } from "../lib/theme";
import { Button, Label } from "./ui/controls";
import type { MediaProps, PlaybackSource } from "./MediaProps";

function elapsed(seconds: number) {
  const s = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function Player({ item, source, onError }: MediaProps & { source: PlaybackSource }) {
  const t = useTheme();
  const foreground = useAppForeground();
  const focused = useScreenFocus();
  const audio = item.viewer === "audio";
  const player = useVideoPlayer({ ...source, contentType: "progressive", useCaching: false }, p => {
    if (audio) p.timeUpdateEventInterval = 0.5;
  });
  const { status } = useEvent(player, "statusChange", { status: player.status });
  const { isPlaying } = useEvent(player, "playingChange", { isPlaying: player.playing });
  const time = useEvent(player, "timeUpdate");
  useEffect(() => { if (status === "error") onError(); }, [status, onError]);
  useEffect(() => { if (!foreground || !focused) player.pause(); }, [foreground, focused, player]);
  if (!audio) return <VideoView style={{ flex: 1, backgroundColor: "#111" }} nativeControls contentFit="contain"
    allowsPictureInPicture={false} player={player} fullscreenOptions={{ enable: true }} />;
  const ready = status === "readyToPlay";
  return <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 18, padding: 18 }}>
    <AudioLines size={62} color={t.accent} strokeWidth={1.5} />
    <Label bold numberOfLines={2} size={19}>{item.name}</Label>
    <Label tone="dim" style={{ fontVariant: ["tabular-nums"] }}>{elapsed(time?.currentTime ?? 0)} / {elapsed(player.duration)}</Label>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 7 }}>
      <Button compact title="10s" icon={RotateCcw} kind="secondary" disabled={!ready} onPress={() => player.seekBy(-10)} />
      <Button title={isPlaying ? "Pause" : "Play"} icon={isPlaying ? Pause : Play} disabled={!ready}
        onPress={() => isPlaying ? player.pause() : player.play()} />
      <Button compact title="10s" icon={RotateCw} kind="secondary" disabled={!ready} onPress={() => player.seekBy(10)} />
    </View>
  </View>;
}

export function MediaPreview({ item, source, bytes, onError }: MediaProps) {
  const [temporary, setTemporary] = useState<PlaybackSource>();
  useEffect(() => {
    if (source || !bytes) return;
    let alive = true;
    let remove: (() => void) | undefined;
    void temporaryPlayback(item.name, bytes).then(file => {
      remove = () => { if (file.exists) file.delete(); };
      if (!alive) return remove();
      setTemporary({ uri: file.uri });
    }).catch(() => { if (alive) onError(); });
    return () => { alive = false; remove?.(); };
  }, [item.name, bytes, source, onError]);
  const current = source || temporary;
  return current ? <Player item={item} source={current} onError={onError} /> : null;
}
