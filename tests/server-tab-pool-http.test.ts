import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createApp,toNodeListener} from "h3";
import authGate from "../server/middleware/auth";
import route from "../server/routes/api/[...path]";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {EventEmitter} from "node:events";

// A full Chrome for Testing is required here: chromium-headless-shell supports CDP
// but cannot load the production Manifest V3 private extension.
for (const physical of [false,true]) test("task browser HTTP open waits, reauthorizes and opens exactly once: "+(physical?"native MV3 profiles":"fixture tabs"),{
  skip:physical && !process.env.VEGA_POOL_TEST_FULL_CHROME,timeout:90000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-cap-preview-"));
  const server=createServer(toNodeListener(createApp().use(authGate).use("/api",route)));
  await new Promise<void>((ok,no)=>server.once("error",no).listen(0,"127.0.0.1",ok));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const setupToken="pool-integration-only",password="synthetic-preview-password";
  const env={VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",VEGA_CLOUD_ISOLATION:"0",VEGA_PUBLIC_URL:origin,
    VEGA_SERVER_PREVIEW_TAB_LIMIT:"3",VEGA_WORKSPACE_ROOT:dir,VEGA_TOKEN:setupToken,VEGA_CHROMIUM_NO_SANDBOX:"1",
    VEGA_CHROME_PATH:process.env.VEGA_POOL_TEST_FULL_CHROME || "",VEGA_BROWSER_MODE:"local"};
  const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  let close:(()=>Promise<unknown>)|undefined;
  t.after(async()=>{
    server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));await close?.();
    for(const[k,v] of previous)v===undefined?delete process.env[k]:process.env[k]=v;
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()})); // network/model calls excluded
  if (!physical) {
    const pages=new WeakMap<ChromeBridge,string[]>();let seq=0;
    t.mock.method(HeadlessBrowser.prototype,"start",async function(this:HeadlessBrowser){
      this.child=Object.assign(new EventEmitter(),{exitCode:null,signalCode:null,pid:42}) as typeof this.child;
    });
    t.mock.method(HeadlessBrowser.prototype,"close",async function(this:HeadlessBrowser){
      this.child?.emit("exit",0);this.child=undefined;
    });
    t.mock.method(ChromeBridge.prototype,"start",async function(this:ChromeBridge){
      if(!pages.has(this))pages.set(this,["blank-"+(++seq)]);
      this.clients.set("fixture",{at:Date.now(),browser:"Chrome"});
    });
    t.mock.method(ChromeBridge.prototype,"request",async function(this:ChromeBridge,op:string,args:Record<string,any>){
      const arr=pages.get(this)!;
      if(op==="host_capacity_inventory")return {tags:[...arr]};
      if(op==="open"){const tag="C"+(++seq);arr.push(tag);this.onCapacityChanged?.();return {tabTag:tag};}
      if(op==="close_tab"){arr.splice(arr.indexOf(args.tabTag),1);this.onCapacityChanged?.();return {};}
      if(op==="tabs")return {tabs:arr.map(tag=>({tag,url:"about:blank",controllable:true}))};
      if(op==="status"||op==="set_proxy")return {};
      throw Error("unexpected operation "+op);
    });
  }
  const instance=await initialize("","");
  close=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  instance.engine.employee.closed=true;
  const {store,engine}=instance;
  const baseHeaders={Origin:origin,"Content-Type":"application/json"};
  async function http(path:string,body?:any,headers:Record<string,string>=baseHeaders,signal?:AbortSignal) {
    const response=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers,body:body?JSON.stringify(body):undefined,signal});
    const data=await response.json() as any;
    return {response,data};
  }
  const authHeaders=(r:Awaited<ReturnType<typeof http>>)=>({...baseHeaders,Cookie:r.response.headers.get("Set-Cookie")!.split(";")[0]!,"X-CSRF-Token":r.data.csrfToken});
  const setup=await http("/auth/setup",{setupToken,username:"pool-a",password});
  assert.equal(setup.response.status,200,JSON.stringify(setup.data)); const ah=authHeaders(setup);
  const b=await instance.auth.add({username:"pool-b",role:"operator",password});
  const login=await http("/auth/login",{username:b.username,password});assert.equal(login.response.status,200);const bh=authHeaders(login);
  const make=async(owner:string,name:string)=>{
    const employee=await engine.employee.for((await engine.employee.create({name,cwd:dir},owner)).id);
    const task=(await employee.execute("",{action:"add",kind:"todo",title:"fixture",text:"local fixture"})).value.id as string;
    const profile=engine.browserProfileKey(owner),chrome=await engine.browsers.get(profile);
    return {base:"/employees/"+employee.employeeId+"/tasks/"+task+"/chrome",profile,chrome,task,employee};
  };
  const A=await make(setup.data.user.id,"A browser"),B=await make(b.id,"B browser");
  const inventory=async(f:typeof A)=>(await f.chrome.bridge.request("host_capacity_inventory",{})).tags as string[];
  assert.equal((await inventory(A)).length,1);assert.equal((await inventory(B)).length,1);
  const first=await http(A.base+"/open",{requestId:"fixture_A_0000000001"},ah);
  assert.equal(first.response.status,200,JSON.stringify(first.data));const own=first.data.tabTag;
  const status=async()=>store.get<any>(engine.browsers.tabPool!.storageKey,{requests:[]});
  const queued=async(n:number)=>{for(let i=0;i<100;i++){
    if((await status()).requests.filter((x:any)=>x.state==="queued").length===n)return;
    await new Promise(r=>setTimeout(r,30));
  }assert.fail("did not observe expected queue count: "+n)};
  const cancel=new AbortController();
  const cancelled=assert.rejects(http(B.base+"/open",{requestId:"fixture_B_cancelled_1"},bh,cancel.signal));
  await queued(1);
  let finished=false;
  const good=http(B.base+"/open",{requestId:"fixture_B_survives_1"},bh).then(r=>{finished=true;return r});
  await queued(2);assert.equal(finished,false);
  cancel.abort();await cancelled;await queued(1);
  assert.equal((await inventory(A)).length,2);assert.equal((await inventory(B)).length,1);
  const view=await http(A.base+"/tabs",undefined,ah);assert.equal(view.response.status,200);assert(view.data.tabs.some((t:any)=>t.tag===own));
  await A.chrome.bridge.request("close_tab",{tabTag:own});
  const got=await good;assert.equal(got.response.status,200,JSON.stringify(got.data));assert(got.data.tabTag);
  assert.equal((await inventory(A)).length,1);assert.equal((await inventory(B)).length,2);
  assert(!(await inventory(A)).includes(got.data.tabTag));
  const again=await http(B.base+"/open",{requestId:"fixture_B_survives_1"},bh);
  assert.equal(again.data.tabTag,got.data.tabTag);assert.equal((await inventory(B)).length,2);
  const revoked=http(B.base+"/open",{requestId:"fixture_B_revoked_01"},bh);
  await queued(1);await instance.auth.revoke(b.id);await B.chrome.bridge.request("close_tab",{tabTag:got.data.tabTag});
  const denied=await revoked;assert(denied.response.status>=400);assert.equal((await inventory(B)).length,1);
});
