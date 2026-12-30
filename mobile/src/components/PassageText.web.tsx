import { useEffect, useRef, type ReactNode } from "react";
import { ScrollView, View } from "react-native";
import type { Highlight } from "../lib/passages";
import { Label } from "./ui/controls";

// Detect the live selection without reading anything outside the source view.
// Let the action finish when tapping a button dismisses Safari's selection.
export function SelectionArea({children,onHighlight}:{children:ReactNode;onHighlight?:(s?:Highlight)=>void}) {
  const view=useRef<React.ComponentRef<typeof View>>(null);
  const callback=useRef(onHighlight);
  callback.current=onHighlight;
  const enabled=!!onHighlight;
  useEffect(()=>{
    if(!enabled)return;
    let timer:ReturnType<typeof setTimeout>|undefined;
    let owned=false;
    const listen=()=>{
      clearTimeout(timer);
      const selection=window.getSelection();
      const node=view.current as unknown as HTMLElement;
      if(!selection?.rangeCount || selection.isCollapsed || !node?.contains(selection.anchorNode) || !node.contains(selection.focusNode)){
        if(owned)timer=setTimeout(()=>{owned=false;callback.current?.();},330);
        return;
      }
      const before=selection.getRangeAt(0).cloneRange();
      before.selectNodeContents(node);
      const range=selection.getRangeAt(0);
      before.setEnd(range.startContainer,range.startOffset);
      owned=true;
      callback.current?.({text:selection.toString().slice(0,4001),start:before.toString().length});
    };
    document.addEventListener("selectionchange",listen);
    return ()=>{clearTimeout(timer); document.removeEventListener("selectionchange",listen);};
  },[enabled]);
  return <View ref={view}>{children}</View>;
}
export function PassageText({body,choose}:{body:string;choose:(range:Highlight)=>void}) {
  return <ScrollView style={{flex:1}}><SelectionArea onHighlight={range=>{if(range)choose(range);}}>
    <Label selectable style={{lineHeight:25}}>{body}</Label>
  </SelectionArea></ScrollView>;
}
