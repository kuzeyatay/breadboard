import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { WebView } from "react-native-webview";
import { useTheme } from "../lib/theme";
import type { Highlight } from "../lib/passages";

export const askMenu = [{ key:"inline",label:"Ask here" },{ key:"chat",label:"Ask in chat" }];

// Only instantiate the native selection surface on demand. A long transcript
// still renders as native text, with no per-message browser or JS bridge.
export function PassageText({body,choose}:{body:string; choose:(range:Highlight)=>void}) {
  const t=useTheme();
  const source=useMemo(()=>{
    const text=body.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
    return {html:`<!doctype html><html><head>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
      <style>body{font:17px/1.55 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:${t.ink};margin:0;padding:4px 4px 16px;
      user-select:text;-webkit-user-select:text;overflow-wrap:anywhere;white-space:pre-wrap}::selection{background:#e0b55988}</style>
      </head><body><span id="content">${text}</span><script>
      document.addEventListener("selectionchange",function(){
        var s=getSelection(), node=document.getElementById('content').firstChild;
        if(!s || s.isCollapsed || !s.rangeCount || s.anchorNode!==node || s.focusNode!==node)return;
        window.ReactNativeWebView.postMessage(JSON.stringify({text:s.toString().slice(0,4001),start:s.getRangeAt(0).startOffset}));
      });
      </script></body></html>`};
  },[body,t]);
  return <WebView source={source} incognito originWhitelist={["*"]} style={{flex:1,backgroundColor:"transparent"}}
    mediaCapturePermissionGrantType="deny"
    allowFileAccess={false} allowUniversalAccessFromFileURLs={false} allowFileAccessFromFileURLs={false}
    onShouldStartLoadWithRequest={request=>request.url==="about:blank"}
    onMessage={({nativeEvent})=>{
      try {
        const {text,start}=JSON.parse(nativeEvent.data);
        if(Number.isSafeInteger(start) && typeof text==="string" && text && body.slice(start,start+text.length)===text) choose({text,start});
      } catch { /* Ignore stray WebView events. */ }
    }}/>;
}

export function SelectionArea({children,onHighlight}:{children:ReactNode;onHighlight?:(s?:Highlight)=>void}) {
  return <View>{children}</View>;
}
