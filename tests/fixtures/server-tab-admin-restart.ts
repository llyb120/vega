// A test-only server process. Browser transport is a parent-owned, real CDP
// context; all H3 authorization, SQLite settings, task membership and the
// broker created by Engine.create are production code. This process may be
// killed without closing the parent's physical browser targets.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {createApp,toNodeListener} from "h3";
import authGate from "../../server/middleware/auth";
import route from "../../server/routes/api/[...path]";
import {initialize} from "../../server/core/application";
import {Catalog} from "../../server/core/catalog";
import {ChromeBridge} from "../../server/core/chrome-bridge";
import {HeadlessBrowser} from "../../server/core/headless";
import {Chrome} from "../../server/core/chrome";

const send=(message:any)=>process.send!(message);
const pending=new Map<number,{resolve:(x:any)=>void,reject:(e:Error)=>void}>();
let sequence=0;
const physical=(profile:string,op:string,args:unknown={})=>new Promise<any>((resolve,reject)=>{
  const id=++sequence;pending.set(id,{resolve,reject});send({type:"physical",id,profile,op,args});
});
process.on("message",(message:any)=>{
  if(message.type!=="physical-result")return;
  const p=pending.get(message.id);if(!p)return;
  pending.delete(message.id);message.error?p.reject(Error(message.error)):p.resolve(message.result);
});
async function main(){
  const server=createServer(toNodeListener(createApp().use(authGate).use("/api",route)));
  await new Promise<void>((ok,no)=>server.once("error",no).listen(0,"127.0.0.1",ok));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  process.env.VEGA_PUBLIC_URL=origin;
  Catalog.prototype.modelMetadata=async()=>({data:{},at:Date.now()});
  HeadlessBrowser.prototype.start=async()=>{};
  ChromeBridge.prototype.start=async()=>{};
  const {engine,store,auth}=await initialize("","");
  engine.employee.closed=true;
  let modelCalls=0;
  engine.providers.chat=async()=>{++modelCalls;throw Error("Unexpected fixture model request");};
  const pool=engine.browsers.tabPool!;
  assert(pool,"fixture requires deployment opt-in");
  const attached=new Map<string,Chrome>();
  // Restore the already-running private CDP contexts through the synthetic
  // connection adapter, rather than asking Engine to spawn new browsers.
  async function attach(profile:string){
    if(attached.has(profile))return;
    const bridge=new ChromeBridge(true,"");
    bridge.clients.set("capacity-restart",{at:Date.now(),browser:"Chrome"});
    bridge.requireTabAdmission=process.env.VEGA_RUNTIME_TAB_ADMISSION==="1";
    bridge.request=async(op,args,_signal,_client,options)=>{
      bridge.clients.set("capacity-restart",{at:Date.now(),browser:"Chrome"});
      if(op==="status"||op==="set_proxy")return {};
      if(op==="host_capacity_inventory")return {tags:await physical(profile,"inventory")};
      if(op==="tabs")return {tabs:(await physical(profile,"inventory")).map((tag:string)=>({tag,url:"about:blank",controllable:true,active:true}))};
      if(op==="open"||op==="new_tab"){
        assert(options?.managedTabAdmission,"fixture physical open escaped real capacity gate");
        assert(!args?.url||args.url==="about:blank");
        const tag=await physical(profile,"open");
        pool.changed(profile);
        return {tabTag:tag,tabs:(await physical(profile,"inventory")).map((tab:string)=>({tag:tab,url:"about:blank",controllable:true,active:true}))};
      }
      throw Error("Unexpected browser bridge operation "+op);
    };
    const chrome=new Chrome(store,bridge,"");
    attached.set(profile,chrome);
    pool.attach(profile,{active:()=>true,inventory:()=>physical(profile,"inventory")});
  }
  engine.browsers.get=async(profile,signal,_wait,authorize)=>{
    signal?.throwIfAborted();if(authorize)assert(await authorize());
    const chrome=attached.get(profile);assert(chrome,"unregistered test private context");
    chrome.bridge.clients.set("capacity-restart",{at:Date.now(),browser:"Chrome"});
    return chrome;
  };
  engine.browsers.peek=profile=>attached.get(profile);
  const action=async(op:string,arg:any)=>{
    if(op==="account")return auth.add({username:arg.username,role:"operator",password:arg.password});
    if(op==="task"){
      const employee=await engine.employee.for((await engine.employee.create({name:arg.name,cwd:process.env.VEGA_WORKSPACE_ROOT!},arg.owner)).id);
      const task=(await employee.execute("",{action:"add",kind:"todo",title:"fixture",text:"fixture"})).value.id as string;
      return {profile:engine.browserProfileKey(arg.owner),owner:arg.owner,base:"/employees/"+employee.employeeId+"/tasks/"+task+"/chrome"};
    }
    if(op==="attach"){await attach(arg.profile);return true;}
    if(op==="state")return {modelCalls,key:pool.storageKey,limit:pool.limit,ledger:await store.get(pool.storageKey,null)};
    if(op==="wake"){pool.changed(arg.profile);await pool.refresh();return true;}
    if(op==="lost"){
      // After real admission, the bridge lost its result and supplied no
      // confirmed exit. Do not synthesize successful receipt or free charge.
      await assert.rejects(pool.open({owner:arg.profile,profile:arg.profile,request:"fixture_lost_after_dispatch",scope:"fixture-unknown",
        signal:new AbortController().signal,authorize:async()=>true},async()=>{throw Error("synthetic lost transport reply");}),/lost transport reply/);
      return true;
    }
    throw Error("Unknown fixture action "+op);
  };
  process.on("message",(m:any)=>{
    if(m.type!=="command")return;
    void action(m.op,m.arg).then(result=>send({type:"result",id:m.id,result}),e=>send({type:"result",id:m.id,error:String(e?.stack||e)}));
  });
  send({type:"ready",origin,pid:process.pid,key:pool.storageKey,limit:pool.limit});
}
void main().catch(e=>{console.error(e);process.exit(1);});
