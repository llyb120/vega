import {test} from "node:test";
import assert from "node:assert/strict";
import {fork,type ChildProcess} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as pause} from "node:timers/promises";
import {chromium} from "./fixtures/tab-cdp";

test("real H3/SQLite restart applies configured 2→1 capacity without closing two private CDP targets or repeating the waiting request",{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:75000
},async t=>{
  const start=Date.now(),dir=await mkdtemp(join(tmpdir(),"vega-capacity-admin-restart-"));
  const cdp=await chromium(t,join(dir,"chrome"),{withoutWindow:true});
  const context=new Map<string,string>(),created=new Map<string,number>();
  const tags=async(profile:string)=>(await cdp("Target.getTargets")).targetInfos.filter((x:any)=>x.type==="page"&&x.browserContextId===context.get(profile)).map((x:any)=>x.targetId) as string[];
  async function register(profile:string){
    if(!context.has(profile))context.set(profile,(await cdp("Target.createBrowserContext")).browserContextId);
  }
  const all=async()=> (await cdp("Target.getTargets")).targetInfos.filter((x:any)=>x.type==="page").length;
  const children:ChildProcess[]=[];
  t.after(async()=>{
    for(const child of children)if(child.exitCode===null&&child.signalCode===null){
      const exited=new Promise<void>(ok=>child.once("exit",()=>ok()));child.kill("SIGKILL");await exited;
    }
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  const password="synthetic-capacity-restart-password",setupToken="synthetic-capacity-restart-token";
  async function launch(){
    const child=fork(fileURLToPath(new URL("./fixtures/server-tab-admin-restart.ts",import.meta.url)),[],{
      execArgv:["--import","tsx"],stdio:["ignore","pipe","pipe","ipc"],env:{...process.env,VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",
        VEGA_CLOUD_ISOLATION:"0",VEGA_SERVER_PREVIEW_TAB_LIMIT:"2",VEGA_RUNTIME_TAB_ADMISSION:"1",VEGA_WORKSPACE_ROOT:dir,
        VEGA_TOKEN:setupToken,VEGA_SERVER_RESOURCE_HOST:"fixture-capacity-restart-host",VEGA_BROWSER_MODE:"local"}
    });
    children.push(child);let stderr="",seq=0;
    child.stderr?.on("data",x=>stderr=(stderr+String(x)).slice(-8000));
    child.stdout?.resume();
    const pending=new Map<number,{ok:(r:any)=>void,no:(e:Error)=>void}>();
    let resolveReady!:(v:any)=>void,rejectReady!:(e:Error)=>void;
    const ready=new Promise<any>((ok,no)=>{resolveReady=ok;rejectReady=no;});
    const failed=(e:Error)=>{rejectReady(e);for(const p of pending.values())p.no(e);pending.clear();};
    child.once("error",failed);
    child.once("exit",(code,signal)=>failed(Error("fixture server exited "+(code??signal)+" "+stderr)));
    child.on("message",(m:any)=>{
      if(m.type==="ready"){resolveReady(m);return;}
      if(m.type==="result"){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.no(Error(m.error)):p.ok(m.result);}return;}
      if(m.type!=="physical")return;
      void (async()=>{
        assert(context.has(m.profile),"unexpected physical owner");
        if(m.op==="inventory")return tags(m.profile);
        if(m.op==="open"){
          const tag=(await cdp("Target.createTarget",{url:"about:blank",browserContextId:context.get(m.profile)})).targetId;
          created.set(m.profile,(created.get(m.profile)||0)+1);return tag;
        }
        throw Error("Unexpected physical op "+m.op);
      })().then(result=>child.connected&&child.send({type:"physical-result",id:m.id,result}),error=>child.connected&&child.send({type:"physical-result",id:m.id,error:String(error)}));
    });
    const open=await ready;
    const command=(op:string,arg:any={})=>new Promise<any>((ok,no)=>{
      const id=++seq;pending.set(id,{ok,no});child.send({type:"command",id,op,arg});
    });
    const base={Origin:open.origin,"Content-Type":"application/json"};
    const http=async(path:string,body?:unknown,headers:Record<string,string>=base,signal?:AbortSignal)=>{
      const response=await fetch(open.origin+"/api"+path,{method:body===undefined?"GET":"POST",headers,body:body===undefined?undefined:JSON.stringify(body),signal});
      return {response,data:await response.json() as any};
    };
    const auth=(r:Awaited<ReturnType<typeof http>>)=>({...base,Cookie:r.response.headers.get("Set-Cookie")!.split(";")[0]!,"X-CSRF-Token":r.data.csrfToken});
    const login=async(username:string)=>{const r=await http("/auth/login",{username,password});assert.equal(r.response.status,200,JSON.stringify(r.data));return auth(r);};
    const kill=async()=>{assert(child.exitCode===null&&child.signalCode===null);const exited=new Promise<void>(ok=>child.once("exit",()=>ok()));child.kill("SIGKILL");await exited;};
    return {...open,command,http,auth,login,kill};
  }
  const until=async(check:()=>Promise<boolean>,label:string)=>{
    const deadline=Date.now()+8000;
    while(Date.now()<deadline){if(await check())return;await pause(20);}
    assert.fail(label);
  };
  const first=await launch();
  assert.equal(first.limit,2);assert.equal(await all(),0);
  const setup=await first.http("/auth/setup",{setupToken,username:"capacity-a",password});
  assert.equal(setup.response.status,200,JSON.stringify(setup.data));
  const account=await first.command("account",{username:"capacity-b",password});
  const A=await first.command("task",{owner:setup.data.user.id,name:"Private A"}),B=await first.command("task",{owner:account.id,name:"Private B"});
  for(const x of [A,B]){await register(x.profile);await first.command("attach",{profile:x.profile});}
  const ah=first.auth(setup),bh=await first.login("capacity-b");
  const request=async(s:typeof first,x:any,headers:Record<string,string>,id:string,signal?:AbortSignal)=>s.http(x.base+"/open",{requestId:id},headers,signal);
  const ao=await request(first,A,ah,"fixture_capacity_owner_a1"),bo=await request(first,B,bh,"fixture_capacity_owner_b1");
  assert.equal(ao.response.status,200,JSON.stringify(ao.data));assert.equal(bo.response.status,200,JSON.stringify(bo.data));
  assert.deepEqual(await tags(A.profile),[ao.data.tabTag]);assert.deepEqual(await tags(B.profile),[bo.data.tabTag]);
  const saved=await first.http("/admin/server-tab-capacity",{limit:1},ah);
  assert.equal(saved.response.status,200);assert.equal(saved.data.runningLimit,2);assert.equal(saved.data.nextRestartLimit,1);assert.equal(saved.data.pendingRestart,true);
  const before=await first.command("state");assert.equal(before.modelCalls,0);assert.equal(before.ledger.requests.filter((r:any)=>r.state==="live").length,2);assert.equal(await all(),2);
  await first.kill();assert.equal(await all(),2);
  const second=await launch();assert.notEqual(second.pid,first.pid);assert.equal(second.limit,1);assert.equal(second.key,first.key);
  const reopened=await second.command("state");assert.deepEqual(reopened.ledger,before.ledger,"startup must not clear physical occupancy or receipt ledger");
  const aa=await second.login("capacity-a"),bb=await second.login("capacity-b");
  const live=await second.http("/admin/server-tab-capacity",undefined,aa);
  assert.equal(live.response.status,200);assert.equal(live.data.runningLimit,1);assert.equal(live.data.pendingRestart,false);
  assert.equal((await second.http("/admin/server-tab-capacity",undefined,bb)).response.status,403);
  for(const x of [A,B])await second.command("attach",{profile:x.profile});
  assert.deepEqual(await tags(A.profile),[ao.data.tabTag]);assert.deepEqual(await tags(B.profile),[bo.data.tabTag]);
  let settled=false;
  const rid="fixture_capacity_owner_b2";
  const pending=request(second,B,bb,rid).then(x=>{settled=true;return x;});
  await until(async()=> (await second.command("state")).ledger.requests.some((r:any)=>r.state==="queued"),"real original HTTP request did not queue");
  assert.equal(settled,false);assert.equal(created.get(B.profile),1);
  await cdp("Target.closeTarget",{targetId:ao.data.tabTag});
  await until(async()=> (await tags(A.profile)).length===0,"A physically closed");
  await second.command("wake",{profile:A.profile});
  const atLimit=await second.command("state");
  assert.equal(atLimit.ledger.profiles.reduce((n:number,p:any)=>n+p.tags.length,0),1);
  assert(atLimit.ledger.requests.some((r:any)=>r.state==="queued"));assert(!settled);assert.equal(created.get(B.profile),1);
  await cdp("Target.closeTarget",{targetId:bo.data.tabTag});
  await until(async()=> (await tags(B.profile)).length===0,"B physically closed");
  await second.command("wake",{profile:B.profile});
  const got=await pending;assert.equal(got.response.status,200,JSON.stringify(got.data));
  assert.deepEqual(await tags(B.profile),[got.data.tabTag]);assert.deepEqual(await tags(A.profile),[]);
  const replay=await request(second,B,bb,rid);
  assert.equal(replay.response.status,200);assert.equal(replay.data.tabTag,got.data.tabTag);assert.equal(created.get(B.profile),2);
  assert.equal((await second.command("state")).modelCalls,0);
  // Real broker transition into a sent-but-unconfirmed charge is retained
  // through another process startup. No fabricated success or time release.
  await cdp("Target.closeTarget",{targetId:got.data.tabTag});
  await until(async()=> (await tags(B.profile)).length===0,"new physical B closed");
  await second.command("wake",{profile:B.profile});
  await second.command("lost",{profile:B.profile});
  const uncertain=await second.command("state");
  assert.equal(uncertain.ledger.requests.filter((r:any)=>r.state==="sending").length,1);
  await second.kill();
  const third=await launch();assert.notEqual(third.pid,second.pid);assert.equal(third.limit,1);
  assert.deepEqual((await third.command("state")).ledger,uncertain.ledger);
  for(const x of [A,B])await third.command("attach",{profile:x.profile});
  const aaa=await third.login("capacity-a");
  const stop=new AbortController();
  const aborted=assert.rejects(request(third,A,aaa,"fixture_capacity_owner_a3",stop.signal));
  await until(async()=> (await third.command("state")).ledger.requests.some((r:any)=>r.state==="queued"),"uncertain charge must block new physical work");
  assert.equal(await all(),0);assert.equal(created.get(A.profile),1);
  stop.abort();await aborted;
  const final=await third.command("state");assert.equal(final.modelCalls,0);assert.equal(final.ledger.requests.filter((r:any)=>r.state==="sending").length,1);
  console.log("CAPACITY_RESTART_REAL",JSON.stringify({processes:[first.pid,second.pid,third.pid],limits:[2,1,1],createdA:created.get(A.profile),createdB:created.get(B.profile),retainedUnknown:1,modelCalls:0,ms:Date.now()-start}));
  await third.kill();
});
