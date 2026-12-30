import { AppRegistry } from "react-native";
import App from "./App";
import { installedWebApp } from "./lib/platform.web";
import { InstallPhone } from "./features/connection/InstallPhone.web";
import { stageInstall } from "./features/connection/install-handoff.web";

// The fragment never reaches the relay and is not saved in history, in the
// manifest start URL or in the icon’s launch URL. Only the installed app pairs.
const install=/^#install=([a-f0-9]{64})$/.exec(location.hash);
if(install){
  if (installedWebApp) history.replaceState(null,"","/#link="+install[1]);
  else {
    history.replaceState(null,"","/");
    stageInstall(install[1]);
  }
}
const link=install && !installedWebApp ? location.origin+"/#link="+install[1] : "";

AppRegistry.registerComponent("Breadboard", () => link ? ()=><InstallPhone link={link}/> : App);
const root = document.getElementById("root");
if (!root) throw new Error("Missing application container.");
// iOS keeps the layout viewport tall when the software keyboard opens.
// Follow the visible screen without interfering with pinch zoom or desktop scroll.
const visible=window.visualViewport;
if(visible){
  let frame=0;
  const adjust=()=>{
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(()=>{
      if(Math.abs(visible.scale-1)>.02)return;
      const keyboard=window.innerHeight-visible.height>90;
      root.style.height=keyboard ? Math.round(visible.height)+"px" : "";
      root.style.transform=keyboard && visible.offsetTop>0 ? "translateY("+Math.round(visible.offsetTop)+"px)" : "";
    });
  };
  visible.addEventListener("resize",adjust);
  visible.addEventListener("scroll",adjust);
  window.addEventListener("pageshow",adjust);
  adjust();
}
// React Native Web's AppRegistry accepts a DOM element, while the shared
// React Native declarations type rootTag as the opaque native view handle.
type WebRegistry = { runApplication(name: string, options: { rootTag: HTMLElement }): void };
(AppRegistry as unknown as WebRegistry).runApplication("Breadboard", { rootTag: root });
if ("serviceWorker" in navigator && (installedWebApp || !location.hostname.endsWith(".trycloudflare.com"))) {
  void navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch(() => {});
}
