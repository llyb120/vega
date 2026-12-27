import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawn} from "node:child_process";
import type {Duplex} from "node:stream";
import {PrivateBrowserCookies} from "../server/core/private-browser-cookies";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {privateWorker} from "../server/core/headless";

test("private worker's tabless cookie reply is capability-bound; personal extension code is unchanged",async()=>{
  const raw=await readFile("local/extension/vega-chrome/worker.js","utf8");
  const managed=privateWorker(raw,{port:33331,token:"test-only",managedTabs:true});
  const ordinary=privateWorker(raw,{port:33331,token:"test-only"});
  assert(managed.startsWith("const VEGA_MANAGED_TAB_POOL=true;"));
  assert(!ordinary.startsWith("const VEGA_MANAGED_TAB_POOL=true;"));
  assert.equal((managed.match(/return \{ needsRootCookieStore: true \}/g)||[]).length,2);
});

test("managed cookie bridge preserves the existing active-tab (incognito-capable) path, uses its private root only when tabless, fails closed otherwise",async t=>{
  const b=new ChromeBridge(true);b.requireTabAdmission=true;
  let rootCalls=0;let tabless=false;
  t.mock.method(b as any,"dispatchRequest",async()=>tabless?{needsRootCookieStore:true}:{cookies:[{name:"active-tab",value:"fixture"}]});
  b.privateBrowserCookies={execute:async(op:string)=>{++rootCalls;assert.equal(op,"cookies_export");return {cookies:[]};}} as any;
  assert.equal((await b.request("cookies_export",{})).cookies[0].name,"active-tab");assert.equal(rootCalls,0);
  tabless=true;assert.deepEqual(await b.request("cookies_export",{}),{cookies:[]});assert.equal(rootCalls,1);
  b.privateBrowserCookies=undefined;await assert.rejects(b.request("cookies_export",{}),/存储不可用/);
});

test("actual Chromium: two separate tabless profiles exchange no state and do not allocate a helper page even while reading/writing cookies",{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:15000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-cookie-root-")),children:ReturnType<typeof spawn>[]=[];
  t.after(async()=>{for(const p of children)if(p.exitCode===null&&p.signalCode===null)await new Promise<void>(r=>{p.once("exit",()=>r());p.kill();});await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50});});
  const launch=async(name:string)=>{
    const child=spawn(process.env.VEGA_POOL_TEST_CHROME!,["--headless","--no-sandbox","--disable-gpu","--disable-dev-shm-usage",
      "--remote-debugging-pipe","--user-data-dir="+join(dir,name),"--no-startup-window"],{stdio:["ignore","ignore","ignore","pipe","pipe"]});
    children.push(child);const input=child.stdio[3] as Duplex,out=child.stdio[4] as Duplex;
    let seq=0;
    const cdp=(method:string,params:Record<string,unknown>={})=>new Promise<any>((resolve,reject)=>{
      let raw="",id=++seq;
      const stop=()=>{clearTimeout(timer);out.off("data",receive);};
      const timer=setTimeout(()=>{stop();reject(Error("native browser proof timed out"));},4000);
      const receive=(b:Buffer)=>{raw+=b.toString();for(let n;(n=raw.indexOf("\0"))>=0;){
        const frame=JSON.parse(raw.slice(0,n));raw=raw.slice(n+1);
        if(frame.id===id){stop();frame.error?reject(Error("native fixture error")):resolve(frame.result);}
      }};
      out.on("data",receive);input.write(JSON.stringify({id,method,params})+"\0");
    });
    const pages=async()=>(await cdp("Target.getTargets")).targetInfos.filter((t:any)=>t.type==="page").length;
    assert.equal(await pages(),0);
    return {pages,cookie:new PrivateBrowserCookies(child),child};
  };
  const [a,b]=await Promise.all([launch("A"),launch("B")]);
  const x=await a.cookie.execute("cookies_import",{cookies:[{name:"fixture-only-A",value:"δοκιμή-A",domain:"example.test",path:"/",httpOnly:true,sameSite:"Lax"}]});
  assert.deepEqual(x,{count:1});
  const cookies=(await a.cookie.execute("cookies_export",{})).cookies;
  assert.equal(cookies.length,1);assert.equal(cookies[0].name,"fixture-only-A");assert.equal(cookies[0].value,"δοκιμή-A");assert.equal(cookies[0].httpOnly,true);
  assert.deepEqual((await b.cookie.execute("cookies_export",{})).cookies,[]);
  assert.equal(await a.pages(),0);assert.equal(await b.pages(),0);
  a.cookie.close();await assert.rejects(b.cookie.execute("cookies_import",{},AbortSignal.abort()),/abort/i);
  await assert.rejects(a.cookie.execute("cookies_export",{}),/存储不可用/);
  assert.equal(await b.pages(),0);
});
