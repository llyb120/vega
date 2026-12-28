import type {TestContext} from "node:test";
import {spawn} from "node:child_process";
import type {Writable,Readable} from "node:stream";
export async function chromium(t:TestContext,dir:string,options?:{extraArgs?:string[];event?:(message:any)=>void;withoutWindow?:boolean;spawned?:(child:ReturnType<typeof spawn>)=>void}) {
  const traceAt=Date.now();let nativePid:number|undefined;const trace=(label:string,detail:Record<string,unknown>={})=>{if(process.env.VEGA_NATIVE_DIAGNOSTIC==="1")console.info("NATIVE_CHROME "+JSON.stringify({ms:Date.now()-traceAt,label,pid:nativePid,tabless:!!options?.withoutWindow,...detail}));};
  trace("spawn.begin");const child=spawn(process.env.VEGA_POOL_TEST_CHROME!,["--headless","--no-sandbox","--disable-gpu","--disable-dev-shm-usage","--remote-debugging-pipe","--user-data-dir="+dir,...(options?.withoutWindow?["--no-startup-window"]:["about:blank"]),...(options?.extraArgs||[])],{stdio:["ignore","ignore","pipe","pipe","pipe"]});
  nativePid=child.pid;options?.spawned?.(child);trace("spawn.return");child.on("error",e=>trace("process.error",{kind:e.name}));
  const input=child.stdio[3] as Writable,output=child.stdio[4] as Readable;
  let seq=0,buf="",stderr=""; const pending=new Map<number,{ok:(x:any)=>void;no:(e:Error)=>void}>();
  child.stderr?.on("data",chunk=>{stderr=(stderr+String(chunk)).slice(-1000)});
  child.once("exit",(code,signal)=>{trace("process.exit",{code,signal,pending:pending.size});for(const p of pending.values())p.no(Error("Chrome exit "+code+" "+stderr));pending.clear()});
  output.on("data",(data:Buffer)=>{ buf+=data.toString(); for(let end;(end=buf.indexOf("\0"))>=0;){
    const msg=JSON.parse(buf.slice(0,end));buf=buf.slice(end+1);const q=pending.get(msg.id);
    if(q){pending.delete(msg.id);msg.error?q.no(Error(msg.error.message)):q.ok(msg.result);}
    else if(msg.method)options?.event?.(msg);
  }});
  input.on("error",e=>trace("input.error",{kind:e.name}));output.on("error",e=>trace("output.error",{kind:e.name}));
  input.once("close",()=>trace("input.close"));output.once("end",()=>trace("output.end"));output.once("close",()=>trace("output.close"));child.stderr?.once("close",()=>trace("stderr.close"));child.once("close",(code,signal)=>trace("process.close",{code,signal,pending:pending.size}));
  const cdp=(method:string,params:Record<string,unknown>={},sessionId?:string)=>new Promise<any>((ok,no)=>{
    const id=++seq;trace("cdp.send",{id,method,exitCode:child.exitCode,signal:child.signalCode,writable:input.writable});pending.set(id,{ok:x=>{trace("cdp.reply",{id,method});ok(x)},no:e=>{trace("cdp.reject",{id,method,kind:e.name});no(e)}});input.write(JSON.stringify({id,method,params,...(sessionId&&{sessionId})})+"\0");
  });
  const exited=new Promise<void>(ok=>{child.once("exit",()=>ok());child.once("error",()=>ok())});
  t.after(async()=>{trace("cleanup.begin",{pending:pending.size,exitCode:child.exitCode,signal:child.signalCode});if(child.exitCode===null&&child.signalCode===null)child.kill("SIGTERM");await exited;trace("cleanup.end");});
  await cdp("Browser.getVersion");trace("ready");
  return cdp;
}
