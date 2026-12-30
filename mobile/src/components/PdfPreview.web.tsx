import { useEffect, useRef } from "react";
import type { PdfProps } from "./PdfProps";
import { usePdfRange } from "./usePdfRange";
import { useTheme, dark } from "../lib/theme";

export function PdfPreview({ uri, bytes, range, page, onPage, onError, onSelection }: PdfProps) {
  const ref = useRef<HTMLIFrameElement>(null);
  const theme=useTheme()===dark?"dark":"light";
  const applyTheme=()=>{
    const root=ref.current?.contentDocument?.documentElement;
    if(root)root.dataset.theme=theme;
  };
  useEffect(applyTheme,[theme]);
  const read = usePdfRange(range,onError);
  useEffect(() => {
    const receive = (e: MessageEvent) => {
      if (e.origin !== location.origin || e.source !== ref.current?.contentWindow) return;
      if (e.data?.type === "ready" && range) {
        ref.current?.contentWindow?.postMessage({type:"open",size:range.size,page},location.origin);
      }
      if (e.data?.type === "range" && range) {
        const {begin,end}=e.data;
        void read(begin,end,bytes=>ref.current?.contentWindow?.postMessage({type:"range",begin,bytes:bytes.buffer},
          location.origin,[bytes.buffer as ArrayBuffer]));
      }
      if (e.data?.type === "ready" && bytes) {
        ref.current?.contentWindow?.postMessage({ type: "document", bytes, page }, location.origin);
      }
      if (e.data?.type === "page" && Number.isSafeInteger(e.data.page)) onPage(e.data.page);
      if (e.data?.type==="selection" && typeof e.data.text==="string") onSelection?.(e.data.text ? {text:e.data.text,start:e.data.start}:undefined);
      if (e.data?.type === "failure") onError();
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [bytes, page, onPage, onError, onSelection, range, read]);
  return <iframe ref={ref} title="PDF reader" src={uri ?? "/reader.html"} onLoad={applyTheme} style={{ width: "100%", flex: 1, border: 0 }} />;
}
