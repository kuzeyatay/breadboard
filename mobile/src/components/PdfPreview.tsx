// Derived from T3 Code's PdfPreview. Both platforms use our own PDF.js
// reader so the phone needs only a document ticket, even on Android.
import { useEffect, useRef } from "react";
import { useTheme, dark } from "../lib/theme";
import { WebView } from "react-native-webview";
import { webViewDecelerationRate } from "../lib/webViewDecelerationRate";
import type { PdfProps } from "./PdfProps";
import { askMenu } from "./PassageText";
import { usePdfRange } from "./usePdfRange";

export function PdfPreview({ uri, bytes, range, page, onPage, onError, onSelection }: PdfProps) {
  const web = useRef<WebView<unknown>>(null);
  const theme=useTheme()===dark?"dark":"light";
  const applyTheme="document.documentElement.dataset.theme='"+theme+"';true;";
  useEffect(()=>{web.current?.injectJavaScript(applyTheme);},[applyTheme]);
  const read = usePdfRange(range,onError);
  const source = useRef(uri ? { uri } : { html: require("../../generated/pdf-reader.js") as string }).current;
  return <WebView<unknown> ref={web} source={source} originWhitelist={["*"]} incognito
    injectedJavaScript={applyTheme} injectedJavaScriptBeforeContentLoaded={applyTheme}
    mediaCapturePermissionGrantType="deny"
    allowFileAccess={false} allowUniversalAccessFromFileURLs={false} allowFileAccessFromFileURLs={false}
    automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never"
    decelerationRate={webViewDecelerationRate} javaScriptCanOpenWindowsAutomatically={false}
    setSupportMultipleWindows={false}
    menuItems={onSelection ? askMenu : undefined}
    onCustomMenuSelection={({nativeEvent:e})=>{
      if(e.key==="inline" || e.key==="chat")onSelection?.({text:e.selectedText},e.key);
    }}
    onShouldStartLoadWithRequest={req => req.url === "about:blank" ||
      (!!uri && req.url.split("#")[0] === uri.split("#")[0])}
    onMessage={({ nativeEvent }) => {
      try {
        const message = JSON.parse(nativeEvent.data);
        if (message.type === "ready" && range) {
          web.current?.injectJavaScript("window.breadboardOpen("+Number(range.size)+","+Number(page)+");true;");
        }
        if (message.type === "range" && range) {
          const {begin,end}=message;
          void read(begin,end,data=>{
            for(let i=0;i<data.length;i+=24576){
              const text=btoa(String.fromCharCode(...data.subarray(i,i+24576)));
              web.current?.injectJavaScript("window.breadboardRange("+begin+",'"+text+"',"+(i+24576>=data.length)+");true;");
            }
          });
        }
        if (message.type === "ready" && bytes) {
          // Multiples of three keep base64 blocks concatenable.
          for (let i = 0; i < bytes.length; i += 24576) {
            const text = btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
            web.current?.injectJavaScript("window.breadboardChunk('" + text + "',0);true;");
          }
          web.current?.injectJavaScript("window.breadboardChunk(''," + Number(page) + ");true;");
        }
        if (message.type === "page" && Number.isSafeInteger(message.page)) onPage(message.page);
        if (message.type === "selection" && typeof message.text==="string") onSelection?.(message.text ? {text:message.text,start:message.start}:undefined);
        if (message.type === "failure") onError();
      } catch { onError(); }
    }}
    onError={onError} onHttpError={onError} style={{ flex: 1, backgroundColor: "transparent" }} />;
}
