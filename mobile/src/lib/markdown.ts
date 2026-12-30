import { Marked, type TokenizerExtension } from "marked";

// Tokenize before Markdown escapes and emphasis. A matched pair inside a
// fenced block, code span or escaped dollar stays literal.
const begin=/^\\begin\{(align(?:at)?\*?|aligned(?:at)?|gather(?:ed)?\*?|multline\*?|equation\*?|cases|[pbBvV]?matrix|split)\}/;
const maxLength=6000;
function endIndex(src:string,start:number,end:string,single:boolean) {
  let at=start;
  while(at<Math.min(src.length,maxLength)){
    const position=src.indexOf(end,at);
    if(position<0 || position>maxLength)return -1;
    let slashes=0;
    for(let i=position-1;i>=0 && src[i]==="\\";i--)slashes++;
    if(slashes%2===0 && (!single || (!/\s/.test(src[position-1]) && !/\d/.test(src[position+1]))))return position;
    if(single && slashes%2===0)return -1;
    at=position+1;
  }
  return -1;
}
function formula(input:string,block:boolean) {
  const src=block?input.replace(/^ {0,3}/,""):input;
  const environment=src.startsWith("\\begin{")?begin.exec(src)?.[1]:undefined;
  const display=!!environment || src.startsWith("$$") || src.startsWith("\\[");
  const single=!display && src[0]==="$";
  if(block && !display || !display && !single && !src.startsWith("\\("))return;
  const first=single?1:environment?0:2;
  if(single && (!src[1] || /\s/.test(src[1])))return;
  const end=environment?"\\end{"+environment+"}":single?"$":src[0]==="$"?"$$":display?"\\]":"\\)";
  const at=endIndex(src.slice(0,maxLength+end.length),first,end,single);
  if(at<=first)return;
  const raw=src.slice(0,at+end.length);
  if(single && /[\r\n`]/.test(raw))return;
  const text=(environment?raw:src.slice(first,at)).trim();
  if(!text)return;
  const after=src.slice(raw.length);
  const spaces=block?/^[ \t]*(?:\r?\n|$)/.exec(after)?.[0]:undefined;
  if(block && spaces===undefined)return;
  return {type:block?"texBlock":"texInline",display,text,
    raw:input.slice(0,input.length-src.length+raw.length+(spaces?.length??0))};
}
const inline:TokenizerExtension={
  name:"texInline",level:"inline",
  start:src=>{const i=src.search(/\$|\\(?:\(|\[|begin\{)/);if(i>=0)return i;},
  tokenizer:src=>formula(src,false),
};
const block:TokenizerExtension={
  name:"texBlock",level:"block",
  start:src=>{const i=src.search(/(?:^|\n) {0,3}(?:\$\$|\\\[|\\begin\{)/);if(i>=0)return i;},
  tokenizer:src=>formula(src,true),
};
const reader=new Marked({gfm:true,extensions:[inline,block]});
export function readMarkdown(src:string) {return reader.lexer(src);}
