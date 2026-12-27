import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:http";
import type {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {PrivateBrowserCookies} from "../server/core/private-browser-cookies";
import {captureBrowser,injectBrowser,type BrowserState} from "../server/core/browser-handoff";
import {chromium} from "./fixtures/tab-cdp";

// Actual private Chrome processes and browser-level cookie stores; the tabs
// transport is fixed to native inventory. No real site or account is used.
test("tabless handoff merges the original private cookie jar before the first actual page, without replacing an existing login",{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:25000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-tabless-handoff-"));
  const received:string[]=[];
  const http=createServer((request,response)=>{
    if(request.url==="/first")received.push(request.headers.cookie||"");
    response.setHeader("Content-Type","text/html");response.end("<title>local handoff fixture</title>");
  });
  await new Promise<void>((ok,no)=>http.once("error",no).listen(0,"127.0.0.1",ok));
  const origin="http://127.0.0.1:"+(http.address() as any).port;
  t.after(async()=>{http.closeAllConnections();await new Promise<void>(ok=>http.close(()=>ok()));});
  const start=async(name:string)=>{
    let store!:PrivateBrowserCookies;
    const cdp=await chromium(t,join(dir,name),{withoutWindow:true,spawned:child=>{store=new PrivateBrowserCookies(child);}});
    const inventory=async()=>(await cdp("Target.getTargets")).targetInfos.filter((x:any)=>x.type==="page");
    const bridge=new ChromeBridge(true);bridge.requireTabAdmission=true;bridge.privateBrowserCookies=store;
    t.mock.method(bridge,"request",async(op:string)=>{
      assert.equal(op,"tabs","tabless handoff must not ask an extension to create or select a helper");
      return {tabs:(await inventory()).map((x:any)=>({tag:x.targetId,url:x.url}))};
    });
    const chrome={bridge,cdp:async()=>{throw Error("no page exists for a per-tab CDP call");}} as unknown as Chrome;
    return {store,cdp,inventory,chrome};
  };
  const source=await start("source"),target=await start("target");
  t.after(async()=>{source.store.close();target.store.close();await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
  const cookie=(name:string,value:string,domain="127.0.0.1")=>({name,value,domain,path:"/",httpOnly:true});
  await source.store.execute("cookies_import",{cookies:[cookie("sid","source"),cookie("added","fresh"),cookie("unrelated","private","else.test")]});
  await target.store.execute("cookies_import",{cookies:[cookie("sid","target")]});
  const fixture:BrowserState={version:1,origins:[origin],capturedAt:Date.now(),warnings:[],
    cookies:[cookie("sid","source"),cookie("added","fresh"),cookie("unrelated","private","else.test")],
    pages:[{url:origin+"/first",title:"fixture",localStorage:{token:"delayed"},sessionStorage:{}}]};
  assert.equal((await source.inventory()).length,0);assert.equal((await target.inventory()).length,0);
  const merged=await injectBrowser(target.chrome,fixture,AbortSignal.timeout(5000));
  assert.equal(merged.cookies,1,"a target with no page still must receive the missing authorized cookie");
  assert.equal(merged.ok,false,"per-origin page storage cannot be claimed restored without an open page");
  assert.deepEqual(merged.missingTargetOrigins,[origin]);assert.equal(merged.writeError,undefined);
  const actual=(await target.store.execute("cookies_export",{})).cookies;
  assert.deepEqual(actual.map((x:any)=>[x.name,x.value]).sort(),[["added","fresh"],["sid","target"]]);
  const captured=await captureBrowser(source.chrome,[origin],AbortSignal.timeout(5000));
  assert.deepEqual(captured.cookies.map(x=>x.name).sort(),["added","sid"]);
  assert.deepEqual(captured.openOrigins,[]);assert.deepEqual(captured.missingOrigins,[origin]);assert.equal(captured.incomplete,true);
  const duplicate=await injectBrowser(target.chrome,captured,AbortSignal.timeout(5000));
  assert.equal(duplicate.cookies,0);
  const concurrent=(value:string):BrowserState=>({...fixture,cookies:[cookie("race",value)],pages:[]});
  const [first,second]=await Promise.all(["one","two"].map(value=>injectBrowser(target.chrome,concurrent(value),AbortSignal.timeout(5000))));
  assert.equal(first.cookies+second.cookies,1,"two imports must not overwrite one another using stale target snapshots");
  const preserved=(await target.store.execute("cookies_export",{})).cookies.find((x:any)=>x.name==="race").value;
  assert.equal(preserved,first.cookies?"one":"two");
  assert.equal((await source.inventory()).length,0);assert.equal((await target.inventory()).length,0);
  await target.cdp("Target.createTarget",{url:origin+"/first"});
  const until=Date.now()+5000;
  while(!received.length){assert(Date.now()<until,"the first native request was not observed");await new Promise(r=>setTimeout(r,20));}
  assert(received[0].includes("sid=target"));assert(received[0].includes("added=fresh"));assert(!received[0].includes("unrelated="));
  assert.equal((await target.inventory()).length,1);assert.equal((await source.inventory()).length,0);
});
