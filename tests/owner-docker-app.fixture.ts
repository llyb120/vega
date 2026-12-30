// Run only by dedicated disposable owner-Docker CI runner with synthetic volumes.
// No mocks of CloudRuntime, Engine, actual worker transports or native Chromium.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createApp, toNodeListener } from "h3";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../server/core/catalog";
import { initialize, createShutdownLifecycle } from "../server/core/application";
import { CloudRuntime } from "../server/core/cloud";
import { Tools } from "../server/core/tools";
import { resolveModel } from "../server/core/config";
import authGate from "../server/middleware/auth";
import apiRoute from "../server/routes/api/[...path]";
import { setTimeout as delay } from "node:timers/promises";
import { privateMarkerScript,privateMarkerRead,privateDownloadScript } from "./owner-docker-browser-expressions";

test("owner Docker: real H3, authorized workspace/tools/background Bash, two native browser profiles", { timeout: 240_000 }, async t => {
  assert.equal(process.env.VEGA_TEST_OWNER_DOCKER, "1", "Must run with real disposable owner Docker environment; never silently skip");
  assert.equal(process.env.VEGA_CLOUD_BACKEND, "owner-docker");
  assert.equal(process.env.VEGA_CLOUD_ISOLATION, "1");
  const dir = await mkdtemp(join(tmpdir(), "vega-owner-docker-app-"));
  const api = toNodeListener(createApp().use(authGate).use("/api", apiRoute));
  const server = createServer(api);
  await new Promise<void>((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const setupToken="synthetic-owner-docker-setup-token", password="synthetic-only-password-98765";
  const env={VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",VEGA_PUBLIC_URL:origin,VEGA_TOKEN:setupToken,
    VEGA_BROWSER_MODE:"isolated",VEGA_RUNTIME_TAB_ADMISSION:"1",VEGA_SERVER_PREVIEW_TAB_LIMIT:"8"};
  const prior=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{
    server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));
    try { await shutdown?.(); } finally {
      for(const[k,v]of prior)v===undefined?delete process.env[k]:process.env[k]=v;
      await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});
    }
  });
  // Only unrelated network model metadata is stubbed; no model calls.
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  const p=await readFile("server/assets/browser/page_runtime.js","utf8");
  const live=await readFile("server/assets/browser/browser-page.js","utf8");
  const instance=await initialize(p,live),{store,engine}=instance;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  engine.employee.closed=true;
  const config={model:"p/test",scenes:{lightweight:["p/test"],coding:["p/test"],computer:["p/test"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.invalid",models:{test:{limit:{context:128000,output:8192},modalities:{input:["text","image"]}}}}}};
  await store.put("config",config);
  const base={"Origin":origin,"Content-Type":"application/json"};
  type Headers=Record<string,string>;
  const request=(path:string,headers:Headers,body?:object)=>fetch(origin+"/api"+path,{method:body===undefined?"GET":"POST",headers,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(60_000)});
  const json=async(path:string,headers:Headers,body?:object)=>{
    const r=await request(path,headers,body), data=await r.json() as any;
    assert.equal(r.status,200,path+" "+JSON.stringify(data).slice(0,600));return data;
  };
  const login=async(path:string,body:object)=>{
    const r=await request("/auth/"+path,base,body),data=await r.json() as any;
    assert.equal(r.status,200,JSON.stringify(data));assert(data.user.id);
    return {user:data.user,headers:{...base,Cookie:r.headers.get("set-cookie")!.split(";")[0]!,"X-CSRF-Token":data.csrfToken}};
  };
  const A=await login("setup",{setupToken,username:"owner-docker-a",password});
  await instance.auth.add({username:"owner-docker-b",role:"operator",password});
  await instance.auth.add({username:"owner-docker-read",role:"viewer",password});
  const B=await login("login",{username:"owner-docker-b",password});
  const viewer=await login("login",{username:"owner-docker-read",password});
  const ca=new CloudRuntime(A.user.id), cb=new CloudRuntime(B.user.id), [ia,ib]=await Promise.all([ca.identity(),cb.identity()]);
  assert.notEqual(ia.owner,ib.owner);assert.notEqual(ia.cwd,ib.cwd);
  // Genuine authenticated write/read through workspace API, different bytes on the same relative path.
  // Global /chrome is an administrator-only diagnostic route. Ordinary
  // operators control their own BOT's camera/browser through its owned route.
  assert.equal(A.user.role,"admin");assert.equal(B.user.role,"operator");assert.equal(viewer.user.role,"viewer");
  const aBot=await json("/employees",A.headers,{name:"Fixture browser A"});
  const bBot=await json("/employees",B.headers,{name:"Fixture browser B"});
  assert(aBot.id&&bBot.id&&aBot.id!==bBot.id);
  const aPrivate="/employees/"+aBot.id+"/chrome",bPrivate="/employees/"+bBot.id+"/chrome";
  const actors=[{...A,cloud:ca,ident:ia,mark:"Alpha-owned-by-A",browserBase:"/chrome"},{...B,cloud:cb,ident:ib,mark:"Beta-owned-by-B",browserBase:bPrivate}];
  for(const a of actors){
    await json("/me/workspace/upload",a.headers,{dir:"",files:[{name:"owner-marker.txt",data:Buffer.from(a.mark).toString("base64")}]});
    assert.equal((await json("/me/workspace/content?path=owner-marker.txt",a.headers)).content,a.mark);
    assert.equal(await a.cloud.fs.readFile(join(a.ident.cwd,"owner-marker.txt"),"utf8"),a.mark);
  }
  await assert.rejects(cb.fs.readFile(join(ia.cwd,"owner-marker.txt")));
  const outside=await request("/me/workspace/content?path="+encodeURIComponent(ia.cwd+"/owner-marker.txt"),B.headers);
  assert.notEqual(outside.status,200);
  const readWrite=await request("/me/workspace/mkdir",viewer.headers,{path:"",name:"not-allowed"});
  assert.equal(readWrite.status,403);
  // Product Tools instance uses persisted owner/session and actual CloudRuntime.
  const model=resolveModel(config as any,config.model);
  const makeTools=async(ownerId:string)=> {
    const s=await store.newSession({ownerId,scene:"coding"});
    return {s,tools:await Tools.create(engine,s,config as any,new AbortController().signal,()=>{})};
  };
  const aTools=await makeTools(A.user.id),bTools=await makeTools(B.user.id);
  const call=(tools:Tools,name:string,args:object)=>tools.execute({id:"fixture-"+name+Math.random(),name,arguments:args} as any,model as any);
  const marker=join(ia.cwd,"tool-edit.txt");
  assert(!((await call(aTools.tools,"write",{path:marker,content:"first\n"})).error));
  assert(!((await call(aTools.tools,"edit",{path:marker,edits:[{oldText:"first",newText:"second"}]})).error));
  assert.equal(await ca.fs.readFile(marker,"utf8"),"second\n");
  await assert.rejects(bTools.tools.read({path:marker}));
  // This main-service listener is reachable only from its namespace. A
  // DNS-rebinding result from the actual HTTPS/HTTP owner proxy must be rejected.
  const oldResolve=engine.relay.resolveHost;
  engine.relay.resolveHost=host=>host==="fixture-private.invalid"?Promise.resolve([{address:"127.0.0.1",family:4}]):oldResolve(host);
  const blocked=await call(aTools.tools,"bash",{command:"curl --noproxy '' --connect-timeout 5 --max-time 8 --fail --silent http://fixture-private.invalid:"+new URL(origin).port+"/api/health",timeout:15});
  assert.notEqual(blocked.value.exitCode,0,"worker may not use the proxy to reach privileged main-service localhost");
  engine.relay.resolveHost=oldResolve;
  // Public no-credential endpoints only. Exercise both native Git/CLI and
  // npm HTTP CONNECT against real public read-only services in disposable CI.
  const egress=await call(aTools.tools,"bash",{command:"curl --fail --silent --show-error --max-time 20 https://example.com/ >/dev/null && git -c credential.helper= ls-remote https://github.com/llyb120/vega.git HEAD && npm view is-number version --fetch-retries=1 --fetch-timeout=15000 --registry=https://registry.npmjs.org",timeout:70});
  assert.equal(egress.value.exitCode,0,JSON.stringify(egress.value).slice(0,1000));
  assert.match(egress.value.output,/[a-f0-9]{40}\s+HEAD/);
  // The actual MCP SDK uses the owner worker's stdio protocol (not a
  // standalone mock transport). The synthetic server can see its own file
  // and delegated proxy settings, but no controller credentials.
  const script="const fs=require('node:fs'),rl=require('node:readline').createInterface({input:process.stdin});"+
    "rl.on('line',line=>{const q=JSON.parse(line);if(q.id===undefined)return;let r={};"+
    "if(q.method==='initialize')r={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};"+
    "if(q.method==='tools/list')r={tools:[{name:'read_marker',inputSchema:{type:'object'}}]};"+
    "if(q.method==='tools/call')r={content:[{type:'text',text:JSON.stringify({marker:fs.readFileSync(process.argv[1],'utf8'),uid:process.getuid(),proxy:!!process.env.HTTPS_PROXY,secret:!!process.env.VEGA_TOKEN||!!process.env.MYSQL_PASSWORD})}]};"+
    "console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result:r}));});";
  let controllerMcpHits=0;
  server.on("request",req=>{if(req.url==="/owner-docker-mcp-probe")controllerMcpHits++;});
  const mcp=await engine.mcpFor(aTools.s,{...config,mcp:{stdio:{command:"node",args:["-e",script,marker],startupTimeoutMs:20000},httpDenied:{url:origin+"/owner-docker-mcp-probe",startupTimeoutMs:5000,requestTimeoutMs:5000}}} as any);
  try {
    await assert.rejects(mcp.execute({op:"list",server:"httpDenied"}),"HTTP MCP cannot bypass the actual private network gateway");
    assert.equal(controllerMcpHits,0,"the real controller localhost listener received no HTTP MCP request");
    assert(JSON.stringify(await mcp.execute({op:"list",server:"stdio"})).includes("read_marker"));
    await mcp.execute({op:"describe",server:"stdio",tool:"read_marker"});
    const response=await mcp.execute({op:"call",server:"stdio",tool:"read_marker",arguments:{}});
    assert.deepEqual(JSON.parse(response.content[0].text),{marker:"second\n",uid:ia.uid,proxy:true,secret:false});
  } finally {engine.relay.resolveHost=oldResolve;await mcp.close();}
  const shell=await call(aTools.tools,"bash",{command:"printf 'live-owner-shell'; exit 7",timeout:15});
  assert.equal(shell.value.exitCode,7);assert.match(shell.value.output,/live-owner-shell/);
  const job=await call(aTools.tools,"bash",{command:"sleep 2; printf 'background-complete'",timeout:15,background:true});
  assert(job.value.running===true || job.value.jobId);
  const jobId=job.value.jobId;assert(Number.isInteger(jobId));
  await assert.rejects(call(bTools.tools,"bash_poll",{job_id:jobId,wait:0}));
  let final:any;
  for(let i=0;i<5;i++){final=await call(aTools.tools,"bash_poll",{job_id:jobId,wait:5});if(!final.value.running)break;}
  assert.equal(final.value.exitCode,0);assert.match(final.value.output,/background-complete/);
  // Real browser route launches physical Chromium with same-owner private extension and CDP pipe.
  const deniedOpen={operation:"browser_tabs",action:"open",view:false};
  assert.equal((await request("/chrome/tool",B.headers,deniedOpen)).status,403,"operator stays denied on global admin-only route");
  for(const [who,path] of [[B,aPrivate],[A,bPrivate],[viewer,bPrivate]] as const){
    const denied=await request(path+"/tool",who.headers,deniedOpen);
    assert([403,404].includes(denied.status),"wrong BOT or read-only viewer must not start another owner's browser");
  }
  assert(!engine.browsers.entries.get(engine.browserProfileKey(A.user.id))?.browser.child);
  assert(!engine.browsers.entries.get(engine.browserProfileKey(B.user.id))?.browser.child);
  console.log("PASS actual global admin gate and private BOT browser routes reject other owners/read-only viewer before startup");
  const short=(value:unknown)=>JSON.stringify(value)?.slice(0,800);
  for(const a of actors){
    const label=a.mark.startsWith("Alpha")?"A":"B";
    let phase="open",tag:string|undefined;
    const diag=(result:any,text:string)=>`${label}/${phase}: ${text} (receipt ${short(result)})`;
    try {
      const opened=await json(a.browserBase+"/tool",a.headers,{operation:"browser_tabs",action:"open",view:false});
      tag=opened.tab||opened.tabTag;assert.equal(typeof tag,"string",diag(opened,"Native tab must open"));
      phase="ready";
      // Read-only readiness check; do not retry page mutations or clicks.
      let read:any;
      for(let i=0;i<12;i++){
        read=await json(a.browserBase+"/tool",a.headers,{operation:"browser_eval",tab:tag,code:privateMarkerRead});
        assert.equal(read.ok,true,diag(read,"Native page runtime must respond"));
        if(read.value?.body!==null&&typeof read.value?.body==="string")break;
        await delay(150);
      }
      assert.equal(typeof read.value?.body,"string",diag(read,"Native document body must be ready"));
      phase="mark";
      const updated=await json(a.browserBase+"/tool",a.headers,{operation:"browser_eval",tab:tag,code:privateMarkerScript(a.mark)});
      assert.equal(updated.ok,true,diag(updated,"Native eval must succeed"));
      assert.equal(updated.value,a.mark,diag(updated,"Native eval must return exact private page marker"));
      phase="read-dom";
      const observed=await json(a.browserBase+"/tool",a.headers,{operation:"browser_eval",tab:tag,code:privateMarkerRead});
      assert.equal(observed.ok,true,diag(observed,"Native page readback must succeed"));
      assert.deepEqual(observed.value,{title:a.mark,body:a.mark},diag(observed,"Actual DOM must retain private marker"));
      phase="tab-inventory";
      let tabs:any;
      // Chrome's title propagation into the tab inventory is asynchronous.
      for(let i=0;i<20;i++){
        tabs=await json(a.browserBase+"/tabs",a.headers);
        if(tabs.connected===true&&tabs.tabs?.some((t:any)=>t.tag===tag&&t.title===a.mark))break;
        await delay(150);
      }
      assert.equal(tabs.connected,true,diag(tabs,"Native extension must be paired"));
      assert(tabs.tabs?.some((t:any)=>t.tag===tag&&t.title===a.mark),diag(tabs,"Same tab must expose actual title"));
      const other=a.mark.startsWith("Alpha")?actors[1].mark:actors[0].mark;
      assert(!tabs.tabs.some((t:any)=>t.title===other),diag(tabs,"Other owner's browser tabs must not be visible"));
      console.log(`PASS native browser ${label}: real extension eval, DOM and exact tab inventory`);
      phase="screenshot";
      const shot=await json(a.browserBase+"/screenshot",a.headers,{tabTag:tag});
      assert(shot.image?.url,diag({capture:!!shot.image,error:shot.error},"Actual screenshot must exist, not just bridge status"));
      const shotUrl=new URL(shot.image.url,origin);assert.equal(shotUrl.origin,origin);
      assert(shotUrl.pathname.startsWith("/api/files/views/"+a.user.id+"/"),"capture must be in the authenticated viewer's private archive");
      const image=await fetch(shotUrl,{headers:a.headers});
      assert.equal(image.status,200);assert.match(image.headers.get("content-type")||"",/^image\//);
      assert((await image.arrayBuffer()).byteLength>100,"Saved actual screenshot must not be empty");
      const otherHeaders=a.user.id===A.user.id?B.headers:A.headers;
      assert.equal((await fetch(shotUrl,{headers:otherHeaders})).status,404,"Other owner cannot read screenshot");
      assert.equal((await fetch(shotUrl,{headers:viewer.headers})).status,404,"Unrelated viewer cannot read screenshot");
      console.log(`PASS native browser ${label}: private screenshot bytes and cross-owner rejection`);
      phase="download-trigger";
      // Actual controlled download through extension: DOM creates only an intentionally synthetic data URL.
      const name=a.mark+"-download.txt";
      const trigger=await json(a.browserBase+"/tool",a.headers,{operation:"browser_eval",tab:tag,code:privateDownloadScript(a.mark,name)});
      assert.equal(trigger.ok,true,diag(trigger,"Native download eval must succeed"));
      assert.equal(trigger.value,name,diag(trigger,"Native download must return exact file name"));
      phase="download-read";
      const path=join(a.ident.cwd,"downloads",name);let data:string|undefined;
      for(let i=0;i<40;i++){try{data=await a.cloud.fs.readFile(path,"utf8");break;}catch{await delay(250);}}
      assert.equal(data,a.mark,"Chromium saved actual downloaded private bytes");
      const response=await request("/me/workspace/download?path="+encodeURIComponent("downloads/"+name),a.headers);
      assert.equal(response.status,200);assert.equal(await response.text(),a.mark);
      console.log(`PASS native browser ${label}: actual private downloaded bytes and H3 readback`);
    } catch(error) {
      const entry=engine.browsers.entries.get(engine.browserProfileKey(a.user.id)),status=entry?.chrome.bridge.status();
      console.error("Native browser fixture failure",JSON.stringify({owner:label,phase,tag,
        connected:status?.connected,browser:status?.browser,extensionVersion:status?.extensionVersion,
        nativeChild:!!entry?.browser.child,proxySynced:entry?.proxySynced}));
      throw error;
    }
  }
  // Re-read both tabs after both physical profiles exist; B must not expose A download and vice versa.
  assert(!JSON.stringify(await json(actors[0].browserBase+"/tabs",A.headers)).includes(actors[1].mark));
  assert(!JSON.stringify(await json(actors[1].browserBase+"/tabs",B.headers)).includes(actors[0].mark));
  const unauthorized=await request("/me/workspace/download?path="+encodeURIComponent("downloads/"+actors[0].mark+"-download.txt"),B.headers);
  assert.notEqual(unauthorized.status,200);
  await assert.rejects(cb.fs.readFile(join(ia.cwd,"downloads",actors[0].mark+"-download.txt")));
  const ar=engine.browsers.entries.get(engine.browserProfileKey(A.user.id)),br=engine.browsers.entries.get(engine.browserProfileKey(B.user.id));
  assert(ar?.browser.child&&br?.browser.child);assert.notEqual(ar,br);assert.notEqual(ar.profile,br.profile);
  // Real close and reopen same owner profile path, private stored download untouched.
  await json("/chrome",A.headers,{operation:"close"});
  await json("/chrome/tool",A.headers,{operation:"browser_tabs",action:"open",view:false});
  assert.equal(await ca.fs.readFile(join(ia.cwd,"downloads",actors[0].mark+"-download.txt"),"utf8"),actors[0].mark);
  assert(JSON.stringify(await json(bPrivate+"/tabs",B.headers)).includes(actors[1].mark),"A close/reopen must not affect B");
  await json(bPrivate,B.headers,{operation:"close"});
  await json(bPrivate+"/tool",B.headers,{operation:"browser_tabs",action:"open",view:false});
  assert.equal(await cb.fs.readFile(join(ib.cwd,"downloads",actors[1].mark+"-download.txt"),"utf8"),actors[1].mark);
  assert.equal((await json("/chrome/tabs",A.headers)).connected,true,"ordinary B BOT close/reopen must not affect A");
  console.log("PASS actual owner H3/API, SQLite/Tools, background receipt, native Chromium extension/CDP/download and two-owner separation");
});
