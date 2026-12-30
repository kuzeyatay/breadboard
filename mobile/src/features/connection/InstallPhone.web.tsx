import { useState } from "react";
import { View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { Check, Copy, PlusSquare, Share } from "lucide-react-native";
import { Body, Button, Label, Notice, Page } from "../../components/ui/controls";
import { Mark } from "../../components/Artwork";
import { useTheme } from "../../lib/theme";

export function InstallPhone({link}:{link:string}){
  const t=useTheme(),[copied,setCopied]=useState(false),[error,warn]=useState("");
  async function copy(){
    try {await navigator.clipboard.writeText(link);setCopied(true);warn("");}
    catch {warn("Open this page in Safari and allow copying, then try again.");}
  }
  return <SafeAreaProvider style={{flex:1,backgroundColor:t.page}}><Page>
    <Body style={{flexGrow:1,justifyContent:"center",paddingHorizontal:26,paddingVertical:28}}>
      <View style={{gap:22,width:"100%",maxWidth:392,alignSelf:"center"}}>
        <Mark size={44}/>
        <Label accessibilityRole="header" title size={30} tone="heading">Install Breadboard</Label>
        <View style={{flexDirection:"row",gap:14}}>
          <Share size={22} color={t.accent}/><Label style={{flex:1,lineHeight:24}}>In Safari, tap <Label bold>Share</Label> and choose <Label bold>Add to Home Screen</Label>.</Label>
        </View>
        <View style={{flexDirection:"row",gap:14}}>
          <PlusSquare size={22} color={t.accent}/><Label style={{flex:1,lineHeight:24}}>Keep <Label bold>Open as Web App</Label> on. Tap <Label bold>Add</Label>, then open Breadboard from your Home Screen to connect.</Label>
        </View>
        <Label tone="dim" size={15} style={{lineHeight:22}}>If asked to pair, scan the code inside Breadboard. If it has expired, show a new one on your computer.</Label>
        <Button kind="secondary" icon={copied?Check:Copy} title={copied?"Pairing link copied":"Copy pairing link"} onPress={copy}/>
        {!!error && <Notice text={error}/>}
      </View>
    </Body>
  </Page></SafeAreaProvider>;
}
