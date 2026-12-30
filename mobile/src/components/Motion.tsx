import { useEffect, useRef } from "react";
import { WebView } from "react-native-webview";
import { html } from "../lib/motion-html";
import type { MotionProps } from "./MotionProps";

const source = { html };

// No account data, messages, prompts, URLs or user-supplied scripts enter
// this surface. Its entire input is the current stage, gesture and palette.
export function Motion({ frame, onPaint }: MotionProps) {
  const view = useRef<WebView<unknown>>(null);
  const ready = useRef(false);
  const payload = JSON.stringify(frame);
  useEffect(() => {
    if (ready.current) view.current?.postMessage(payload);
  }, [payload]);
  return <WebView<unknown> ref={view} source={source} originWhitelist={["*"]} incognito
    mediaCapturePermissionGrantType="deny"
    style={{ backgroundColor: "transparent", flex: 1 }} containerStyle={{ backgroundColor: "transparent" }}
    scrollEnabled={false} bounces={false} showsHorizontalScrollIndicator={false} showsVerticalScrollIndicator={false}
    automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never" allowFileAccess={false}
    allowUniversalAccessFromFileURLs={false} allowFileAccessFromFileURLs={false} domStorageEnabled={false}
    javaScriptCanOpenWindowsAutomatically={false} setSupportMultipleWindows={false}
    onShouldStartLoadWithRequest={request => request.url === "about:blank"}
    onLoadStart={() => { ready.current = false; }}
    onMessage={({nativeEvent}) => {
      if (nativeEvent.data === "painted") onPaint();
      if (nativeEvent.data === "ready") { ready.current = true; view.current?.postMessage(payload); }
    }} />;
}
