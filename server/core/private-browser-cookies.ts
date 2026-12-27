// Solely for the existing internal cookie helper on one already-authorized
// private Chromium process. Never expose a generic browser-root CDP method.
import type {ChildProcess} from "node:child_process";
import type {Duplex} from "node:stream";
import {Mutex} from "./db";
type Operation="cookies_export"|"cookies_import";
const unavailable=()=>Error("私有浏览器 Cookie 存储不可用");
export class PrivateBrowserCookies {
  private readonly lock=new Mutex();
  private readonly input:Duplex;
  private readonly output:Duplex;
  private readonly pending=new Map<number,{ok:(r:any)=>void;fail:(e:Error)=>void}>();
  private buffer:Buffer=Buffer.alloc(0);
  private serial=10_000;
  private ended=false;
  constructor(private child:ChildProcess){
    this.input=child.stdio[3] as Duplex;
    this.output=child.stdio[4] as Duplex;
    if(!this.input || !this.output)throw unavailable();
    this.output.on("data",this.receive);this.output.on("error",this.close);
    this.input.on("error",this.close);child.once("exit",this.close);child.once("error",this.close);
  }
  private receive=(chunk:Buffer)=>{
    this.buffer=Buffer.concat([this.buffer,chunk]);
    if(this.buffer.length>64*1024*1024){this.close();return;}
    for(let i;(i=this.buffer.indexOf(0))>=0;){
      const frame=this.buffer.subarray(0,i);this.buffer=this.buffer.subarray(i+1);
      try{
        const r=JSON.parse(frame.toString("utf8")),p=this.pending.get(r.id);
        if(p){if(r.error)p.fail(unavailable());else p.ok(r.result);}
      }catch{this.close();return;}
    }
  };
  close=()=>{
    if(this.ended)return;
    this.ended=true;this.buffer=Buffer.alloc(0);
    this.output.off("data",this.receive);this.output.off("error",this.close);this.input.off("error",this.close);
    this.child.off("exit",this.close);this.child.off("error",this.close);
    for(const p of this.pending.values())p.fail(unavailable());
  };
  private command(method:"Storage.getCookies"|"Storage.setCookies",params:Record<string,unknown>,signal?:AbortSignal){
    if(this.ended || !this.input.writable)throw unavailable();
    signal?.throwIfAborted();
    const id=++this.serial;
    return new Promise<any>((resolve,reject)=>{
      const cleanup=()=>{clearTimeout(timer);this.pending.delete(id);signal?.removeEventListener("abort",cancel);};
      const fail=(err:Error)=>{cleanup();reject(err);};
      const cancel=()=>fail(unavailable());
      const timer=setTimeout(cancel,5000);
      this.pending.set(id,{ok:r=>{cleanup();resolve(r)},fail});
      signal?.addEventListener("abort",cancel,{once:true});
      if(signal?.aborted){cancel();return;}
      try{this.input.write(JSON.stringify({id,method,params})+"\0",err=>{if(err)cancel()});}
      catch{cancel();}
    });
  }
  // For internal handoff's read-before-merge: hold this same private store
  // lock across the snapshot and absent-cookie writes. Ordinary import/export
  // continue through this exact lock. No arbitrary root CDP is exposed.
  withStore<T>(signal:AbortSignal|undefined,run:(access:{
    read:()=>Promise<any[]>;write:(cookies:unknown[])=>Promise<number>
  })=>Promise<T>){
    return this.lock.run(async()=>{
      signal?.throwIfAborted();
      return run({
        read:async()=>{
          const r=await this.command("Storage.getCookies",{},signal);
          if(!Array.isArray(r?.cookies))throw unavailable();
          return r.cookies;
        },
        write:async(cookies)=>{
          for(let i=0;i<cookies.length;i+=500)await this.command("Storage.setCookies",{cookies:cookies.slice(i,i+500)},signal);
          return cookies.length;
        },
      });
    });
  }
  execute(operation:"cookies_export",args:Record<string,unknown>,signal?:AbortSignal):Promise<{cookies:any[]}>;
  execute(operation:"cookies_import",args:Record<string,unknown>,signal?:AbortSignal):Promise<{count:number}>;
  execute(operation:Operation,args:Record<string,unknown>,signal?:AbortSignal):Promise<{cookies:any[]}|{count:number}>;
  execute(operation:Operation,args:Record<string,unknown>,signal?:AbortSignal){
    return this.withStore(signal,async store=>operation==="cookies_export"
      ? {cookies:await store.read()}
      : {count:await store.write(Array.isArray(args.cookies)?args.cookies:[])});
  }
}
