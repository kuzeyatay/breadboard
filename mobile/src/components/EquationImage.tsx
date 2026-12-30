import { memo } from "react";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";
import type { Equation } from "../lib/equations";

export type EquationProps={formula:Equation; source:string; color:string; em:number; inline?:boolean};
export const EquationImage=memo(function EquationImage({formula,source,color,em,inline}:EquationProps) {
  const width=Math.ceil(formula.width*em);
  const height=Math.ceil(formula.height*em);
  return <View accessible accessibilityRole="image" accessibilityLabel={source}
    collapsable={false} style={{width,height,flexShrink:0,
      transform:inline?[{translateY:Math.round(em*formula.descent)}]:undefined}}>
    <SvgXml xml={formula.svg.replaceAll("currentColor",color)} width={width} height={height}/>
  </View>;
});
