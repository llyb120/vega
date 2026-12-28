import type {TestContext} from "node:test";
import {spawn} from "node:child_process";
import type {Writable,Readable} from "node:stream";
export async function chromium(t:TestContext,dir:string,options?:{extraArgs?:string[];event?:(message:any)=>void;withoutWindow?:boolean;spawned?:(child:ReturnType<typeof spawn>)=>void;registerCleanup?:(close:()=>Promise<void>)=>void;gracefulCleanup?:true}) {
  const child=spawn(process.env.VEGA_POOL_TEST_CHROME!,["--headless","--no-sandbox","--disable-gpu","--disable-dev-shm-usage","--remote-debugging-pipe","--user-data-dir="+dir,...(options?.withoutWindow?["--no-startup-window"]:["about:blank"]),...(options?.extraArgs||[])],{stdio:["ignore","ignore","pipe","pipe","pipe"]});
  options?.spawned?.(child);
  const input=child.stdio[3] as Writable,output=child.stdio[4] as Readable;
  let seq=0,buf="",stderr=""; const pending=new Map<number,{ok:(x:any)=>void;no:(e:Error)=>void}>();
  child.stderr?.on("data",chunk=>{stderr=(stderr+String(chunk)).slice(-1000)});
  child.once("exit",(code)=>{for(const p of pending.values())p.no(Error("Chrome exit "+code+" "+stderr));pending.clear()});
  output.on("data",(data:Buffer)=>{ buf+=data.toString(); for(let end;(end=buf.indexOf("\0"))>=0;){
    const msg=JSON.parse(buf.slice(0,end));buf=buf.slice(end+1);const q=pending.get(msg.id);
    if(q){pending.delete(msg.id);msg.error?q.no(Error(msg.error.message)):q.ok(msg.result);}
    else if(msg.method)options?.event?.(msg);
  }});
  input.on("error",()=>{});output.on("error",()=>{});
  const cdp=(method:string,params:Record<string,unknown>={},sessionId?:string)=>new Promise<any>((ok,no)=>{
    const id=++seq;pending.set(id,{ok,no});input.write(JSON.stringify({id,method,params,...(sessionId&&{sessionId})})+"\0");
  });
  const exited=new Promise<void>(ok=>{child.once("exit",()=>ok());child.once("error",()=>ok())});
  const cleanup=async()=>{ if(child.exitCode===null&&child.signalCode===null)child.kill("SIGTERM");await exited; };
  // Only the runtime fixture opts in. It must release the whole Chrome profile
  // (including the pipes), not merely signal the parent before deleting files.
  const gracefulCleanup=options?.gracefulCleanup?(()=>{
    const closed=new Promise<void>(ok=>child.once("close",()=>ok()));
    return async()=>{
      if(child.exitCode===null&&child.signalCode===null){
        // Browser.close normally exits before its CDP reply. In either order
        // require the actual process exit and all stdio closed.
        try{await Promise.race([cdp("Browser.close"),exited]);}
        catch(error){
          // Exit rejects outstanding CDP calls too. A rejection while the
          // process is still alive is a real cleanup failure, not success.
          if(child.exitCode===null&&child.signalCode===null){
            child.kill("SIGTERM");await exited;await closed;
            throw Error("fixture Chromium rejected graceful close",{cause:error});
          }
        }
      }
      await exited;await closed;
      if(child.exitCode!==0)throw Error("fixture Chromium did not exit cleanly");
    };
  })():undefined;
  if(options?.registerCleanup)options.registerCleanup(gracefulCleanup??cleanup);else t.after(gracefulCleanup??cleanup);
  await cdp("Browser.getVersion");
  return cdp;
}
