import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm,unlink,readFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {createApp,toNodeListener} from "h3";
import sharp from "sharp";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {extractPhaseEvidence} from "../server/core/agent-phase";
import {saveDeliveryVersion,VersionFiles} from "../server/core/delivery-versions";
import {Store} from "../server/core/store";
import {Auth} from "../server/core/auth";

test("matter: exact protected browser execution shots, separate from published versions",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-shots-")),app=createApp().use(authMiddleware).use("/api",apiHandler);
 const listener=toNodeListener(app);let web:any;
 const http=createServer((req,res)=>web&&!req.url?.startsWith("/api/")?web(req,res):listener(req,res));
 await new Promise<void>(ok=>http.listen(0,"127.0.0.1",ok));const origin="http://127.0.0.1:"+(http.address() as AddressInfo).port;
 const db=join(dir,"test.db"),token="local-fixture-setup";
 const env={DB_TYPE:"sqlite",VEGA_DB:db,VEGA_TOKEN:token,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const old=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:1}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const inst=await initialize("","");const {engine,store}=inst;engine.employee.closed=true;
 const close=createShutdownLifecycle(inst,{disabled:true}).closeAll;
 t.after(async()=>{http.closeAllConnections();await new Promise<void>(ok=>http.close(()=>ok()));await close();for(const [k,v] of old)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 const pw="synthetic-shots-password";let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(url:string,body:object)=>{const r=await fetch(origin+"/api"+url,{method:"POST",headers,body:JSON.stringify(body)}),data=await r.json() as any;assert.equal(r.status,200,JSON.stringify(data));if(url.startsWith("/auth/"))headers={...headers,Cookie:r.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};return data;};
 const get=(url:string,h=headers)=>fetch(origin+url,{headers:h});
 const setup=await post("/auth/setup",{setupToken:token,username:"shot-owner",password:pw}),owner=setup.user,ownH={...headers};
 const member=await inst.auth.add({username:"shot-viewer",password:pw,role:"viewer"});
 const emp=await post("/employees",{name:"截图合成测试",cwd:dir}),base="/employees/"+emp.id,e=await engine.employee.for(emp.id);
 await post(base+"/sharing",{userId:member.id,access:"read"});await post("/auth/login",{username:"shot-viewer",password:pw});const viewH={...headers};headers=ownH;
 const make=async(title:string)=>(await e.execute("",{action:"add",kind:"todo",title,text:"截图合成验证"})).value.id as string;
 const task=await make("两位浏览器专家"),other=await make("仅同名不关联");
 const newSession=(x:object={})=>store.newSession({employeeId:emp.id,ownerId:owner.id,taskId:task,cwd:dir,...x});
 const work=await newSession(),phase=await store.phaseStage(work,"browser_agent","computer","synthetic-no-model",1,"capture-a"),another=await store.phaseStage(work,"browser_agent","computer","synthetic-no-model",2,"capture-b"),notLinked=await newSession({phaseRole:"browser_agent",phaseParent:"unrelated"});
 await e.updateTask(task,x=>{x.workSession=work.id;x.status="done";});
 const endpoint="/api"+base+"/tasks/"+task+"/execution-images?anchor="+task;
 const initial=await get(endpoint);assert.equal(initial.status,200,"original matter does not expose browser captures under a separate protected entry");
 assert.deepEqual((await initial.json() as any).images,[]);
 const img=await sharp({create:{width:80,height:30,channels:3,background:"#276f88"}}).png().toBuffer();
 const id=()=>randomUUID().replaceAll("-","");
 let shot=(async(session:any,n:number)=>{
   const filename=id()+".png",path=await store.files.write(session,filename,img);return {mime:"image/png",url:store.files.url(path),path};
 });
 let stopCapture:(()=>Promise<void>)|undefined;
 if(process.env.VEGA_TEST_CHROME==="1"){
   const mod=await import("./matter-screenshot-chromium");
   const actual=await mod.captureFixture(store,dir);
   shot=actual.capture;stopCapture=actual.close;
 }
 const write=async(session:any,n:number)=>{
   const im=await shot(session,n);
   let attached=im;
   if(n===15){const name=im.url.split("/").at(-1)!.replace(/\.(png|webp)$/,"-som.$1");const altered=sharp(await readFile(im.path)).negate();const overlay=await store.files.write(session,name,await (im.mime==="image/webp"?altered.webp():altered.png()).toBuffer());attached={mime:im.mime,url:store.files.url(overlay),path:overlay};}
   const legacyTools=["chrome_inspect","chrome_tabs","chrome_evaluate","chrome_run"];
   const name=legacyTools[n-2]||"browser_view";
   const result=await store.append(session.id,{role:"tool",name,callId:"test-"+n,text:JSON.stringify({images:[{url:im.url,path:im.path}]}),images:[attached]});
   return {im,row:result};
 };
 let left:Array<any>,right:Array<any>;
 try{[left,right]=await Promise.all([async()=>{const a=[];for(let n=0;n<16;n++)a.push(await write(phase,n));return a;},async()=>{const a=[];for(let n=0;n<3;n++)a.push(await write(another,n+100));return a;}].map(fn=>fn()));}
 finally{await stopCapture?.();}
 const first=left[0].im;
 // A compact model handoff is not the archive: uncited old captures are intentionally omitted.
 const actual=(await store.messages(phase.id));const noCites=extractPhaseEvidence("browser_agent",actual).evidence as any;
 assert.equal(noCites.screenshots.length,12);assert(!noCites.screenshots.some((v:any)=>v.url===first.url));
 await store.append(phase.id,{role:"assistant",text:"实测第一张：![]("+first.url+")"});
 const cited=extractPhaseEvidence("browser_agent",await store.messages(phase.id)).evidence as any;
 assert.equal(cited.screenshots.length,13);assert(cited.screenshots.some((v:any)=>v.url===first.url));
 // Same filename in text, arbitrary attachment, unattached stage, missing file, or a foreign-task pointer cannot manufacture a screenshot.
 const distract=await store.files.write(work,id()+".png",img),durl=store.files.url(distract);
 await store.append(work.id,{role:"assistant",text:"![无关]("+durl+")",images:[{mime:"image/png",url:durl}]});
 await store.append(work.id,{role:"tool",name:"read",text:"not a browser capture",images:[{mime:"image/png",url:durl}]});
 for(const fields of [{error:true},{privateResultRef:"x"},{retiredContextReceipt:true},{historicalRead:true}] as const)await store.append(work.id,{role:"tool",name:"browser_view",images:[{mime:"image/png",url:durl}],...fields});
 await store.append(notLinked.id,{role:"tool",name:"browser_view",images:[{mime:"image/png",url:durl}]});
 await store.append(work.id,{role:"tool",name:"browser_view",images:[{mime:"image/png",url:first.url.replace(task,other)}]});
 // Contradictory historical provenance must not produce a gallery entry, even for the same owner.
 const wrongRoot=await newSession({taskId:other}),fakeRoot=await newSession({phaseParent:work.id,stageSource:work.id});
 const splitPhase=await newSession({phaseRole:"browser_agent",phaseParent:work.id,stageSource:wrongRoot.id});
 const splitIndex=await newSession({phaseRole:"browser_agent",phaseParent:work.id,stageSource:work.id});
 await store.run("UPDATE sessions SET source=? WHERE id=?",wrongRoot.id,splitIndex.id);
 const missingModernSource=await newSession({phaseRole:"browser_agent",phaseParent:work.id,phaseRuns:phase.phaseRuns});
 const grouped=await newSession({phaseRole:"browser_agent",phaseParent:work.id,stageSource:work.id,taskGroupId:"grouped-private"});
 await e.updateTask(task,x=>{x.previousSessions=[fakeRoot.id];});
 const badKeys:string[]=[];
 for(const s of [fakeRoot,splitPhase,splitIndex,missingModernSource,grouped]){
   const row=await store.append(s.id,{role:"tool",name:"browser_view",images:[{mime:"image/png",url:durl}]});
   badKeys.push(s.id+":"+row.seq+":0");
 }
 const otherShot=await store.files.write(wrongRoot,id()+".png",img),otherUrl=store.files.url(otherShot);
 const otherRow=await store.append(wrongRoot.id,{role:"tool",name:"chrome_inspect",images:[{mime:"image/png",url:otherUrl}]});
 await e.updateTask(other,x=>{x.workSession=wrongRoot.id;x.status="done";});
 const ownOther=endpoint.replaceAll(task,other),otherKey=wrongRoot.id+":"+otherRow.seq+":0";
 const direct=(key:string,url=endpoint)=>get(url+"&image="+encodeURIComponent(key));
 const wrongStatuses=await Promise.all(badKeys.map(k=>direct(k).then(r=>r.status)));
 const legacyStatuses=await Promise.all(left.slice(2,6).map(s=>direct(phase.id+":"+s.row.seq+":0").then(r=>r.status)));
 assert.deepEqual({wrongStatuses,legacyStatuses},{
   wrongStatuses:badKeys.map(()=>404),legacyStatuses:[200,200,200,200]
 },"contradictory provenance rejected and all four historical browser capture tool names recognized");
 assert.equal((await direct(otherKey)).status,404);
 assert.equal((await direct(phase.id+":"+left[0].row.seq+":0",ownOther)).status,404);
 const otherResponse=await direct(otherKey,ownOther);assert.equal(otherResponse.status,200);
 assert.deepEqual(Buffer.from(await otherResponse.arrayBuffer()),img);
 assert.deepEqual((await(await get(ownOther)).json() as any).images.map((r:any)=>r.key),[otherKey]);
 const list=async(url=endpoint)=>{const r=await get(url);assert.equal(r.status,200);assert.match(r.headers.get("cache-control")||"",/no-store/);return await r.json() as any;};
 let all:any[]=[],page=await list(),p=0;for(;;){p++;all.push(...page.images);if(!page.before)break;page=await list(endpoint+"&before="+encodeURIComponent(page.before));assert(p<10);}
 assert(p>=2);assert.equal(all.length,19);assert.equal(new Set(all.map(s=>s.key)).size,19);
 assert.deepEqual(new Set(all.map(s=>s.session)),new Set([phase.id,another.id]));assert(!JSON.stringify(all).includes(".vega-files"));assert(!JSON.stringify(all).includes("/api/files/"));
 const earlier=all.find(s=>s.session===phase.id&&s.seq===left[0].row.seq);assert(earlier);
 const served=await get(endpoint+"&image="+encodeURIComponent(earlier.key));assert.equal(served.status,200);assert.match(served.headers.get("cache-control")||"",/no-store/);
 assert.deepEqual(Buffer.from(await served.arrayBuffer()),await readFile(first.path));
 const overlay=all.find(s=>s.seq===left[15].row.seq&&s.session===phase.id);assert.deepEqual(Buffer.from(await(await get(endpoint+"&image="+encodeURIComponent(overlay.key))).arrayBuffer()),await readFile(left[15].im.path),"show clean capture, not annotated model pixels");
 const wrong=await get(endpoint.replace("anchor="+task,"anchor="+other));assert.equal(wrong.status,404);
 assert([403,404].includes((await get(endpoint,viewH)).status));assert([403,404].includes((await get(endpoint+"&image="+earlier.key,viewH)).status));
 const save=async(text:string)=>{let id="";await e.updateTask(task,async x=>{const v=await saveDeliveryVersion(store,emp.id,x,text,"final",new VersionFiles(),text);assert(v);id=v.version.id; const prof=await e.profile(); await (e as any).publishFinalDeliveryToChat(prof.chatSession||(await e.chat(owner.id)).id,x,{role:"assistant",delivery:true,conclusion:"success",text,deliveryVersion:v.version,tasks:[{id:task,title:"两位浏览器专家",status:"done"}]},false);});return id;};
 const v1=await save("首版无配图"),v2=await save("第二版实测 ![截图]("+first.url+")");
 const version=(v:string)=>"/api"+base+"/tasks/"+task+"/delivery-versions/"+v;
 const a=await(await get(version(v1))).json() as any,b=await(await get(version(v2))).json() as any;
 assert(!JSON.stringify(a).includes(first.url));assert(JSON.stringify(b).includes(first.url));assert(!JSON.stringify(b).includes(right[0].im.url));
 const sharedPublished=await get(version(v2),viewH);assert.equal(sharedPublished.status,200);
 const publishedImage=await get(first.url,viewH);assert.equal(publishedImage.status,200);assert.match(publishedImage.headers.get("cache-control")||"",/no-store/);
 const missing=right[1];await unlink(missing.im.path);
 const m=all.find(s=>s.session===another.id&&s.seq===missing.row.seq);
 assert.equal((await get(endpoint+"&image="+encodeURIComponent(m.key))).status,404,"deleted bytes are never replaced by a neighboring image");
 if(process.env.VEGA_TEST_CHROME==="1"){const mod=await import("./matter-screenshot-chromium");await mod.verifyApp({dir,origin,emp:emp.id,task,ownerPassword:pw,setWeb:(w:any)=>{web=w;}});}
 await post(base+"/sharing",{userId:member.id,access:"revoked"});assert([403,404].includes((await get(version(v2),viewH)).status));assert([403,404].includes((await get(first.url,viewH)).status));
 // Documented old unshared format: phaseParent-only, no modern phaseRuns, exact session/task scope.
 // Unlike a newly persisted expert run missing stageSource, this historical record is still verifiable.
 const legacy=await newSession({phaseRole:"browser_agent",phaseParent:work.id});
 const historicalPath=await store.files.write(legacy,id()+".png",img);
 const historical=await store.append(legacy.id,{role:"tool",name:"chrome_inspect",images:[{mime:"image/png",url:store.files.url(historicalPath)}]});
 const historicalKey=legacy.id+":"+historical.seq+":0";
 const historicalResponse=await direct(historicalKey);assert.equal(historicalResponse.status,200);
 assert.deepEqual(Buffer.from(await historicalResponse.arrayBuffer()),img);
 let oldPage=await list(),oldRows=oldPage.images.slice();
 while(oldPage.before){oldPage=await list(endpoint+"&before="+encodeURIComponent(oldPage.before));oldRows.push(...oldPage.images);}
 assert.equal(oldRows.length,20);assert(oldRows.some((r:any)=>r.key===historicalKey));
 // Reopen the SQLite database/files independently with no in-memory state or model.
 await store.save("retired-session-context",another.id,{whole:true,generation:"retired-test",ids:[],sources:[]});
 assert.equal((await get(endpoint+"&image="+encodeURIComponent(all.find(x=>x.session===another.id).key))).status,404,"retired phase captures cannot be opened");
 const reopened=await Store.open(db);
 try{const {matterBrowserShots}=await import("../server/core/matter-browser-shots");
   const user=await new Auth(reopened,token).user(owner.id);assert(user);
   const res=await matterBrowserShots(reopened,new Auth(reopened,token),user,{employee:emp.id,task,anchor:task},{image:earlier.key});assert(res&&"file" in res);assert.equal((await readFile(res.file)).length,(await readFile(first.path)).length);
 }finally{await reopened.close();}
});