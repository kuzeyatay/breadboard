import { useEffect, useState } from "react";
import type { MediaProps } from "./MediaProps";

export function MediaPreview({ item, source, bytes, onError }: MediaProps) {
  const [url, setUrl] = useState(source?.uri);
  useEffect(() => {
    if (source) { setUrl(source.uri); return; }
    if (!bytes) return;
    const blob = URL.createObjectURL(new Blob([bytes as BlobPart], { type: item.mime }));
    setUrl(blob);
    return () => URL.revokeObjectURL(blob);
  }, [source, bytes, item.mime]);
  const audio = item.viewer === "audio";
  return <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, alignItems: "center",
    justifyContent: "center", background: audio ? "transparent" : "#111", padding: audio ? 20 : 0 }}>
    {url && (audio ? <audio aria-label={item.name} src={url} controls preload="metadata" onError={onError} style={{ width: "100%" }} /> :
      <video aria-label={item.name} src={url} controls preload="metadata" playsInline onError={onError}
        style={{ display: "block", maxHeight: "100%", width: "100%" }} />)}
  </div>;
}
