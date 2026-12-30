import { memo } from "react";
import type { EquationProps } from "./EquationImage";

// An inert data image works offline. Keep the original expression available
// to screen readers and to the browser's text selection / Ask here actions.
export const EquationImage=memo(function EquationImage({formula,source,color,em,inline}:EquationProps){
  const svg=formula.svg.replaceAll("currentColor",color);
  return <span role="math" aria-label={source} style={{position:"relative",display:"inline-block",
    verticalAlign:inline?-formula.descent*em:0,width:Math.ceil(formula.width*em),height:Math.ceil(formula.height*em),
    lineHeight:0,flexShrink:0}}>
    <img aria-hidden="true" alt="" draggable={false} style={{height:"100%",width:"100%",userSelect:"none"}}
      src={"data:image/svg+xml;charset=utf-8,"+encodeURIComponent(svg)}/>
    <span style={{position:"absolute",inset:0,overflow:"hidden",fontSize:1,lineHeight:1,color:"transparent"}}>{source}</span>
  </span>;
});
