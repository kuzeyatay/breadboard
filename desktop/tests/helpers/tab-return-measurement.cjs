// Same fixture and production tab manager for resident, cooperative sleep and
// new-document trials. Uses targeted webContents events, never the OS pointer.
const assert = require("node:assert/strict");

module.exports = async function measureReturns({tabs,host,shell,switches,ids,positions,sleep,until,
  prediction,metrics,cpuMs,network,documents,residentOnly=false,colors=["7baf23","8d25b0"]}) {
  const series = [];
  const clock = () => performance.now();
  const elapsed = start => Math.round((clock()-start)*10)/10;
  const current = id => host.tabs.find(t=>t.id===id);
  const pixel = async () => (await shell.capturePage({x:280,y:280,width:2,height:2})).toBitmap().subarray(0,3).toString("hex");
  // The resident comparison must include a switch immediately after
  // restore, before delayed spare-pool replenishment can mask a stall.
  if (!residentOnly) await sleep(500);
  for (const mode of (residentOnly ? ["resident"] : prediction ? ["unloaded"] : ["resident", "sleeping", "unloaded"])) {
    for (let i=0; i<switches; i++) {
      const index = i%2, id=ids[index], tab=current(id);
      assert.notEqual(id,host.activeId);
      assert.equal(await pixel(), colors[1-index], "source visible");
      const oldPage=tab.contents;
      const clicks = await oldPage.mainFrame.executeJavaScript("window.clicks");
      const before=tabs.lifecycleCounts();
      if (mode!=="resident") {
        for(const other of host.tabs) other.keepLoaded=other!==tab;
        tab.backgroundSince=Date.now()-700000;
        if(tab.returns) tab.returns.reopenedAt=undefined;
        await until(async()=>{
          if(mode==="sleeping") await tabs.sleepIdleTabs();
          else await tabs.unloadIdleTabs();
          return mode==="sleeping" ? tab.sleeping : current(id).dormantHost && current(id).savedView;
        },"lifecycle transition");
      }
      let hover;
      if (prediction) {
        // The real preload requires a trusted event. Inject only into this
        // fixture's shell. Do not move the OS pointer or navigate on hover.
        const point = await shell.executeJavaScript(`(() => {
          const el=document.querySelector('[data-tab-id="${id}"]');
          const r=el.getBoundingClientRect();
          const x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);
          if(!el.contains(document.elementFromPoint(x,y)))throw Error("tab not hittable");
          return {x,y};
        })()`);
        const away = () => shell.sendInputEvent({type:"mouseMove",x:2,y:2});
        away();
        await sleep(1900);
        const pattern = ["stay","leave","cross","stay","cross"][i%5];
        const startNetwork = network(), live = documents(), startCpu = metrics();
        shell.sendInputEvent({type:"mouseMove", ...point});
        await sleep(pattern==="cross" ? 22 : 170);
        if (pattern!=="stay") away();
        await sleep(pattern==="cross" ? 208 : 60);
        const changes = network();
        const prepared = tabs.lifecycleCounts().prepared > before.prepared;
        const cpu = Object.values(cpuMs(startCpu)).reduce((a,b)=>a+b,0);
        hover = { pattern,prepared,cpuMs:Math.round(cpu*10)/10,connections:changes.connections-startNetwork.connections,
          requests:changes.requests-startNetwork.requests,addedDocuments:documents()-live };
        assert.ok(current(id).dormantHost);
        assert.equal(hover.requests,0,"hover must not send HTTP requests");
        assert.equal(hover.addedDocuments,0,"hover must not open another document");
        if (pattern==="cross") assert.equal(prepared,false,"pointer crossed before dwell");
      }
      const start = clock();
      assert.equal(await shell.executeJavaScript('window.breadboardDesktop.tabs({type:"activate",id:'+id+'})'),true);
      let incorrect=0;
      for (;;) {
        const color=await pixel();
        if (color===colors[index]) break;
        if (!colors.includes(color)) incorrect++;
        if (clock()-start>3000) throw Error(mode+": no live pixels");
        await sleep(2);
      }
      const visibleMs=elapsed(start);
      const page=current(id).contents;
      assert.equal(page!==oldPage,mode==="unloaded");
      for(const type of ["mouseDown","mouseUp"]) page.sendInputEvent({type,x:100,y:120,button:"left",clickCount:1});
      const expected = mode==="unloaded" ? 1 : clicks+1;
      for (;;) {
        const data = await page.mainFrame.executeJavaScript("({clicks,offset:scrollY,sleeping})");
        if (data.clicks===expected) {
          assert.equal(data.sleeping,false);
          assert.equal(data.offset, positions.get(id), "position on first input");
          break;
        }
        if (clock()-start>1500) throw Error(mode+": lost first click");
        await sleep(3);
      }
      const usableMs=elapsed(start);
      assert.equal(host.activeId,id);
      assert.equal(host.presentedId,id);
      if (mode==="sleeping") assert.equal(tabs.lifecycleCounts().wakes,before.wakes+1);
      if (mode==="unloaded") assert.equal(tabs.lifecycleCounts().restored,before.restored+1);
      series.push({mode,visibleMs,usableMs,incorrect,...(hover ? {hover} : {})});
      await sleep(140);
    }
    console.log(mode, series.filter(s=>s.mode===mode).length);
  }
  return series;
};
