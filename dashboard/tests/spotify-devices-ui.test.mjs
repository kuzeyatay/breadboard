import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";

test("the dock and expanded player switch Spotify devices and keep controls on the selected device", {timeout:60_000}, async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const bundle = await build({
    stdin: {resolveDir:root,loader:"tsx",contents:`
      import React from 'react'; import {createRoot} from 'react-dom/client';
      import {BrowserSpotifyDock,useSpotifyDock} from './src/app/browser/browser-home-widgets';
      function App(){const [open,setOpen]=React.useState(false);return <BrowserSpotifyDock {...useSpotifyDock(true)} open={open} setOpen={setOpen}/>;}
      createRoot(document.getElementById('root')).render(<React.StrictMode><App/></React.StrictMode>);
    `},bundle:true,write:false,platform:"browser",format:"iife",jsx:"automatic",outfile:"devices.js",define:{"process.env.NODE_ENV":'"test"'},
    plugins:[{name:"dock-exports",setup(builder){builder.onLoad({filter:/browser-home-widgets\.tsx$/},({path:filename})=>({
      loader:"tsx",contents:fs.readFileSync(filename,"utf8").replace("function BrowserSpotifyDock(","export function BrowserSpotifyDock(").replace("function useSpotifyDock(","export function useSpotifyDock("),
    }));}}],
  });
  const css = fs.readFileSync(path.join(root,"src/app/globals.css"),"utf8").replace(/^@(?:import|source).*$/gm,"");
  const track = {id:"0123456789abcdefghijAB",uri:"spotify:track:0123456789abcdefghijAB",name:"Ocean Drive",artist:"Duke Dumont",album:"Ocean Drive",imageUrl:null,durationMs:206000};
  let engine = {ready:true,deviceId:"breadboard-device",status:"ready",error:null};
  let playback = {track,isPlaying:true,positionMs:42000,deviceId:engine.deviceId,deviceName:"Breadboard"};
  const localPlayback = structuredClone(playback);
  const secondTrack = {...track, id:"secondtrack1234567890", uri:"spotify:track:secondtrack1234567890", name:"Second song"};
  const saved = new Set([track.id]);
  const collection = {id:"liked-songs",uri:"spotify:collection:tracks",kind:"liked-songs",name:"Liked Songs",owner:"You",canRemoveTracks:true,canAddTracks:true};
  const otherPlaylist = {...collection,id:"another",uri:"spotify:playlist:another",name:"Another playlist",kind:"playlist",trackCount:1};
  let detailUnavailable = true;
  let failLike = false;
  const available = [
    {id:engine.deviceId,name:"Breadboard",type:"computer",isActive:true,isRestricted:false},
    {id:"phone-device",name:"My iPhone",type:"smartphone",isActive:false,isRestricted:false},
    {id:"living-room-tv",name:"Living room TV",type:"tv",isActive:false,isRestricted:false},
    {id:"restricted-speaker",name:"Kitchen speaker",type:"speaker",isActive:false,isRestricted:true},
  ];
  let devices = available;
  let deviceReads = 0;
  let failDevices = false;
  let failTransfer = false;
  let staleCloud = false;
  let skipsUntilFresh = 0;
  const commands = [];
  const songAccepted = Promise.withResolvers();
  const executablePath = ["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe","C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe","/usr/bin/chromium"].find(fs.existsSync);
  const browser = await chromium.launch({headless:true,...(executablePath?{executablePath}:{})});
  try {
    const page = await browser.newPage({viewport:{width:1000,height:850}});
    const errors = [];
    page.on("pageerror",error=>errors.push(error.message));
    await page.addInitScript(()=>{window.EventSource=class{constructor(){window.spotifyEvents=this;}close(){}};});
    await page.route("https://spotify.test/**",async route=>{
      const url = new URL(route.request().url());
      const body = route.request().postDataJSON();
      if(url.pathname==="/app.js")return route.fulfill({contentType:"text/javascript",body:bundle.outputFiles[0].text});
      if(url.pathname==="/style.css")return route.fulfill({contentType:"text/css",body:css});
      if(!url.pathname.startsWith("/api/"))return route.fulfill({contentType:"text/html",body:`<!doctype html><html data-theme="dark"><head><link rel="stylesheet" href="/style.css"></head><body style="background:#162f29;font-family:Arial"><main id="root" style="position:fixed;right:60px;bottom:45px;width:460px;--browser-widget-font:Arial"></main><script src="/app.js"></script></body></html>`});
      if(url.pathname.endsWith("/engine"))return route.fulfill({json:engine});
      if(url.searchParams.get("view")==="saved-tracks")return route.fulfill({json:{saved:Object.fromEntries(url.searchParams.get("ids").split(",").map(id=>[id,saved.has(id)]))}});
      if(url.searchParams.get("view")==="playlists")return route.fulfill({json:{playlists:[otherPlaylist]}});
      if(url.searchParams.get("view")==="playlist"){
        if(url.searchParams.get("id")===otherPlaylist.id)return route.fulfill({json:{playlist:otherPlaylist,tracks:[secondTrack]}});
        assert.equal(url.searchParams.get("id"),"liked-songs");
        return route.fulfill(detailUnavailable ? {status:429,json:{message:"Try again shortly."}} :
          {json:{playlist:{...collection,trackCount:saved.size},tracks:[track,secondTrack].filter(item=>saved.has(item.id))}});
      }
      if(url.searchParams.get("view")==="devices"){
        deviceReads++;
        return route.fulfill(failDevices?{status:503,json:{message:"Could not load devices. Try again."}}:{json:{devices}});
      }
      if(body){
        commands.push(body);
        if(body.action==="save-track"||body.action==="remove-saved-track"){
          if(failLike)return route.fulfill({status:503,json:{message:"Could not update Liked Songs."}});
          const id=body.trackUri.slice(14);
          if(body.action==="save-track")saved.add(id);else saved.delete(id);
          return route.fulfill({json:{ok:true,savedTrack:saved.has(id)}});
        }
        if(body.action==="next"){
          skipsUntilFresh=1;
          return route.fulfill({json:{ok:true,refreshPlayback:true}});
        }
        if(body.action==="transfer"){
          if(failTransfer)return route.fulfill({status:409,json:{message:"That device is no longer available. Refresh the device list."}});
          const device = available.find(item=>item.id===body.deviceId);
          if(playback)playback={...playback,deviceId:device.id,deviceName:device.name};
          return route.fulfill({json:{ok:true,device,engine,refreshPlayback:true}});
        }
        if(body.action==="pause")playback={...playback,isPlaying:false};
        if(body.action==="resume")playback={...playback,isPlaying:true};
        if(body.action==="play-track"){
          await songAccepted.promise;
          const device=available.find(item=>item.id===(body.deviceId??engine.deviceId));
          playback={track,deviceId:device.id,deviceName:device.name,...playback,isPlaying:true,positionMs:0};
        }
        return route.fulfill({json:{ok:true,engine,playback,refreshPlayback:true}});
      }
      const sample=staleCloud?localPlayback:playback;
      if(skipsUntilFresh>0 && --skipsUntilFresh===0) {
        playback={...playback,track:{...track,id:'remoteNext0123456789',uri:'spotify:track:remoteNext0123456789',name:'Next on TV'}};
      }
      return route.fulfill({json:{connected:true,status:"connected",engine,playback:sample,savedTrack:saved.has(sample?.track.id),history:[track,secondTrack]}});
    });
    await page.goto("https://spotify.test");
    const dockLabel = page.locator(".browser-spotify-summary .browser-spotify-device");
    await expect(dockLabel).toHaveText("Playing on Breadboard");
    const drawer = page.locator("#browser-spotify-player");
    const trigger = page.getByRole("button",{name:"Open Spotify player",exact:true});
    const drawerY = () => drawer.evaluate(el=>new DOMMatrix(getComputedStyle(el).transform).m42);
    const duringTransition = () => drawer.evaluate(async el => {
      getComputedStyle(el).transform;
      const animation = el.getAnimations().find(a=>a.transitionProperty==="transform");
      if (!animation) throw Error("Missing drawer slide");
      animation.pause();
      animation.currentTime = animation.effect.getComputedTiming().duration * 0.4;
      return new DOMMatrix(getComputedStyle(el).transform).m42;
    });
    const travel = await drawerY();
    assert.ok(travel > 200);
    await trigger.evaluate(button=>button.click());
    const opening = await duringTransition();
    assert.ok(opening>0 && opening<travel,"opening slides up from the dock");
    await trigger.evaluate(button=>button.click());
    assert.ok(await drawer.evaluate(el=>el.inert),"exit immediately removes the controls from keyboard navigation");
    const closing = await duringTransition();
    assert.ok(closing>opening && closing<travel,"closing reverses from the current position");
    await trigger.evaluate(button=>button.click());
    await expect.poll(drawerY).toBe(0);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(drawer).toBeHidden();

    const combinedCss = fs.readFileSync(path.join(root,"src/app/new-tab/combined-home.module.css"),"utf8");
    const topRule = combinedCss.match(/\.accessories :global\(\.browser-spotify-drawer-viewport\)\s*\{[^}]+\}/)[0];
    await page.addStyleTag({content:topRule.replace(":global(.browser-spotify-drawer-viewport)",".browser-spotify-drawer-viewport")});
    await page.locator("#root").evaluate(el=>{el.classList.add("accessories");el.style.top="45px";el.style.bottom="auto";});
    await expect.poll(drawerY).toBeLessThan(-200);
    await trigger.evaluate(button=>button.click());
    assert.ok(await duringTransition()<0,"new tab slides down from the top dock");
    await drawer.evaluate(el=>el.getAnimations().forEach(a=>a.finish()));
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    assert.equal(await drawerY(),0);
    await trigger.click();
    await expect(drawer).toBeVisible();
    assert.equal(await drawerY(),0);
    await page.keyboard.press("Escape");
    await page.emulateMedia({reducedMotion:"no-preference"});
    await page.locator("#root").evaluate(el=>{el.classList.remove("accessories");el.style.top="auto";el.style.bottom="45px";});
    assert.equal(deviceReads,0,"device discovery only happens when requested");
    await dockLabel.click();
    const picker = page.getByRole("dialog",{name:"Spotify devices",exact:true});
    const player = page.getByRole("dialog",{name:"Spotify player and library",exact:true});
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("button",{name:/Breadboard/})).toHaveAttribute("aria-pressed","true");
    await expect(picker.getByRole("button",{name:/Kitchen speaker/})).toBeDisabled();
    assert.equal(commands.length,0,"opening the picker cannot change playback");
    const artifacts = process.env.BREADBOARD_SPOTIFY_SCREENSHOT_DIR || path.join(root,"artifacts/spotify-devices");
    fs.mkdirSync(artifacts,{recursive:true});
    await page.screenshot({path:path.join(artifacts,"desktop.png")});

    staleCloud=true;
    await picker.getByRole("button",{name:/Living room TV/}).click();
    await expect(dockLabel).toHaveText("Playing on Living room TV");
    await expect(picker.getByRole("button",{name:/Living room TV/})).toHaveAttribute("aria-pressed","true");
    assert.deepEqual(commands[0],{action:"transfer",deviceId:"living-room-tv"});
    await page.evaluate(playback=>window.spotifyEvents.onmessage({data:JSON.stringify({playback})}),{...localPlayback,isPlaying:false});
    await expect(dockLabel).toHaveText("Playing on Living room TV");
    staleCloud=false;
    await picker.getByRole("button",{name:"Back to Spotify player"}).click();
    await expect(player.locator(".browser-spotify-device")).toBeFocused();
    await page.evaluate(()=>window.dispatchEvent(new Event("breadboard:spotify-playback-changed")));
    await page.evaluate(playback=>window.spotifyEvents.onmessage({data:JSON.stringify({playback})}),localPlayback);
    await expect(dockLabel).toHaveText("Playing on Living room TV");
    await player.getByRole("button",{name:"Pause Spotify",exact:true}).click();
    await expect(dockLabel).toHaveText("Paused on Living room TV");
    engine={ready:false,deviceId:null,status:"unavailable",error:null};
    await page.evaluate(()=>window.dispatchEvent(new Event("breadboard:spotify-playback-changed")));
    await player.getByRole("button",{name:"Play Spotify on Living room TV",exact:true}).click();
    await expect(dockLabel).toHaveText("Playing on Living room TV");
    assert.deepEqual(commands.find(item=>item.action==="resume"),{action:"resume",deviceId:"living-room-tv"});
    await player.getByRole("button",{name:"Next track",exact:true}).click();
    await expect(player.locator(".browser-spotify-now-copy > strong")).toHaveText("Next on TV",{timeout:2000});
    assert.equal(commands.filter(cmd=>cmd.action==="next").length,1,"only the read may repeat");
    const songButton=player.getByRole("button",{name:"Play Ocean Drive by Duke Dumont",exact:true});
    const nextFrame = await songButton.evaluate(button=>new Promise(resolve=>{
      button.addEventListener("click",()=>{
        const start=performance.now();
        requestAnimationFrame(()=>resolve({
          ms:Math.round(performance.now()-start),
          song:document.querySelector(".browser-spotify-now-copy > strong").textContent,
        }));
      },{once:true});
      button.click();
    }));
    assert.equal(nextFrame.song,"Ocean Drive","a selection renders by the next frame with Spotify's acknowledgement held");
    console.log("Song selection visible at next animation frame:",nextFrame.ms,"ms");
    songAccepted.resolve();
    await expect.poll(()=>commands.at(-1)?.action).toBe("play-track");
    assert.equal(commands.at(-1).deviceId,"living-room-tv","choosing a song stays on the TV");
    await expect(player.getByRole("button",{name:"Pause Spotify",exact:true})).toBeEnabled();

    await player.locator(".browser-spotify-device").click();
    failTransfer=true;
    await picker.getByRole("button",{name:/My iPhone/}).click();
    await expect(picker.getByRole("alert")).toContainText("no longer available");
    await expect(dockLabel).toHaveText("Playing on Living room TV");
    failTransfer=false;
    engine={ready:true,deviceId:"breadboard-device",status:"ready",error:null};
    await picker.getByRole("button",{name:/Breadboard/}).click();
    await expect(dockLabel).toHaveText("Playing on Breadboard");
    await expect(picker.getByRole("alert")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(player).toBeVisible();
    await expect(player.locator(".browser-spotify-device")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(picker).toBeVisible();

    failDevices=true;
    await picker.getByRole("button",{name:"Refresh devices",exact:true}).click();
    await expect(picker.getByRole("alert")).toContainText("Could not load devices");
    failDevices=false;devices=[];
    await picker.getByRole("button",{name:"Try again",exact:true}).click();
    await expect(picker.getByText("No devices found yet.")).toBeVisible();
    await expect(picker.getByText(/Open Spotify on your phone, TV, or speaker/)).toBeVisible();
    devices=available;
    await picker.getByRole("button",{name:"Refresh devices",exact:true}).click();
    await expect(picker.getByRole("button",{name:/My iPhone/})).toBeEnabled();
    await page.setViewportSize({width:480,height:800});
    await page.locator("#root").evaluate(element=>{element.style.right="24px";element.style.width="432px";});
    await page.screenshot({path:path.join(artifacts,"compact.png")});
    const bounds=await picker.boundingBox();
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=480,"device picker fits a narrow viewport");
    assert.equal(await page.locator("button button").count(),0,"device triggers are separate accessible buttons");
    await picker.getByRole("button",{name:"Close Spotify",exact:true}).click();
    await expect(picker).toBeHidden();
    await expect(page.getByRole("button",{name:"Open Spotify player",exact:true})).toBeFocused();
    await page.setViewportSize({width:1000,height:850});
    await page.locator("#root").evaluate(element=>{element.style.right="60px";element.style.width="460px";});
    playback=null;
    engine={ready:false,deviceId:null,status:"unavailable",error:null};
    await page.evaluate(()=>window.dispatchEvent(new Event("breadboard:spotify-playback-changed")));
    await expect(dockLabel).toHaveText("Choose a device");
    await dockLabel.click();
    await picker.getByRole("button",{name:/My iPhone/}).click();
    await expect(dockLabel).toHaveText("Listen on My iPhone");
    await picker.getByRole("button",{name:"Back to Spotify player"}).click();
    await player.getByRole("button",{name:"Play Ocean Drive by Duke Dumont",exact:true}).click();
    await expect(dockLabel).toHaveText("Playing on My iPhone");
    assert.equal(commands.at(-1).deviceId,"phone-device","an idle device selection applies to the first song");
    const commandStart=commands.length;
    const addSecond=player.getByRole("button",{name:"Add Second song to Liked Songs",exact:true});
    await expect(addSecond).toHaveAttribute("aria-pressed","false");
    failLike=true;
    await addSecond.click();
    await expect(player.getByRole("alert")).toContainText("Could not update Liked Songs.");
    await expect(addSecond).toHaveAttribute("aria-pressed","false");
    failLike=false;
    await addSecond.click();
    await expect(player.getByRole("button",{name:"Remove Second song from Liked Songs",exact:true})).toHaveAttribute("aria-pressed","true");
    await expect(player.getByRole("button",{name:"Remove from Liked Songs",exact:true})).toHaveAttribute("aria-pressed","true");
    await expect(dockLabel).toHaveText("Playing on My iPhone");
    await player.getByRole("tab",{name:"Playlists"}).click();
    await expect(player.getByText("Another playlist",{exact:true})).toBeVisible();
    const firstTile=player.locator(".browser-spotify-playlist-grid button").first();
    await expect(firstTile).toContainText("Liked Songs");
    await expect(firstTile).toContainText("Your library");
    await firstTile.click();
    await expect(player.getByRole("alert")).toContainText("Try again shortly.");
    await expect(player.getByText("This playlist is empty.")).toHaveCount(0);
    detailUnavailable=false;
    await player.getByRole("button",{name:"Try again",exact:true}).click();
    await expect(player.locator(".browser-spotify-playlist-heading")).toContainText("2 songs");
    await player.getByRole("button",{name:"Remove Second song from Liked Songs",exact:true}).click();
    await expect(player.locator(".browser-spotify-playlist-heading")).toContainText("1 song · You");
    await expect(player.getByRole("button",{name:"Play Second song by Duke Dumont"})).toHaveCount(0);
    assert.deepEqual(commands.slice(commandStart).map(cmd=>[cmd.action,cmd.trackUri]),[
      ["save-track",secondTrack.uri],["save-track",secondTrack.uri],["remove-saved-track",secondTrack.uri]
    ]);
    await player.getByRole("button",{name:"Play Ocean Drive by Duke Dumont",exact:true}).click();
    await expect.poll(()=>commands.at(-1)?.action).toBe("play-track");
    assert.deepEqual(commands.at(-1).queueUris,[track.uri]);
    assert.equal(commands.at(-1).deviceId,"phone-device");
    await player.getByRole("button",{name:"Back to playlists"}).click();
    await player.getByRole("button",{name:/Another playlist/}).click();
    await player.getByRole("button",{name:"Add Second song to Liked Songs",exact:true}).click();
    await expect(player.getByRole("button",{name:"Remove Second song from Liked Songs",exact:true})).toHaveAttribute("aria-pressed","true");
    await expect(player.getByRole("button",{name:"Remove Second song from Another playlist",exact:true})).toBeEnabled();
    await expect(player.getByRole("button",{name:"Play Second song by Duke Dumont",exact:true})).toBeEnabled();
    assert.deepEqual(commands.at(-1),{action:"save-track",trackUri:secondTrack.uri});
    assert.deepEqual(errors,[]);
  } finally { songAccepted.resolve(); await browser.close(); }
});
