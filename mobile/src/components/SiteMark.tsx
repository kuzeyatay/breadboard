import { Text, View } from "react-native";
import { dark, useTheme } from "../lib/theme";
import { EngineIcon, siteEngine } from "./EngineIcon";

// Like Safari's letter fallback, keep a consistent identity for each host.
// No requests to result sites until someone actually follows a link.
const colors = [["#d8e5f7","#264477"],["#d3ebdf","#175143"],["#fee4cd","#723406"],
  ["#e7dff9","#54377a"],["#eeeef3","#343643"],["#d3edf4","#19536a"]];
export function SiteMark({name,size=32,url}:{name:string;size?:number;url?:string}){
  const night=useTheme()===dark;
  const engine=url && siteEngine(url);
  if(engine)return <View style={{width:size,height:size,alignItems:"center",justifyContent:"center"}}>
    <EngineIcon engine={engine} size={size*.9}/>
  </View>;
  let seed=0;
  for(let i=0;i<name.length;i++)seed=(seed*31+name.charCodeAt(i))>>>0;
  const [light,deep]=colors[seed%colors.length];
  return <View accessible={false} style={{width:size,height:size,borderRadius:size/2,alignItems:"center",
    justifyContent:"center",backgroundColor:night?deep:light}}>
    <Text style={{fontWeight:"600",fontSize:size*.52,color:night?light:deep}}>{name[0]?.toUpperCase()}</Text>
  </View>;
}
