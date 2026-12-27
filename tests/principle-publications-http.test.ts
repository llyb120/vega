import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { createApp,toNodeListener } from "h3";
import { initialize,createShutdownLifecycle } from "../server/core/application";
import { Catalog } from "../server/core/catalog";
import { HeadlessBrowser } from "../server/core/headless";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { createServer as createVite } from "vite";
import vue from "@vitejs/plugin-vue";
import { browserFixtureResult } from "./browser-fixture-result";
import { savePrincipleItems } from "../server/core/work-principles";
import gate from "../server/middleware/auth";
import router from "../server/routes/api/[...path]";

test("real HTTP cookie/CSRF and instance team user scope for preview, publish, import, version rollback and withdrawal",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-principle-http-"));
  const server=createServer(toNodeListener(createApp().use(gate).use("/api",router)));
  await new Promise<void>((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok);});
  const addr=server.address();assert(addr && typeof addr!=="string");
  const origin="http://127.0.0.1:"+addr.port;
  const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"local.db"),VEGA_WORKSPACE_ROOT:dir,VEGA_TOKEN:"synthetic-initialization-fixture",VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  let close:(()=>Promise<void>)|undefined;
  t.after(async()=>{await close?.();await new Promise<void>(r=>server.close(()=>r()));for(const [k,v] of Object.entries(before)) if(v===undefined) delete process.env[k];else process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const app=await initialize("","");app.engine.employee.closed=true;close=createShutdownLifecycle(app,{disabled:true}).closeAll;
  type Client={cookie:string;csrf:string};
  const request=async(path:string,c?:Client,data?:unknown)=>{
    const res=await fetch(origin+"/api/"+path,{method:data===undefined?"GET":"POST",headers:{Origin:origin,"Content-Type":"application/json",Cookie:c?.cookie||"","X-CSRF-Token":c?.csrf||""},
      ...(data===undefined?{}:{body:JSON.stringify(data)}),signal:AbortSignal.timeout(8000)});
    return {code:res.status,cookie:res.headers.get("set-cookie")?.split(";")[0]||"",cache:res.headers.get("cache-control"),data:await res.json() as any};
  };
  const password="example-only-fixture-password";
  const setup=await request("auth/setup",undefined,{username:"owner",password,setupToken:env.VEGA_TOKEN});
  assert.equal(setup.code,200);const owner={cookie:setup.cookie,csrf:setup.data.csrfToken};
  await app.auth.add({username:"reader",role:"viewer",password});
  const login=await request("auth/login",undefined,{username:"reader",password});assert.equal(login.code,200);
  const reader={cookie:login.cookie,csrf:login.data.csrfToken};
  const route="me/work-principles", write=(c:Client,p:string,d:any)=>request(route+p,c,d),get=(c:Client,p="")=>request(route+p,c);
  assert.equal((await request(route+"/team")).code,401);
  assert.equal((await write({...owner,csrf:""},"/publish",{})).code,403);
  assert.equal((await get(owner)).data.publication.canPublish,true);assert.equal((await get(reader)).data.publication.canPublish,false);
  const items=[{id:"work",title:"有效",content:"old-version-canary",enabled:true},{id:"secret",title:"停用",content:"private-disabled-canary",enabled:false}];
  assert.equal((await write(owner,"",{items,expectedRevision:0})).code,200);
  items[0]!.content="current body";assert.equal((await write(owner,"",{items,expectedRevision:1})).data.revision,2);
  const pub=await write(owner,"/publish",{expectedRevision:2,expectedRelease:null,expectedPublicationGeneration:0,rules:[{content:"client-injection"}]});assert.equal(pub.code,200);
  const id=pub.data.current.id;assert.equal((await write(reader,"/publish",{expectedRevision:0,expectedRelease:null,expectedPublicationGeneration:0})).code,403);
  const listing=await get(reader,"/team");assert.equal(listing.code,200);assert.equal(listing.data.releases.length,1);assert.equal(listing.cache,"no-store");
  const pack=await get(reader,"/team/"+id);assert.deepEqual(pack.data.rules,[{title:"有效",content:"current body"}]);
  assert.doesNotMatch(JSON.stringify(pack.data),/old-version-canary|private-disabled-canary|client-injection/);
  assert.equal((await get(reader,"/history/work?ownerId="+setup.data.user.id)).code,404);
  const imported=await write(reader,"/import",{releaseId:id,expectedRevision:0,ownerId:setup.data.user.id});
  assert.equal(imported.code,200);assert.equal(imported.data.imported,1);
  const toId=imported.data.items[0].id;
  assert.deepEqual((await get(reader,"/history/"+toId)).data.versions,[{number:1,title:"有效",content:"current body"}]);
  assert.equal((await write(owner,"/select",{id:"work",number:1,expectedRevision:2})).data.items[0].content,"old-version-canary");
  assert.equal((await get(reader,"/team/"+id)).data.rules[0].content,"current body");
  assert.equal((await write(owner,"/withdraw",{expectedRevision:3,expectedRelease:id,expectedPublicationGeneration:1})).code,200);
  assert.equal((await get(reader,"/team/"+id)).code,404);assert.equal((await get(reader)).data.items[0].content,"current body");
  // A/B tabs share a saved document but have independently loaded publication previews.
  const beforeABA=(await get(owner)).data;
  const abaOld={expectedRevision:beforeABA.revision,expectedRelease:null,expectedPublicationGeneration:beforeABA.publication.generation};
  const ownerBLogin=await request("auth/login",undefined,{username:"owner",password}); assert.equal(ownerBLogin.code,200);
  const ownerB={cookie:ownerBLogin.cookie,csrf:ownerBLogin.data.csrfToken};
  const bRelease=await write(ownerB,"/publish",abaOld);assert.equal(bRelease.code,200);
  const bId=bRelease.data.current.id;
  assert.equal((await write(ownerB,"/withdraw",{...abaOld,expectedRelease:bId,expectedPublicationGeneration:bRelease.data.generation})).code,200);
  assert.equal((await get(reader,"/team")).data.releases.length,0);
  assert.equal((await get(owner)).data.publication.generation,abaOld.expectedPublicationGeneration+2);
  assert.equal((await write(owner,"/publish",abaOld)).code,409,"stale tab must not republish after publish then withdrawal");
  assert.equal((await get(reader,"/team")).data.releases.length,0);
  assert.equal((await get(reader,"/team/"+bId)).code,404);
  const state=(await get(owner)).data;
  assert.equal((await write(owner,"/publish",{expectedRevision:state.revision,expectedRelease:null})).code,409);
  assert.equal((await get(reader,"/team")).data.releases.length,0);
  // Only the selected V1 (not previously published V2) + the second active item enter each new snapshot.
  // A real stale teammate listing must be harmless if the publisher's withdrawal wins first.
  const secondRule={id:"other",title:"另一项",content:"second active",enabled:true};
  const changed=await write(owner,"",{items:[...state.items,secondRule],expectedRevision:state.revision});
  assert.equal(changed.code,200);
  const release=async()=>{
    const current=(await get(owner)).data;
    const p=await write(owner,"/publish",{expectedRevision:current.revision,expectedRelease:null,expectedPublicationGeneration:current.publication.generation});
    assert.equal(p.code,200);return p.data;
  };
  const withdraw=(release:{current:{id:string};generation:number})=>write(owner,"/withdraw",{expectedRevision:changed.data.revision,expectedRelease:release.current.id,expectedPublicationGeneration:release.generation});
  const oldReader=(await get(reader)).data;
  const staleListing=await release();const staleId=staleListing.current.id;
  assert.equal((await get(reader,"/team")).data.releases[0].id,staleId);
  const selected=(await get(reader,"/team/"+staleId)).data;
  assert.deepEqual(selected.rules,[{title:"有效",content:"old-version-canary"},{title:"另一项",content:"second active"}]);
  assert(!("generation" in selected));
  assert.equal((await withdraw(staleListing)).code,200);
  assert.equal((await write(reader,"/import",{releaseId:staleId,expectedRevision:oldReader.revision})).code,404);
  assert.deepEqual((await get(reader)).data.items,oldReader.items);
  // Import wins first: no subsequent withdrawal can modify the recipient's independent frozen copy.
  const freshListing=await release(),freshId=freshListing.current.id;
  const copied=await write(reader,"/import",{releaseId:freshId,expectedRevision:oldReader.revision});
  assert.equal(copied.code,200);assert.equal(copied.data.imported,2);
  assert.equal((await withdraw(freshListing)).code,200);
  assert.equal((await get(reader,"/team/"+freshId)).code,404);
  assert.deepEqual((await get(reader)).data.items,copied.data.items);
  for (const item of copied.data.items.slice(1))
    assert.deepEqual((await get(reader,"/history/"+item.id)).data.versions,[{number:1,title:item.title,content:item.content}]);
  // And simultaneous requests serialize to precisely one of those outcomes, never a mixed pack.
  await app.auth.add({username:"racer",role:"viewer",password});
  const loginRace=await request("auth/login",undefined,{username:"racer",password});
  const racer={cookie:loginRace.cookie,csrf:loginRace.data.csrfToken};
  const raceListing=await release(),raceId=raceListing.current.id;
  const [raceImport,raceWithdraw]=await Promise.all([write(racer,"/import",{releaseId:raceId,expectedRevision:0}),withdraw(raceListing)]);
  assert.equal(raceWithdraw.code,200);assert([200,404].includes(raceImport.code));
  const raceItems=(await get(racer)).data.items;
  assert.deepEqual(raceItems.map((r:any)=>({title:r.title,content:r.content})),raceImport.code===200?selected.rules:[]);
  assert.equal((await get(racer,"/team/"+raceId)).code,404);
  assert.equal((await get(racer,"/team")).data.releases.length,0);
  if(process.env.VEGA_TEST_CHROME==="1") {
    const api=toNodeListener(createApp().use(gate).use("/api",router));
    const vite=await createVite({root:process.cwd(),configFile:false,logLevel:"error",plugins:[{name:"fixture-api",configureServer(dev){
      dev.middlewares.use((req,res,next)=>{
        if(req.url?.startsWith("/api/")){void api(req,res);return;}
        if(req.url==="/fixture" || req.url==="/fixture?second=1"){res.setHeader("content-type","text/html");res.end('<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="app" style="padding:12px"></div><pre id="result">pending</pre><script type="module" src="/tests/principle-publication.browser-fixture.js"></script>');return;}
        next();
      });
    }},vue()],server:{host:"127.0.0.1",port:0,watch:null}});
    try{
      await vite.listen();const a=vite.httpServer!.address();assert(a && typeof a!=="string");const url="http://127.0.0.1:"+a.port;
      process.env.VEGA_PUBLIC_URL=url;
      for(const width of [320,1280]){
        const w=await app.auth.add({username:"writer-"+width,role:"operator",password});await app.auth.add({username:"reader-"+width,role:"viewer",password});
        const r={id:"work",title:"报告规范",enabled:true,content:"approved-active-"+width};
        await savePrincipleItems(app.store,w.id,[r]);await savePrincipleItems(app.store,w.id,[{...r,content:"old-private-"+width}]);
        assert.equal(await browserFixtureResult(process.env.VEGA_CHROME_PATH||"google-chrome",url+"/fixture",join(dir,"chrome-"+width),{width,height:900,touch:width===320,timeoutMs:45000,allowPopups:true}),"PASS",width+"px");
      }
    }finally{await vite.close();process.env.VEGA_PUBLIC_URL=origin;}
  }
});
