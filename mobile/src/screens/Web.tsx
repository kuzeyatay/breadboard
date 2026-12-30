import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionSheetIOS, Keyboard, KeyboardAvoidingView, Linking, Modal, Platform, Pressable, Share,
  StyleSheet, Text, TextInput, View,
} from "react-native";
import { WebView } from "react-native-webview";
import { externalBrowser as systemBrowser } from "../native/BrowserMode";
import { WebResults } from "./WebResults";
import {
  ChevronLeft, ChevronRight, ExternalLink, Globe, PanelTop, RotateCw, Share2, X, type LucideIcon,
} from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAskHere } from "../components/AskHere";
import { askMenu } from "../components/PassageText";
import { BreadGlyph } from "../components/Persona";
import { fromTouch, OriginButton, type Origin } from "../components/Presentation";
import { GlassSurface } from "../components/ui/GlassSurface";
import { EngineIcon, siteEngine } from "../components/EngineIcon";
import { Press, Round } from "../components/ui/controls";
import { useScreenFocus, useSession } from "../lib/session";
import { dark, useTheme } from "../lib/theme";
import { hideSearchFooter } from "../lib/search-footer";
import { webSearchUrl } from "../lib/browser-search";
import { webSource, webTarget } from "../lib/web-target";
import { editableAddress, resolveWebInput, siteName } from "../lib/web-input";
import type { Route } from "../types";

const ios=Platform.OS==="ios";
const center={alignItems:"center",justifyContent:"center"} as const;
const styles=StyleSheet.create({
  action:{width:44,height:48,...center},
  group:{height:52,alignItems:"center",justifyContent:"center",flexDirection:"row",borderRadius:26,
    shadowColor:"#000",shadowOpacity:.18,shadowOffset:{width:0,height:3},shadowRadius:10,elevation:5},
  dock:{flexShrink:0,paddingTop:7,flexDirection:"row",alignItems:"center",gap:9},
  scrim:{...StyleSheet.absoluteFill,backgroundColor:"#0005"},
});

type PageAction={title:string;icon:LucideIcon;press:()=>void};
type BrowserRoute=Extract<Route,{screen:"web"}>;
export function WebScreen(route:BrowserRoute) {
  // The installed client's media prompt is unavailable in Android Expo Go.
  // Keep the results and Ask here in the app. Open actual pages in the system browser.
  if(systemBrowser)return <WebResults {...route}/>;
  return <Browser {...route}/>;
}

function Browser({query,url,engine="google",notes}:BrowserRoute) {
  const {back,guardBack,open}=useSession();
  const focused=useScreenFocus();
  const ask=useAskHere({});
  const inset=useSafeAreaInsets();
  const theme=useTheme();
  const night=theme===dark;
  const {page:paper,heading:ink,dim:secondary,accent}=theme;
  const chrome={frost:true,radius:26,fallbackColor:theme.card,tintColor:ios?undefined:theme.composer+"fa"};
  const searchUrl=(text:string)=>webSearchUrl(text,engine)+(engine==="google"?(night?"&cs=1":"&cs=0"):
    engine==="duckduckgo" && night?"&kae=d":"");
  const [destination,navigate]=useState(()=>webTarget(url ?? (query && searchUrl(query))));
  const web=useRef<WebView<unknown>>(null);
  const source=useMemo(()=>destination?{uri:destination}:undefined,[destination]);
  const [nav,update]=useState({url:destination,title:query ?? "",back:false,next:false});
  const [loading,load]=useState(!!destination);
  const [failed,failure]=useState(false);
  const [error,warn]=useState("");
  const [menu,showMenu]=useState(false);
  const [editing,edit]=useState(!destination);
  const [draft,write]=useState("");
  const field=useRef<React.ComponentRef<typeof TextInput>>(null);
  const touch=useRef<Origin|undefined>(undefined);
  const address=webTarget(nav.url);
  const publicUrl=webSource(address);
  const host=address ? siteName(address) : "";
  const title=(nav.title && nav.title!==address ? nav.title : host).slice(0,200);
  const bottom=Math.max(inset.bottom,12);
  const side=Math.max(12,inset.left,inset.right);

  const close=useCallback(()=>{guardBack(null);back();},[guardBack,back]);
  const cancel=useCallback(()=>{
    Keyboard.dismiss();edit(false);warn("");
    if(!destination)close();
  },[destination,close]);
  const previous=useCallback(()=>{
    if(editing)cancel();
    else if(nav.back)web.current?.goBack();
    else close();
  },[editing,cancel,nav.back,close]);
  useEffect(()=>{
    if(!focused)return;
    guardBack(previous);
    return ()=>guardBack(null);
  },[focused,guardBack,previous]);

  const go=(input:string)=>{
    const entry=resolveWebInput(input);
    const safe=entry && webTarget(entry.url ?? searchUrl(entry.query!));
    if(!safe){warn("Enter a search or a public HTTPS address.");return;}
    cancelEdit();
    if(safe===address){web.current?.reload();return;}
    update(old=>({...old,url:safe,title:entry?.query??""}));
    navigate(safe);load(true);failure(false);
  };
  function cancelEdit(){Keyboard.dismiss();edit(false);warn("");}
  const askAbout=(text:string,mode:"inline"|"chat",origin?:Origin)=>{
    if(!ask.enabled || !publicUrl || !text.trim())return;
    ask.ask({anchor:{sourceMessageId:"web:selection",sourceUrl:publicUrl,sourceTitle:failed?host:title},body:text},mode,origin);
  };
  const actions:PageAction[]=[];
  if(notes)actions.push({title:"Open notes",icon:PanelTop,press:()=>open(notes)});
  const openExternal=()=>{
    if(address)void Linking.openURL(address).catch(()=>warn("Couldn’t open the browser."));
  };
  if(nav.next)actions.push({title:"Forward",icon:ChevronRight,press:()=>web.current?.goForward()});
  if(address){
    actions.push({title:"Open in browser",icon:ExternalLink,press:openExternal});
    actions.push({title:"Share link",icon:Share2,press:()=>{
      void Share.share(ios?{url:address}:{message:address}).catch(()=>warn("Couldn’t share this page."));
    }});
  }
  actions.push({title:"Close browser",icon:X,press:close});
  const pageMenu=()=>{
    if(!ios){showMenu(true);return;}
    ActionSheetIOS.showActionSheetWithOptions({title:host,options:[...actions.map(a=>a.title),"Cancel"],
      cancelButtonIndex:actions.length,userInterfaceStyle:night?"dark":"light"},index=>actions[index]?.press());
  };
  const glassButton=(label:string,Icon:LucideIcon,press:()=>void,size=21)=>ios?
    <Round bare icon={Icon} label={label} onPress={press}/>:
    <Press label={label} onPress={press} style={styles.action}><Icon color={ink} size={size} strokeWidth={1.95}/></Press>;
  return <KeyboardAvoidingView style={{flex:1,paddingTop:inset.top,backgroundColor:paper}}
    behavior="padding">
    <View style={{flex:1}}>
      {/* No desktop state or inbound message bridge. Only the OS selection
          action can submit website text to the composer. */}
      {source && <WebView<unknown> ref={web} source={source} nativeID={focused?"breadboard-browser":undefined}
        injectedJavaScript={hideSearchFooter} injectedJavaScriptForMainFrameOnly
        style={{flex:1,backgroundColor:paper}}
        forceDarkOn={night && !!address && !!siteEngine(address)}
        containerStyle={{flex:1,minHeight:0}}
        incognito sharedCookiesEnabled={false} thirdPartyCookiesEnabled={false} originWhitelist={["*"]}
        allowFileAccess={false} allowUniversalAccessFromFileURLs={false} allowFileAccessFromFileURLs={false}
        mixedContentMode="never" javaScriptCanOpenWindowsAutomatically={false} geolocationEnabled={false}
        mediaCapturePermissionGrantType={focused?"prompt":"deny"} allowsInlineMediaPlayback allowsFullscreenVideo
        allowsLinkPreview={false} allowsBackForwardNavigationGestures
        automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never"
        contentInset={{top:0,left:0,right:0,bottom:0}}
        onTouchEnd={event=>{touch.current=fromTouch(event.nativeEvent.pageX,event.nativeEvent.pageY);}}
        onOpenWindow={({nativeEvent})=>{
          const safe=webTarget(nativeEvent.targetUrl);
          if(!safe)warn("Choose a public HTTPS page.");
          else go(safe);
        }}
        onShouldStartLoadWithRequest={event=>{
          if(event.url==="about:blank")return true;
          const permitted=!!webTarget(event.url);
          if(!permitted && event.isTopFrame!==false)warn("Choose a public HTTPS page.");
          return permitted;
        }}
        onNavigationStateChange={state=>{
          const next=webTarget(state.url);
          if(next)update({url:next,title:state.title,back:state.canGoBack,next:state.canGoForward});
        }}
        onLoadStart={()=>{failure(false);load(true);warn("");}} onLoadEnd={()=>load(false)}
        onError={()=>{load(false);failure(true);}}
        renderError={()=><View style={{...StyleSheet.absoluteFill,...center,backgroundColor:paper,paddingHorizontal:32,paddingBottom:14}}>
          <Globe size={37} strokeWidth={1.45} color={secondary}/>
          <Text accessibilityRole="header" style={{color:ink,fontSize:23,fontWeight:"600",marginTop:18,letterSpacing:-.35,textAlign:"center"}}>
            Couldn’t open {host}
          </Text>
          <Text style={{marginTop:9,color:secondary,fontSize:16,textAlign:"center",lineHeight:22}}>
            Check the address and your connection.
          </Text>
          <Press label="Try again" onPress={()=>{failure(false);web.current?.reload();}}
            style={{borderRadius:24,marginTop:22,paddingHorizontal:22,minHeight:46,backgroundColor:accent,...center}}>
            <Text style={{fontSize:16,color:paper,fontWeight:"600"}}>Try again</Text>
          </Press>
        </View>}
        menuItems={ask.enabled && publicUrl ? askMenu:undefined}
        onCustomMenuSelection={({nativeEvent:e})=>{
          if(e.key==="inline" || e.key==="chat")askAbout(e.selectedText,e.key,touch.current);
        }}/>}
      {editing && <Pressable style={styles.scrim} accessibilityLabel="Dismiss address" onPress={cancel}/>}
      {!!error && <View style={{position:"absolute",left:side,right:side,bottom:(editing?9:bottom)+62,
        paddingHorizontal:18,paddingVertical:10,backgroundColor:paper,borderRadius:16,flexDirection:"row",alignItems:"center"}}>
        <Text accessibilityRole="alert" style={{color:ink,fontSize:15,lineHeight:20,flex:1}}>{error}</Text>
        {glassButton("Dismiss error",X,()=>warn(""),18)}
      </View>}
      {/* WKWebView insets move the scroll range but never a site's fixed footer.
          Allocate a separate opaque row to the single address bar and Bread. */}
      <View testID="browser-toolbar" style={[styles.dock,{paddingBottom:editing?9:bottom,paddingHorizontal:side,backgroundColor:paper}]} pointerEvents="box-none">
        {!editing && <GlassSurface {...chrome} isInteractive style={[styles.group,{width:52}]}>
          {glassButton(nav.back?"Previous page":"Back",ChevronLeft,previous,26)}
        </GlassSurface>}
        <GlassSurface {...chrome} style={[styles.group,{flex:1,paddingHorizontal:2}]}>
          {editing ? <>
            <View style={{marginLeft:11}}><EngineIcon engine={engine} size={22}/></View>
            <TextInput autoFocus ref={field} autoCorrect={false} autoCapitalize="none" spellCheck={false} clearButtonMode="while-editing"
              selectTextOnFocus placeholder="Search or enter website" placeholderTextColor={secondary}
              accessibilityLabel="Search or enter website" value={draft} onChangeText={value=>{write(value);warn("");}}
              maxLength={4096} keyboardType={ios?"web-search":"default"} returnKeyType="go" onSubmitEditing={()=>go(draft)}
              style={{color:ink,fontSize:17,flex:1,marginLeft:8,paddingVertical:8}}/>
            {!ios && !!draft && glassButton("Clear address",X,()=>{write("");field.current?.focus();},17)}
          </> : <>
            {glassButton("Page menu",PanelTop,pageMenu,19)}
            <Press label={"Edit address, "+host} style={{flex:1,minHeight:46,...center}} onPress={()=>{
              write(address?editableAddress(address,engine):"");edit(true);
            }}>
              <Text style={{fontSize:15,fontWeight:"500",color:ink,maxWidth:"100%"}} numberOfLines={1}>{host}</Text>
            </Press>
            {loading && !failed?glassButton("Stop loading",X,()=>{web.current?.stopLoading();load(false);},18):
              glassButton("Reload page",RotateCw,()=>{warn("");web.current?.reload();},18)}
          </>}
        </GlassSurface>
        {editing ? <GlassSurface {...chrome} isInteractive style={styles.group}>
          <Press label="Cancel editing" onPress={cancel} style={{minHeight:48,paddingHorizontal:15,...center}}>
            <Text style={{color:ink,fontSize:16,fontWeight:"500"}}>Cancel</Text>
          </Press>
        </GlassSurface> : ask.enabled && !!publicUrl && <GlassSurface {...chrome} isInteractive style={[styles.group,{width:52}]}>
          <OriginButton label="Ask Bread" style={{width:50,height:50,...center}}
            onPress={origin=>askAbout(failed?host:title || publicUrl,"inline",origin)}>
            <BreadGlyph size={34}/>
          </OriginButton>
        </GlassSurface>}
      </View>
      {menu && <Modal visible transparent animationType="fade" onRequestClose={()=>showMenu(false)}>
        <View style={{flex:1,justifyContent:"flex-end",paddingHorizontal:side,paddingBottom:bottom}}>
          <Pressable accessibilityLabel="Dismiss page menu" style={styles.scrim} onPress={()=>showMenu(false)}/>
          <View accessibilityViewIsModal style={{borderRadius:24,backgroundColor:theme.card,padding:12}}>
            <Text style={{fontSize:14,color:secondary,padding:12}} numberOfLines={1}>{host}</Text>
            {actions.map(({title,press,icon:Icon})=><Press key={title} label={title} onPress={()=>{showMenu(false);press();}}
              style={{flexDirection:"row",alignItems:"center",gap:16,minHeight:52,paddingHorizontal:12}}>
              <Icon color={ink} size={21}/><Text style={{fontSize:17,color:ink}}>{title}</Text>
            </Press>)}
          </View>
        </View>
      </Modal>}
      {ask.sheet}
    </View>
  </KeyboardAvoidingView>;
}
