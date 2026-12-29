import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {realpath} from "node:fs/promises";
import sharp from "sharp";
import type {RequestListener} from "node:http";
import type {Readable,Writable} from "node:stream";
import type {Store,Session} from "../server/core/store";
import {Chrome} from "../server/core/chrome";
import {createServer} from "vite";
import vue from "@vitejs/plugin-vue";
import {browserFixtureResult} from "./browser-fixture-result";
const binary=()=>process.env.VEGA_CHROME_PATH||"chromium";
/** Own disposable, logged-out Chrome. Two independent tabs run Vega's real capture/encoding/archive logic. */
export async function captureFixture(store:Store,dir:string){
 const child=spawn(binary(),["--headless","--no-sandbox","--disable-gpu","--disable-dev-shm-usage","--disable-background-networking","--no-first-run","--remote-debugging-pipe","--user-data-dir="+join(dir,"capture"),"about:blank"],{stdio:["ignore","ignore","pipe","pipe","pipe"]});
 const input=child.stdio[3] as Writable,output=child.stdio[4] as Readable;let n=0,buffer="",err="";
 const pending=new Map<number,{ok:(v:any)=>void;bad:(e:Error)=>void;timer:any}>();
 child.stderr?.on("data",s=>{err=(err+s).slice(-1000);});
 const fail=(e:Error)=>{for(const p of pending.values()){clearTimeout(p.timer);p.bad(e);}pending.clear();};
 child.on("exit",()=>fail(Error("Chrome closed: "+err)));child.on("error",fail);input.on("error",fail);
 const call=(method:string,params:object={},sessionId?:string)=>new Promise<any>((ok,bad)=>{
   const id=++n;const timer=setTimeout(()=>{pending.delete(id);bad(Error("CDP timeout "+method+" "+err));},10000);pending.set(id,{ok,bad,timer});input.write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+"\0");
 });
 output.setEncoding("utf8");output.on("data",raw=>{buffer+=raw;let end;while((end=buffer.indexOf("\0"))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);if(!line)continue;const v=JSON.parse(line),p=pending.get(v.id);if(!p)continue;pending.delete(v.id);clearTimeout(p.timer);v.error?p.bad(Error(v.error.message)):p.ok(v.result);}});
 const close=async()=>{if(child.exitCode==null&&child.signalCode==null){const ended=new Promise<void>(done=>child.once("exit",()=>done()));child.kill("SIGTERM");await ended;}};
 try{
  async function tab(){const target=await call("Target.createTarget",{url:"about:blank"});return (await call("Target.attachToTarget",{targetId:target.targetId,flatten:true})).sessionId as string;}
  const [a,b]=await Promise.all([tab(),tab()]);const clients:Record<string,string>={a,b};
  for(const id of [a,b])await call("Emulation.setDeviceMetricsOverride",{width:320,height:150,deviceScaleFactor:1,mobile:false},id);
  const chrome=new Chrome(store,{} as any,"");
 chrome.cdp=async(tag,method,params)=>{
   const target=clients[tag];assert(target,"unknown capture target");
   if(method==="Page.captureScreenshot"){
     // The real extension serializes tab activation + screenshot and reveals
     // hidden windows (worker.js ensureVisibleForShot / runWindowShot). This
     // raw CDP fixture bypasses that transport. Restore its foreground
     // contract *inside* Chrome.capture's visualGate; concurrently preparing
     // two expert pages must not switch focus during another page's capture.
     await call("Page.bringToFront",{},target);
     const paint=await call("Runtime.evaluate",{
       expression:"new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(document.visibilityState))))",
       awaitPromise:true,returnByValue:true,
     },target);
     assert.equal(paint.result?.value,"visible","exact screenshot target must have a visible painted frame");
   }
   return call(method,params as object,target);
 };
  async function capture(session:Session,index:number){
   const tag=index<100?"a":"b";
   // Adjacent frames differ more than twice the decoder's three-level tolerance.
   const color=tag==="a"?[32,69,20+index*11]:[160,35+(index-100)*30,38];
   await call("Runtime.evaluate",{expression:"document.body.style='color:white;font:24px sans-serif;margin:0;background:rgb("+color.join(",")+")';document.body.textContent='Synthetic capture "+index+"';true"},clients[tag]);
   const o:any={id:randomUUID().replaceAll("-",""),images:[],tabTag:tag,frames:[],pages:[{viewport:{width:320,height:150,devicePixelRatio:1},document:"fixture"}]};
   await chrome.capture(session.id,o,{});
   assert.equal(o.images.length,1);
   assert.equal(o.images[0].pixelWidth,320);assert.equal(o.images[0].pixelHeight,150);
   // Prove the archived image is a fresh capture of this specific expert's
   // page, rather than a stale frame/other active tab with the same size.
   const pixel=await sharp(String(o.images[0].path)).extract({left:319,top:149,width:1,height:1}).removeAlpha().raw().toBuffer();
   assert.equal(pixel.length,3);
   for(let channel=0;channel<3;channel++)assert(Math.abs(pixel[channel]-color[channel])<=3,
     `capture ${index} channel ${channel}: expected ${color[channel]}, got ${pixel[channel]}`);
   return {mime:"image/webp",url:String(o.images[0].url),path:String(o.images[0].path)};
  }
  return {capture,close};
 }catch(e){await close();throw e;}
}
export async function verifyApp({dir,origin,emp,task,ownerPassword,setWeb}:{dir:string;origin:string;emp:string;task:string;ownerPassword:string;setWeb:(v?:RequestListener)=>void}){
 const root=process.cwd(),deps=await realpath(join(root,"node_modules"));
 const vite=await createServer({root,configFile:false,logLevel:"error",cacheDir:join(dir,"vite-cache"),plugins:[vue()],server:{host:"127.0.0.1",middlewareMode:true,hmr:false,watch:null,fs:{allow:[root,deps]}}});
 setWeb((req,res)=>{
   if(req.url?.startsWith("/__screen-fixture")){
     res.setHeader("Content-Type","text/html; charset=utf-8");res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><main id="app"></main><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__shots='+JSON.stringify({emp,task,password:ownerPassword}).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/matter-screenshot-app.js"></script>');return;
   }
   vite.middlewares(req,res);
 });
 try{
   for(const [size,role] of [[390,"owner"],[1440,"owner"],[390,"viewer"]] as const){
     const file=process.env.VEGA_TEST_SHOT_OUTPUT;
     const result=await browserFixtureResult(binary(),origin+"/__screen-fixture?role="+role,join(dir,"ui-"+size+"-"+role),{width:size,height:860,timeoutMs:50000,
       ...(file?{screenshot:join(file,`matter-shots-${role}-${size}.png`)}:{})});
     assert.equal(result,"PASS",role+" "+size+": "+result);
   }
 }finally{setWeb();await vite.close();}
}