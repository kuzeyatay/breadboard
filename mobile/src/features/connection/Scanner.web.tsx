import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import jsQR from "jsqr";
import { Button, Label } from "../../components/ui/controls";
import { parsePairingUrl } from "./pairing";

// Decode directly from the camera. Neither frames nor unrelated codes leave
// this component, and only the web app's existing origin can receive a grant.
export function Scanner({ connect, close }: { connect: (link: string) => void; close: () => void }) {
  const preview = useRef<HTMLVideoElement>(null);
  const [hint, setHint] = useState("Point the camera at the QR code on your computer.");
  useEffect(() => {
    const video = preview.current;
    if (!video) return;
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    let done = false, timer = 0, stream: MediaStream | undefined;
    const stop = () => {
      done = true;
      clearTimeout(timer);
      stream?.getTracks().forEach(track => track.stop());
      video.srcObject = null;
      canvas.width = canvas.height = 0;
    };
    const frame = () => {
      if (done) return;
      const size = Math.min(video.videoWidth, video.videoHeight);
      if (context && video.readyState >= 2 && size > 0) {
        const px = Math.min(640, size);
        if (canvas.width !== px) canvas.width = canvas.height = px;
        context.drawImage(video, (video.videoWidth-size)/2, (video.videoHeight-size)/2, size, size, 0, 0, px, px);
        const result = jsQR(context.getImageData(0, 0, px, px).data, px, px, { inversionAttempts:"dontInvert" });
        if (result?.data) {
          try {
            parsePairingUrl(result.data, location.origin);
            stop();
            close();
            connect(result.data);
            return;
          } catch {
            setHint("Use a code from this computer. If the relay changed, scan a new install code with iPhone Camera.");
          }
        }
      }
      timer = window.setTimeout(frame, 160);
    };
    const leave = () => { if (document.hidden && !done) { stop(); close(); } };
    document.addEventListener("visibilitychange", leave);
    void (async () => {
      try {
        if (!context) throw Error();
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false, video: { facingMode: { ideal:"environment" }, width:{ideal:1280}, height:{ideal:960} },
        });
        if (done) { stop(); return; }
        video.srcObject = stream;
        await video.play();
        frame();
      } catch {
        if (!done) {
          stop();
          setHint("Allow camera access to scan, or cancel and paste a pairing link.");
        }
      }
    })();
    return () => { document.removeEventListener("visibilitychange", leave); stop(); };
  }, [connect, close]);
  return <View style={{gap:14}}>
    <video muted playsInline ref={preview} aria-label="QR scanner"
      style={{display:"block",width:"100%",aspectRatio:"1",objectFit:"cover",borderRadius:26,background:"#111512"}}/>
    <Label tone="dim" style={{lineHeight:24}}>{hint}</Label>
    <Button title="Cancel scan" kind="quiet" onPress={close}/>
  </View>;
}
