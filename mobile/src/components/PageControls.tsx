import { View } from "react-native";
import { ChevronLeft, ChevronRight } from "lucide-react-native";
import { useTheme } from "../lib/theme";
import { Label, Round } from "./ui/controls";

export function PageControls({type,index,total,move}:{
  type:"Page"|"Slide";index:number;total:number;move:(index:number)=>void;
}) {
  const t=useTheme();
  return <View style={{flexDirection:"row",justifyContent:"center",alignItems:"center",gap:12,
    backgroundColor:t.card,borderBottomColor:t.line,borderBottomWidth:1}}>
    <Round bare label={"Previous "+type.toLowerCase()} icon={ChevronLeft} disabled={!index} onPress={()=>move(index-1)}/>
    <Label style={{fontVariant:["tabular-nums"]}} size={15}>{type} {index+1} / {total}</Label>
    <Round bare label={"Next "+type.toLowerCase()} icon={ChevronRight} disabled={index>=total-1} onPress={()=>move(index+1)}/>
  </View>;
}
