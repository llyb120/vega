import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,writeFile,rm} from "node:fs/promises";
import {join,resolve} from "node:path";
import type {AddressInfo} from "node:net";
import {createApp,toNodeListener} from "h3";
import {createServer} from "vite";
import vue from "@vitejs/plugin-vue";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {ensureTaskRequirementSet} from "../server/core/task-requirements";
import {readHostProofSummary,saveDeliveryVersion} from "../server/core/delivery-versions";
import {projectHostReportCitations,validHostProofSummary} from "../server/core/host-proof";
import {reportReadingModel,readingView} from "../web/src/report-reading.js";
import {frozenVersionDocument} from "../web/src/version-export.js";
import {buildResultHtmlDocument} from "../web/src/html-preview.js";
import {browserFixtureResult} from "./browser-fixture-result";

const call=(id:string,name:string,args:Record<string,unknown>)=>({role:"assistant" as const,text:"",calls:[{id,name,arguments:args}]});
test("registered report extra citations keep fixed coverage, exact raw access and selected-version HTML", {timeout:150000}, async t=>{
 const root=process.cwd();await mkdir(join(root,".tmp"),{recursive:true});
 const dir=await mkdtemp(join(root,".tmp","registered-report-"));
 const listener=toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler));
 const server=await createServer({configFile:false,root,logLevel:"error",plugins:[vue(),{
  name:"real-report-api",configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url?.startsWith("/api/")){listener(req,res);return;}next()})}
 }],server:{host:"127.0.0.1",port:0,watch:null,fs:{allow:[root,join(root,"..")]}}});
 let shutdown:(()=>Promise<void>)|undefined, previous:Map<string,string|undefined>|undefined;
 t.after(async()=>{await server.close();await shutdown?.();if(previous)for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5});});
 await server.listen();const origin="http://127.0.0.1:"+(server.httpServer!.address() as AddressInfo).port;
 const setupToken="fixture-registered-report",password="synthetic-report-example-password";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("","");const {store,engine}=instance;engine.employee.closed=true;
 shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object)=>{
  const res=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)}),data=await res.json() as any;
  assert.equal(res.status,200,JSON.stringify(data));
  if(path.startsWith("/auth/"))headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};return data;
 };
 const get=async(path:string,status=200)=>{const res=await fetch(origin+"/api"+path,{headers});const data=await res.json() as any;assert.equal(res.status,status,JSON.stringify(data).slice(0,300));return data;};
 const {user:owner}=await post("/auth/setup",{setupToken,username:"report-owner",password}), ownerHeaders=headers;
 const viewer=await instance.auth.add({username:"report-viewer",role:"viewer",password});
 await store.put("config",{model:"p/main",scenes:{lightweight:["p/main"],planner:["p/main"],verifier:["p/main"],computer:["p/main"],audit:["p/forbidden"]},
   provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{modalities:{input:["text","image"]},limit:{context:128000,output:8192}},forbidden:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
 const a=await post("/employees",{name:"固定范围报告",cwd:dir}),b=await post("/employees",{name:"不相关的另一个BOT",cwd:dir});
 const employee=await engine.employee.for(a.id),other=await engine.employee.for(b.id);
 await post("/employees/"+a.id+"/sharing",{userId:viewer.id,access:"read"});
 for(const emp of [employee,other]){await emp.updateProfile(p=>{p.deliveryReviewEnabled=false;p.experimentalCausalChain=true;});await emp.chat(owner.id);}
 const run=async(emp:typeof employee,id:string)=>{await emp.update(s=>{emp.task(s,id).status="running";});const current=emp.task(await emp.state(),id);emp.busy.set(id,{computer:false,session:""});await emp.run(current);return emp.task(await emp.state(),id);};
 const add=async(emp:typeof employee,text:string)=>(await emp.execute("",{action:"add",kind:"todo",text,cwd:dir,workKind:"general"},undefined,undefined,[],undefined,{origin:"ui",actorId:owner.id,auditSource:"ui_control"})).value.id as string;
 const path=join(dir,"source.txt"), foreignPath=join(dir,"foreign.txt");
 const quotes=["基础套餐价格为 8 元/月。","日配额为 4 次。","邮件通知：支持。","发票：结算完成后生成。","坏引用：原文不存在。","重复一：额外条件。","重复二：额外条件。","重复结论：原文有记录。","命名错误：原文有记录。"];
 const claims=[...quotes];claims[3]="发票在结算完成后生成。";
 const foreignQuote="外部事项独立确认。";
 const noSource="高峰每次等待时间为十分钟。",notConfirmed="移动端同样支持离线开票。";
 const expectedGaps=[
  [claims[4],"unmatched"],[foreignQuote,"unmatched"],["不存在的回执。","unmatched"],
  [claims[5],"ambiguous"],[claims[6],"ambiguous"],[claims[7],"ambiguous"],
  [noSource,"no_source"],[notConfirmed,"not_confirmed"]
 ];
 await writeFile(path,quotes.join("\n"));await writeFile(foreignPath,foreignQuote);
 const foreignId=await add(other,"读取外部事项记录");let foreignTurns=0;
 engine.providers.chat=async()=>++foreignTurns===1?call("other-read","read",{path:foreignPath}):call("other-done","task_complete",{summary:foreignQuote,evidence:"读取独立原文",deliverableRefs:[]});
 const unrelated=await run(other,foreignId);assert.equal(unrelated.status,"done");assert.equal(foreignTurns,2);
 const foreignRow=(await store.messages(unrelated.workSession!)).find(m=>m.role==="tool"&&m.name==="read")!;
 const id=await add(employee,"请调查以下2项：\n1. 基础套餐价格\n2. 日配额");
 let turns=0;
 engine.providers.chat=async(model,_sys,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
  assert.notEqual(model.selection,"p/forbidden");assert(!/audit:|delivery-(?:review|preview)/.test(scene||""));
  if(++turns===1)return call("read-source","read",{path});
  assert.equal(turns,2);
  const job=(await employee.findTask(id))!,session=await store.session(job.workSession!),set=await ensureTaskRequirementSet(store,session,job);
  assert.equal(set?.items.length,2);
  const read=(await store.messages(session.id)).find(m=>m.role==="tool"&&m.name==="read")!,ref="main#"+read.seq;
  const entries=[
    ...set!.items.map((r,i)=>({id:r.id,claim:claims[i],ref,evidence:quotes[i]})),
    ...["mail","invoice"].map((r,i)=>({id:"report:"+r,claim:claims[i+2],ref,evidence:quotes[i+2]})),
    {id:"unknown-legacy",claim:"旧未知编号。",ref,evidence:quotes[2]},
    {id:"R-typo",claim:"错误需求编号。",ref,evidence:quotes[2]},
    {id:"report:bad-quote",claim:claims[4],ref,evidence:"这段文字没有读到"},
    {id:"report:foreign",claim:foreignQuote,ref:unrelated.workSession+"#"+foreignRow.seq,evidence:foreignQuote},
    {id:"report:missing",claim:"不存在的回执。",ref:"main#999999",evidence:quotes[2]},
    {id:"report:registration",requirementQuote:"基础套餐价格",claim:"错误需求关联。",ref,evidence:quotes[2]},
    {id:"report:duplicate",claim:claims[5],ref,evidence:quotes[5]},
    {id:"report:duplicate",claim:claims[6],ref,evidence:quotes[6]},
    {id:"report:duplicate-a",claim:claims[7],ref,evidence:quotes[7]},
    {id:"report:duplicate-b",claim:claims[7],ref,evidence:quotes[7]},
    {id:"report:bad/id",claim:claims[8],ref,evidence:quotes[8]},
    {id:"report:no-source",claim:noSource},
    {id:"report:unconfirmed",claim:notConfirmed,ref,evidence:quotes[2],outcome:"unconfirmed"},
    {id:"report:not-published",claim:"PRIVATE_UNPUBLISHED_ASSERTION_MARKER"}

  ];
  const body=[...new Set(entries.filter(x=>x.id!=="report:not-published").map(x=>x.claim))].join("\n\n");
  return {...call("done","task_complete",{summary:"套餐核对报告",reportBody:body,evidence:"读取原始方案说明",coverage:entries}),model:model.selection};
 };
 const done=await run(employee,id);assert.equal(done.status,"done",done.waiting||done.result);assert.equal(turns,2);
 const rows=await store.messages(done.workSession!);assert.equal(rows.filter(m=>m.role==="tool"&&m.name==="read").length,1);
 const v=done.deliveryVersions!.at(-1)!,versionPath="/employees/"+a.id+"/tasks/"+id+"/delivery-versions/"+v.id;
 const detail=await get(versionPath), acceptance=detail.hostAcceptance,citations=detail.hostReportCitations||[];
 assert.equal(acceptance.requiredCount,2);assert.equal(acceptance.coverage.denominator,2);assert.equal(acceptance.coverage.sourceAssociationCount,2);
 assert.deepEqual(citations.map((c:any)=>[c.text,c.citationState]),claims.slice(2,4).map(text=>[text,"native_observation"]));
 const facts=acceptance.facts.filter((f:any)=>f.requirementId),claimMap=new Map((detail.hostRequirementClaims||[]).map((c:any)=>[c.factId,c.text]));
 assert.deepEqual(facts.map((f:any)=>claimMap.get(f.id)),claims.slice(0,2));
 assert(citations.every((c:any)=>c.supplementary===true&&acceptance.facts.some((f:any)=>f.proofRef===c.proofRef)));
 assert.equal(citations[1].evidenceText,undefined,"raw-only quote is not the authored publication");
 const proofPath=(r:string)=>versionPath+"/proof?ref="+r;
 for(let i=0;i<2;i++){
   const c=citations[i], page=await get(proofPath(c.proofRef));
   assert.equal(page.reportCitationExcerpts?.find((x:any)=>x.claimId===c.claimId)?.text,quotes[i+2]);
 }
 await get("/employees/"+b.id+"/tasks/"+foreignId+"/delivery-versions/"+unrelated.deliveryVersions!.at(-1)!.id+"/proof?ref="+citations[0].proofRef,404);
 const model=reportReadingModel(detail,v.id),view=readingView(model,detail.text);
 assert.deepEqual(view?.sources.map((s:any)=>s.text),claims.slice(0,4));
 const html=buildResultHtmlDocument(frozenVersionDocument(detail,v));
 for(let i=1;i<=4;i++)assert(html.includes('id="vega-ref-'+i+'"'));
 assert(!html.includes(citations[0].proofRef)&&!html.includes("/proof?")&&!html.includes(quotes[3]));
 assert.equal(reportReadingModel({...detail,text:detail.text.replace(claims[2],"不同文字。")},v.id)?.items.some((x:any)=>x.text===claims[2])??false,false);
 const proof=await readHostProofSummary(store,a.id,done,v.id,owner.id);
 assert(proof&&validHostProofSummary(proof));
 assert.equal(projectHostReportCitations(proof,detail.body+"不同正文",detail.text),undefined);
 const altered=structuredClone(proof);delete altered.reportCitations![0].supplementary;
 assert(!validHostProofSummary(altered),"marker must be part of the original proof signature");
 // A separately frozen later archival version has no new provenance. It
 // must neither inherit the preceding version's evidence nor overwrite it.
 let newerId="";
 await employee.updateTask(id,async task=>{
   const newer=await saveDeliveryVersion(store,a.id,task,"后续未绑定证据的存档正文。","final",undefined,"后续未绑定证据的存档正文。");
   assert(newer?.created);newerId=newer.version.id;
 });
 const newerPath="/employees/"+a.id+"/tasks/"+id+"/delivery-versions/"+newerId;
 const newer=await get(newerPath);assert.equal(newer.hostReportCitations,undefined);
 await get(newerPath+"/proof?ref="+citations[0].proofRef,404);
 assert.deepEqual((await get(versionPath)).hostReportCitations,citations);
 headers={Origin:origin,"Content-Type":"application/json"};await post("/auth/login",{username:"report-viewer",password});
 await get(proofPath(citations[0].proofRef),404);
 headers=ownerHeaders;
 console.log("real H3/SQLite: task model rounds="+turns+", receipts=1, coverage="+acceptance.coverage.denominator+", native associations="+acceptance.coverage.sourceAssociationCount+", additional exact citations="+citations.length);
 if(process.env.VEGA_TEST_CHROME==="1"){
  await writeFile(join(dir,"index.html"),'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:12px;background:#f7f8fa}#fixture{max-width:900px;margin:auto}#result{display:none}</style><div id="fixture"></div><div id="acceptance"></div><pre id="result">pending</pre><script type="module" src="./scenario.js"></script></html>');
  await writeFile(join(dir,"scenario.js"),`
  import {createApp,h,nextTick,vaporInteropPlugin} from 'vue';
  import ReportReading from '/web/src/ReportReading.vue';
  import HostAcceptancePanel from '/web/src/HostAcceptancePanel.vue';
  import '/web/src/style.css';
  const path=${JSON.stringify(versionPath)}, props={employeeId:${JSON.stringify(a.id)},taskId:${JSON.stringify(id)},versionId:${JSON.stringify(v.id)}};
  const check=(v,m)=>{if(!v)throw Error(m)}, wait=async(test)=>{const end=Date.now()+8000;while(!test()&&Date.now()<end){await new Promise(r=>setTimeout(r,25));await nextTick()}check(test(),'timeout')};
  const gets=[];const api=async(p,m,_b,o)=>{check(m==='GET','no writes');gets.push(p);const res=await fetch('/api'+p,{signal:o?.signal});if(!res.ok)throw Error('denied');return res.json()};
  (async()=>{const r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'report-owner',password:${JSON.stringify(password)}})});check(r.ok,'login');
   const d=await api(path,'GET'), reader=createApp({render:()=>h(ReportReading,{text:d.text,detail:d,api,...props})});
   reader.use(vaporInteropPlugin);reader.mount('#fixture');
   const panel=createApp({render:()=>h(HostAcceptancePanel,{acceptance:d.hostAcceptance,versionDetail:true,requirementSources:d.hostRequirementSources,requirementClaims:d.hostRequirementClaims,requirementAssertions:d.hostRequirementAssertions,reportCitations:d.hostReportCitations,reportCitationGaps:d.hostReportCitationGaps,api,...props})});
   panel.use(vaporInteropPlugin);panel.mount('#acceptance');
   const marks=()=>[...document.querySelectorAll('.report-reading button[data-report-note]')];
   await wait(()=>marks().length>=4);
   check(marks().length===4,'extra or missing references');check(gets.length===1,'unasked raw evidence');
   const expected=${JSON.stringify(claims.slice(0,4))};for(const[i,b]of marks().entries())check(b.parentElement.textContent.includes(expected[i])&&b.textContent==='['+(i+1)+']','wrong statement association');
   check(document.querySelector('#acceptance').innerText.includes('不计入已登记'),'supplementary scope not clear');
   const gaps=document.querySelector('#fixture .report-source-gaps'),panelGaps=document.querySelector('#acceptance .report-source-gaps');
   check(gaps&&panelGaps,'missing explicit unresolved report statements');
   check(!gaps.open&&!panelGaps.open,'auxiliary details should be collapsed by default');
   check(gaps.querySelector('summary').textContent.includes('8')&&gaps.querySelector('summary').textContent.includes('未找到可追溯依据'),'unresolved count not visible');
   gaps.querySelector('summary').click();await nextTick();check(gaps.open,'unresolved list does not open');
   const gapExpected=${JSON.stringify(expectedGaps.map(([text])=>text))};
   const gapRows=[...gaps.querySelectorAll('li')];
   check(gapRows.length===gapExpected.length&&gapExpected.every((text,i)=>gapRows[i].innerText.includes(text)),'unresolved exact report statements omitted or misbound');
   check(!gaps.innerText.includes('PRIVATE_UNPUBLISHED_ASSERTION_MARKER')&&!gaps.innerText.includes('错误需求关联')&&!gaps.innerText.includes('命名错误'),'unpublished or invalid namespace shown');
   check(gets.length===1,'unrequested evidence read for unresolved statement');

   marks()[3].click();await wait(()=>document.querySelector('.report-reading dialog blockquote'));
   check(document.querySelector('.report-reading dialog blockquote').textContent===${JSON.stringify(quotes[3])},'wrong original quote');
   check(document.body.scrollWidth<=innerWidth+1,'horizontal overflow');
   check(gets.length===2&&gets[1].startsWith(path+'/proof?'),'wrong version read');
   document.querySelector('.reading-close').click();await nextTick();
   if(location.search.includes('gaps=1'))gaps.scrollIntoView({block:'start'});
   document.querySelector('#result').textContent='PASS';
  })().catch(e=>document.querySelector('#result').textContent=String(e.stack||e));`);
  const base=origin+"/"+dir.slice(root.length+1)+"/index.html";
  const shots=process.env.VEGA_REPORT_EXTRA_SHOTS;
  if(shots)await mkdir(shots,{recursive:true});
  for(const w of [390,1280]){
   const result=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",base+(shots?"?gaps=1":""),join(dir,"chrome-"+w),{width:w,height:844,timeoutMs:25000,...(shots&&{screenshot:resolve(shots,w+"-report.png")})});
   assert.equal(result,"PASS",w+"px");
  }
 }
 // Only explicitly submitted namespaced declarations located in the exact
 // immutable report can appear; missing/foreign/raw metadata never grants proof.
 const reportGaps=detail.hostReportCitationGaps||[];
 assert.deepEqual(reportGaps.map((c:any)=>[c.text,c.reason]),expectedGaps);
 assert(reportGaps.every((c:any)=>!c.proofRef&&!c.evidenceText&&!c.ref));
 assert.deepEqual(view?.unverified?.map((c:any)=>[c.text,c.reason]),expectedGaps);
 const unresolvedSection=html.match(/<details[^>]*aria-label="未找到可追溯依据"[^>]*>[\s\S]*?<\/details>/)?.[0];
 assert(unresolvedSection,"static export missing preserved unresolved conclusions");
 for(const [text] of expectedGaps)assert(unresolvedSection.includes(text));
 assert(!unresolvedSection.includes("PRIVATE_UNPUBLISHED_ASSERTION_MARKER")&&!unresolvedSection.includes("main#")&&!unresolvedSection.includes(unrelated.workSession!));
 assert.equal(newer.hostReportCitationGaps,undefined);
 assert.deepEqual((await get(versionPath)).hostReportCitationGaps,reportGaps);
 const {projectHostReportCitationGaps}=await import("../server/core/host-proof");
 assert.equal(projectHostReportCitationGaps(proof,detail.body+"不同正文",detail.text),undefined);
 const bad=structuredClone(proof);bad.reportCitationGaps![0].reason="no_source";
 assert(!validHostProofSummary(bad),"unresolved scope/reason must be frozen in the same exact version signature");
 // Independent ordinary report, no registered denominator and no raw
 // evidence. Only explicit namespaced complete authored statements appear.
 const ordinaryId=await add(employee,"帮我整理一些一般说明");
 const ordinaryClaim="备用线路可在十分钟内恢复。",ordinaryLegacy="旧自由编号没有出处。",ordinaryText=[ordinaryClaim,"普通说明仅供参考。",ordinaryLegacy].join("\n\n");
 let ordinaryTurns=0;
 engine.providers.chat=async()=>{ordinaryTurns++;return call("ordinary-done","task_complete",{summary:ordinaryText,evidence:"尚无可确认的实际记录。",deliverableRefs:[],
  coverage:[{id:"report:recovery",claim:ordinaryClaim},{id:"legacy-free",claim:ordinaryLegacy}]})};
 const ordinary=await run(employee,ordinaryId);assert.equal(ordinary.status,"done");assert.equal(ordinaryTurns,1);
 const ordinaryVersion=ordinary.deliveryVersions!.at(-1)!;
 const ordinaryDetail=await get("/employees/"+a.id+"/tasks/"+ordinaryId+"/delivery-versions/"+ordinaryVersion.id);
 assert.equal(ordinaryDetail.hostAcceptance.scope,"unknown");assert.equal(ordinaryDetail.hostAcceptance.coverage.denominator,null);assert.equal(ordinaryDetail.hostReportCitations,undefined);
 assert.deepEqual(ordinaryDetail.hostReportCitationGaps?.map((g:any)=>[g.text,g.reason]),[[ordinaryClaim,"no_source"]]);
 const ordinaryHtml=buildResultHtmlDocument(frozenVersionDocument(ordinaryDetail,ordinaryVersion));
 assert(ordinaryHtml.includes('aria-label="未找到可追溯依据"')&&!ordinaryHtml.includes('id="vega-ref-'));
});
