import assert from "node:assert/strict";
import test from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { VFile } from "vfile";
import { hasChatPlot, readChatPlot } from "../src/lib/chat-plot.ts";
import { chatPlotSvg } from "../src/lib/chat-plot-svg.ts";
import { remarkChatDiagrams } from "../src/lib/chat-markdown-diagram.ts";

const spec = {x:["Elapsed time (s)",0,4],y:"Temperature (°C)",f:"-12+6*(1-exp(-x/2))",at:2};
const source = (changes={}) => JSON.stringify({...spec,...changes});
const fence = "```bb-plot\n"+source()+"\n```";
const nearly = (a, b, margin=1e-10) => assert.ok(Math.abs(a-b)<margin, a+" is not near "+b);
function render(value) {
  const tree=fromMarkdown(value);
  remarkChatDiagrams()(tree,new VFile(value));
  return tree.children;
}

test("sample and mark the actual function in the reader's units, including both endpoints", () => {
  const plot=readChatPlot(source());
  assert.equal(plot.xLabel,spec.x[0]);
  const {samples,mark}=plot.lines[0];
  nearly(samples[0],-12);
  nearly(samples.at(-1),-6-6/Math.exp(2));
  nearly(mark,-6-6/Math.E);
  samples.forEach((v,i)=>nearly(v,-6-6/Math.exp(2*i/(samples.length-1))));
  const svg=chatPlotSvg(source());
  assert.equal(svg.properties.role,"img");
  assert.match(svg.properties["aria-label"],/Elapsed time \(s\)/);
  assert.match(svg.properties["aria-label"],/Temperature/);
  const path=svg.children.find(n=>n.tagName==="polyline").properties.points.split(" ");
  const {cx,cy}=svg.children.find(n=>n.tagName==="circle").properties;
  assert.equal(path[(path.length-1)/2],cx+","+cy);
  assert.ok(Number(path[0].split(",")[1])>Number(path.at(-1).split(",")[1]));
});

test("read minus, powers, products, parentheses, trig and scientific notation as math", () => {
  for (const [f,n] of [
    ["-x^2",-4], ["(-x)^2",4], ["x^-2",0.25], ["x^3^2",512], ["2*x/4*3",3],
    ["1e-3*x + 2E+2",200.002], ["-(x-3) * +x - .25",1.75], ["2**(-x)",0.25],
    ["sin(π*x/4) + cos(pi*x)",2], ["sqrt(x^2) + abs(−x)",4], ["ln(e^x)",2],
  ]) nearly(readChatPlot(source({f,x:["x",1,3]})).lines[0].mark,n);
});

test("a sudden step has separate sides, without a made-up ramp through the event", () => {
  const input=source({x:["Seconds",-1,4],y:"Flow (L/s)",f:"3",at:0,before:[0,-2]});
  const graph=readChatPlot(input);
  assert.equal(graph.lines[0].mark,3);
  assert.deepEqual(graph.before,{until:0,level:-2});
  const svg=chatPlotSvg(input);
  const caps=svg.children.filter(n=>n.tagName==="circle").map(n=>n.properties);
  assert.equal(caps.length,2);
  assert.equal(caps[0].fill,"none");
  assert.notEqual(caps[1].fill,"none");
  assert.equal(caps[0].cx,caps[1].cx);
  assert.ok(caps[0].cy>caps[1].cy);
  const points=svg.children.find(n=>n.tagName==="polyline").properties.points.split(" ");
  assert.equal(points[0],caps[1].cx+","+caps[1].cy);
  assert.ok(points.every(p=>Number(p.split(",")[1])===caps[1].cy));
  assert.match(svg.properties["aria-label"],/−2 before 0/);
});

test("the expression starts at the event and only a real change of value needs an open end",()=>{
  const spec={x:["Time (s)",-2,8],y:"Stored volume (L)",before:[1,6],f:"6+sqrt(x-1)"};
  for (const [at,expected] of [[-2,6],[0,6],[1,6],[2,7],[5,8]]) {
    const input=source({...spec,at});
    const curve=readChatPlot(input).lines[0];
    nearly(curve.mark,expected);
    nearly(curve.samples[0],6);
    nearly(curve.samples.at(-1),6+Math.sqrt(7));
    assert.equal(chatPlotSvg(input).children.filter(n=>n.tagName==="circle").length,1);
  }
});

test("bounded functions support two arguments and retain arithmetic and resolution checks",()=>{
  for (const f of ["min(5,max(-1,x^2))","max(2,min(x+2,10))","4+max(1-x,0)"]) {
    nearly(readChatPlot(source({f})).lines[0].mark,4);
  }
  for (const f of ["max(x)","min(,3)","max(x,3,8)","min(1,1/x)","min(-1,sqrt(-x))","max(window,x)"]) {
    assert.equal(readChatPlot(source({f})),null);
  }
  for (const before of [0,"bad",[0,5],[4,3],[5,3],[1],[2,"z"],[1,3,true],[0.0001,3],null]) {
    assert.equal(readChatPlot(source({before})),null);
  }
  // A needle thinner than the grid must not acquire an impossible marker.
  const at=1.145567;
  assert.equal(readChatPlot(source({at,f:"x+10*exp(-1e18*(x-1.145567)^2)"})),null);
});

test("a single coordinate system exposes the actual crossing of named functions", () => {
  const input=source({x:["Visits",0,12],y:"Cost",f:{A:"24+2*x",B:"5*x"},at:8});
  const plot=readChatPlot(input);
  assert.deepEqual(plot.lines.map(l=>l.mark),[40,40]);
  const svg=chatPlotSvg(input);
  const [a,b]=svg.children.filter(n=>n.tagName==="polyline");
  assert.notEqual(a.properties.strokeDasharray,b.properties.strokeDasharray);
  assert.match(svg.properties["aria-label"],/A .*40.*B .*40/);
  const marks=svg.children.filter(n=>n.tagName==="circle");
  assert.equal(marks[0].properties.cy,marks[1].properties.cy);
});

test("a meaningful series label can include the normalization used on a shared axis", () => {
  const plot = chatPlotSvg(source({f:{"Signal relative to initial amplitude":"exp(-x)"}}));
  assert.match(plot.properties["aria-label"],/relative to initial amplitude/);
});

test("reject markup, code, non-finite values, unbounded work and unresolved singularities", () => {
  for (const f of ["1/0","0/0","1/(x-1.501)","sin(128*pi*x)","tan(x)","sqrt(-x)","x^","log(x)","5x","x xyz","1 2","x..0",
    "constructor","this","globalThis","a(x)","Math.exp(x)","__proto__","alert(x)","x;throw x",
    "x!","3 > 1","(x)()","[x]","(x",")x","x+1)", "(".repeat(90)+"x"+")".repeat(90),
    "",null,{},["x"],{A:"x",B:"x",C:"x",D:"x"}]) {
    assert.equal(readChatPlot(source({f})),null,JSON.stringify(f));
  }
  for (const change of [{x:["",0,1]}, {x:["x","0",1]}, {x:["x",4,4]}, {x:["x",4,0]},
    {x:["x",-1e308,1e308]}, {at:"2"}, {at:9}, {y:"<image>"}, {y:"ab\u202e123"}, {onclick:"x"}]) {
    assert.equal(chatPlotSvg(source(change)),null,JSON.stringify(change));
  }
  for (const input of ["null","",source().repeat(1000),"{","[]","{}"]) assert.equal(chatPlotSvg(input),null);
});

test("a graph is a standalone, non-selectable static figure. Preserve snippets, literal examples and streaming fragments", () => {
  const tree=render("Before\n\n"+fence+"\n\nAfter");
  assert.deepEqual(tree.map(n=>n.data?.hName??n.type),["paragraph","figure","paragraph"]);
  assert.equal(tree[1].data.hChildren[0].tagName,"svg");
  assert.equal(tree[1].data.hProperties["data-selection-exclude"],"");
  for (const example of [fence.slice(0,-1),fence.slice(0,-3),fence.replace("bb-plot","json"),fence.replace("bb-plot","bb-plot example"),
    fence.replace("exp(","unknown("),"~~~~markdown\n"+fence+"\n~~~~",fence.replace("```bb","````bb")]) {
    const nodes=render(example);
    assert.equal(nodes[0].type,"code",example);
    assert.equal(hasChatPlot(example),false,example);
  }
  assert.equal(render(fence.replaceAll("```","~~~"))[0].data.hName,"figure");
  const many=render((fence+"\n\n").repeat(10));
  assert.equal(many.filter(n=>n.data?.hName==="figure").length,8);
});

test("the routing check agrees with rendering for Markdown quoting, precision and budget limits", () => {
  for (const value of [fence, "  "+fence, fence.replaceAll("```","~~~~"), fence.replaceAll("```","````"),
    fence.replaceAll("\n","\r\n"), fence.replace("```bb","``` bb")]) {
    assert.ok(hasChatPlot(value),value);
    assert.equal(render(value)[0].data?.hName,"figure",value);
  }
  for (const value of ["> "+fence.replaceAll("\n","\n> "),fence.replace("0,4","0,1e90"),
    (fence.replace("exp(","unknown(")+"\n\n").repeat(8)+fence]) {
    assert.equal(hasChatPlot(value), false, value);
    assert.ok(!render(value).some(n=>n.data?.hName==="figure"));
  }
});

test("the scale resolves close ticks in scientific notation without losing a distinct label", () => {
  const svg = chatPlotSvg(source({x:["Distance",2e-7,2.0008e-7],y:"Energy", f:"1e13*x",at:2.0005e-7}));
  const labels=svg.children.filter(n=>n.tagName==="text").map(n=>n.children[0].value);
  assert.equal(new Set(labels).size,labels.length);
  assert.match(svg.properties["aria-label"],/2\.0005e[−-]7, 2000500/);
});

test("constant, small and large scales always produce bounded finite SVG coordinates with readable axes", () => {
  for (const f of ["-65","0","1e-15*x","1e20*x","2+x^2","-5*exp(-x)"]) {
    const svg=chatPlotSvg(source({f}));
    assert.ok(svg,f);
    assert.doesNotMatch(JSON.stringify(svg),/Infinity|NaN/);
    const path=svg.children.find(n=>n.tagName==="polyline");
    for (const p of path.properties.points.split(" ")) {
      const [x,y]=p.split(",").map(Number);
      assert.ok(x>=0&&x<=380&&y>=32&&y<=192);
    }
  }
});
