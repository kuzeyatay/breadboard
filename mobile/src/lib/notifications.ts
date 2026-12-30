import Constants from "expo-constants";
import { isRunningInExpoGo } from "expo";
import { Platform } from "react-native";
import type { NotificationResponse } from "expo-notifications";

const project=Constants.easConfig?.projectId || Constants.expoConfig?.extra?.eas?.projectId;
export function pushRequirement(){
  if(Platform.OS==="ios" && Constants.expoConfig?.extra?.personalIOS)
    return "Free seven-day signing doesn’t include Apple Push Notifications. Use the Home Screen web app for background alerts, or a build signed with push credentials.";
  if(isRunningInExpoGo())return Platform.OS==="ios" ?
    "For iPhone alerts, select the iPhone web app on your PC and add it in Safari. Open Breadboard from the Home Screen and turn on notifications there. Expo Go can’t receive remote alerts." :
    "Expo Go can’t receive remote alerts. Open the installed web app or a build configured for push.";
  if(!project || (Platform.OS==="android" && !Constants.expoConfig?.extra?.hasFirebase))
    return "This build has no push credentials. Use the Home Screen web app for background notifications.";
  return "";
}
// Loading the native registration module inside Expo Go on Android throws.
function notifications(){ return require("expo-notifications") as typeof import("expo-notifications"); }
export async function subscription(_publicKey:string,ask=true){
  const required=pushRequirement();
  if(required)throw new Error(required);
  const api=notifications();
  if(Platform.OS==="android")await api.setNotificationChannelAsync("breadboard",{
    name:"Breadboard",importance:api.AndroidImportance.HIGH,lightColor:"#9ac6ac",sound:"default",
  });
  let permission=await api.getPermissionsAsync();
  if(!permission.granted && permission.canAskAgain && ask)
    permission=await api.requestPermissionsAsync({ios:{allowAlert:true,allowBadge:true,allowSound:true}});
  if(!permission.granted){
    if(!ask)return null;
    throw new Error("Allow notifications for Breadboard in your device settings, then try again.");
  }
  const {data}=await api.getExpoPushTokenAsync({projectId:project});
  return {provider:"expo" as const,token:data};
}
export async function unsubscribe(){
  if(!pushRequirement())await notifications().dismissAllNotificationsAsync();
}
export function observeNotifications(open:(ref:string)=>void,refresh:()=>void){
  if(pushRequirement())return ()=>{};
  const api=notifications();
  api.setNotificationHandler({handleNotification:async()=>({
    shouldShowBanner:true,shouldShowList:true,shouldPlaySound:false,shouldSetBadge:false,
  })});
  let last="";
  function receive(response:NotificationResponse|null) {
    if(!response || response.actionIdentifier!==api.DEFAULT_ACTION_IDENTIFIER)return;
    const {ref,source}=response.notification.request.content.data ?? {};
    if(source==="breadboard-mobile" && typeof ref==="string" && /^[a-f0-9-]{36}$/.test(ref) && ref!==last){
      last=ref;
      api.clearLastNotificationResponse();
      open(ref);
    }
  }
  const press=api.addNotificationResponseReceivedListener(receive);
  const rotate=api.addPushTokenListener(()=>refresh());
  receive(api.getLastNotificationResponse());
  return ()=>{press.remove();rotate.remove();};
}
