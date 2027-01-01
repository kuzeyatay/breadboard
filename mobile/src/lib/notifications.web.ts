import { installedWebApp } from "./platform.web";

const apple=/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform==="MacIntel" && navigator.maxTouchPoints>1);
// Only the free-signed iPhone app needs a relay for its alerts.
export const relayedAlerts=false;
export function pushRequirement(){
  if(apple && !installedWebApp)return "Install Breadboard from Safari and open the Home Screen icon to receive alerts on iPhone or iPad.";
  if(!installedWebApp && location.hostname.endsWith(".trycloudflare.com"))
    return "Add Breadboard to your Home Screen first. Open the installed app to turn on notifications.";
  if(!isSecureContext || !("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window))
    return "Use an installed web app with notifications enabled. iPhone and iPad require iOS 16.4 or later.";
  return "";
}
function keyBytes(value:string) {
  const encoded=value.replaceAll("-","+").replaceAll("_","/");
  return Uint8Array.from(atob(encoded.padEnd(Math.ceil(encoded.length/4)*4,"=")),c=>c.charCodeAt(0));
}
async function worker(){
  const registration=await navigator.serviceWorker.register("/sw.js",{scope:"/",updateViaCache:"none"});
  if(registration.active)return registration;
  return Promise.race([navigator.serviceWorker.ready,new Promise<never>((_,reject)=>
    setTimeout(()=>reject(new Error("Couldn’t start notifications. Reopen Breadboard and try again.")),20000))]);
}
export async function subscription(publicKey:string,ask=true){
  const required=pushRequirement();
  if(required)throw new Error(required);
  // Safari requires the prompt to be entered directly from the switch tap.
  const permission=Notification.permission==="default" && ask ? await Notification.requestPermission() : Notification.permission;
  if(permission!=="granted"){
    if(!ask)return null;
    throw new Error("Allow notifications for Breadboard in your device settings, then try again.");
  }
  const manager=(await worker()).pushManager;
  const key=keyBytes(publicKey);
  let sub=await manager.getSubscription();
  if(sub){
    const existing=new Uint8Array(sub.options.applicationServerKey??new ArrayBuffer(0));
    if(existing.length!==key.length || !key.every((part,i)=>existing[i]===part)){
      await sub.unsubscribe();
      sub=null;
    }
  }
  if(!sub)sub=await manager.subscribe({userVisibleOnly:true,applicationServerKey:key});
  return {provider:"web" as const,...sub.toJSON()};
}
export async function unsubscribe(){
  if(pushRequirement())return;
  const registration=await navigator.serviceWorker.getRegistration("/");
  const old=await registration?.pushManager.getSubscription();
  if(old)await old.unsubscribe();
  const messages=await registration?.getNotifications();
  messages?.forEach(notification=>notification.close());
}
export function observeNotifications(open:(ref:string)=>void,refresh:()=>void){
  const match=/^#notice=([a-f0-9-]{36})$/.exec(location.hash);
  if(match){
    history.replaceState(history.state,"",location.pathname);
    open(match[1]);
  }
  const receive=({data}:MessageEvent)=>{
    if(data?.source!=="breadboard-mobile")return;
    if(data.type==="renew")refresh();
    if(data.type==="open" && typeof data.ref==="string" && /^[a-f0-9-]{36}$/.test(data.ref))open(data.ref);
  };
  navigator.serviceWorker?.addEventListener("message",receive);
  return ()=>navigator.serviceWorker?.removeEventListener("message",receive);
}
