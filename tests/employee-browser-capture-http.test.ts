import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,toNodeListener} from "h3";
import sharp from "sharp";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import {Catalog} from "../server/core/catalog";
import {Chrome} from "../server/core/chrome";
import authGate from "../server/middleware/auth";
import apiRoute from "../server/routes/api/[...path]";

// Real H3, Auth, Store, browserScreenshot, capture encoding and file ACLs.
// Only the Chrome CDP transport is synthetic; the owner Docker job runs the
// same normal-user route against real native Chromium and its extension.
test("owner-authorized operator BOT screenshot persists only in the authenticated viewer's private archive",{timeout:30000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-employee-capture-http-"));
 const server=createServer(toNodeListener(createApp().use(authGate).use("/api",apiRoute)));
 await new Promise<void>((yes,no)=>server.once("error",no).listen(0,"127.0.0.1",yes));
 const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
 const token="synthetic-employee-capture-token",password="synthetic-employee-capture-password";
 const env={VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",VEGA_CLOUD_ISOLATION:"0",VEGA_BROWSER_MODE:"local",
  VEGA_PUBLIC_URL:origin,VEGA_TOKEN:token,VEGA_WORKSPACE_ROOT:dir,VEGA_RUNTIME_TAB_ADMISSION:"1",VEGA_SERVER_PREVIEW_TAB_LIMIT:"8"};
 const prior=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let close:(()=>Promise<void>)|undefined;
 t.after(async()=>{
  server.closeAllConnections();await new Promise<void>(yes=>server.close(()=>yes()));
  try{await close?.();}finally{for(const[k,v]of prior)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});}
 });
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 const instance=await initialize("",""),{store,engine}=instance;
 close=createShutdownLifecycle(instance,{disabled:true}).closeAll;engine.employee.closed=true;
 type Headers=Record<string,string>;
 const base={Origin:origin,"Content-Type":"application/json"};
 const request=(path:string,headers:Headers=base,body?:object)=>fetch(origin+path,{method:body===undefined?"GET":"POST",headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
 const json=async(path:string,headers:Headers=base,body?:object)=>{
  const response=await request("/api"+path,headers,body),value=await response.json() as any;
  assert.equal(response.status,200,`${path}: ${JSON.stringify(value).slice(0,500)}`);return value;
 };
 const login=async(path:string,body:object)=>{
  const r=await request("/api/auth/"+path,base,body),v=await r.json() as any;assert.equal(r.status,200);
  return {user:v.user,headers:{...base,Cookie:r.headers.get("set-cookie")!.split(";")[0]!, "X-CSRF-Token":v.csrfToken}};
 };
 const A=await login("setup",{setupToken:token,username:"capture-admin",password});
 await instance.auth.add({username:"capture-owner",role:"operator",password});
 await instance.auth.add({username:"capture-outsider",role:"operator",password});
 const B=await login("login",{username:"capture-owner",password});
 const C=await login("login",{username:"capture-outsider",password});
 assert.equal(B.user.role,"operator");assert.equal(C.user.role,"operator");
 const own=await json("/employees",B.headers,{name:"Private capture B",cwd:dir});
 const wrong=await json("/employees",A.headers,{name:"Private capture A",cwd:dir});
 const path="/employees/"+own.id+"/chrome/screenshot";
 const otherPath="/employees/"+wrong.id+"/chrome/screenshot";
 const tag="fixture-capture-tab",image=await sharp({create:{width:120,height:80,channels:3,background:"#cde8fa"}}).webp().toBuffer();
 let captures=0,gets=0;
 const bridge:any={
  status:()=>({connected:true,browser:"fixture Chromium"}),
  async request(op:string,args:any){
   if(op==="tabs")return {tabs:[{tag,title:"private fixture",url:"https://fixture.invalid/",controllable:true}]};
   assert.equal(op,"cdp");
   if(args.method==="Page.getFrameTree")return {frameTree:{frame:{id:"frame"}}};
   if(args.method==="Target.getTargets")return {targetInfos:[]};
   if(args.method==="Page.createIsolatedWorld")return {executionContextId:1};
   if(args.method==="Runtime.evaluate")return {result:{value:{title:"private fixture",url:"https://fixture.invalid/",
    document:"doc",stamp:"fixture-stamp-"+captures,viewport:{width:120,height:80,devicePixelRatio:1,scrollX:0,scrollY:0},items:[],text:"fixture",focus:{editable:false}}}};
   if(args.method==="Page.captureScreenshot"){captures++;return {data:image.toString("base64")};}
   throw Error("Unexpected CDP method "+args.method);
  }
 };
 const chrome=new Chrome(store,bridge,"","experience:fixture-owner","");
 t.mock.method(engine.browsers,"get",async(profile:string,_signal?:AbortSignal,_wait?:unknown,authorize?:()=>Promise<boolean>)=>{
   gets++;assert.equal(profile,engine.browserProfileKey(B.user.id));assert(authorize&&await authorize());return chrome;
 });
 // Global debug path and a different private BOT are not alternatives for B;
 // A's admin role is not a grant to B's browser, nor can third-person C read it.
 assert.equal((await request("/api/chrome/screenshot",B.headers,{tabTag:tag})).status,403);
 for(const [who,p] of [[A,path],[C,path],[B,otherPath]] as const)assert([403,404].includes((await request("/api"+p,who.headers,{tabTag:tag})).status));
 assert.equal(gets,0);
 // Attempted body-level owner injection must not set the capture destination.
 const first=await json(path,B.headers,{tabTag:tag,owner:"employee-view:"+A.user.id,userId:A.user.id});
 assert.equal(first.tabTag,tag);assert(first.image?.url);
 const imageUrl=first.image.url as string;
 assert(imageUrl.startsWith("/api/files/views/"+B.user.id+"/"),imageUrl);
 const ownBytes=await request(imageUrl,B.headers);assert.equal(ownBytes.status,200);
 const raw=Buffer.from(await ownBytes.arrayBuffer());assert(raw.length>0);assert.equal((await sharp(raw).metadata()).width,120);
 for(const who of [A,C])assert.equal((await request(imageUrl,who.headers)).status,404);
 const next=await json(path,B.headers,{tabTag:tag});
 assert.notEqual(next.image.url,imageUrl,"employee-view captures must keep unique names even when a tag repeats");
 assert.equal(captures,2);assert.equal(gets,2);
});
