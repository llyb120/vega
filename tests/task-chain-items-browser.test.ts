import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { browserFixtureResult } from "./browser-fixture-result";

// Actual task-detail routing via the Tasks tab, not a recreated standalone card.
const fixture = String.raw`
import { createApp,h,nextTick,ref,vaporInteropPlugin } from "vue";
import EmployeeTasks from "../web/src/EmployeeTasks.vue";
import WorkPanel from "../web/src/WorkPanel.vue";
import "../web/src/style.css";
const result=document.querySelector("#result");
const modes=new URLSearchParams(location.search), mode=modes.get("mode")||"test";
const check=(value,message)=>{if(!value)throw Error(message)};
const now=1798320000000;
const make=(id,status,chainSeq,title,more={})=>({id,status,chainId:"platforms",chainTitle:"核验 AI 平台套餐与模型额度",chainSeq,title,text:"逐项核实当前官网的模型、套餐与限制。",createdAt:now+chainSeq*60000,workSession:"work-"+id,...more});
const tasks=ref([
  make("root","done",1,"首次核查套餐和定价",{summary:"官网确认基础套餐按月付费；年付折扣另列。",finishedAt:now+720000}),
  make("old-fail","failed",2,"核查模型目录旧接口",{parentId:"root",edgeKind:"fork",finishedAt:now+800000}),
  make("stopped","stopped",3,"验证旧版价格页",{parentId:"root",edgeKind:"follow_up",finishedAt:now+920000}),
  make("old-partial","done",4,"补充模型限额",{parentId:"root",edgeKind:"follow_up",deliveryQuality:"partial",summary:"已确认两档额度，周限额未公开。",finishedAt:now+1000000}),
  ...Array.from({length:18},(_,i)=>make("deep-"+(i+1),"done",i+5,"第 "+(i+1)+" 项历史核查",{parentId:i?"deep-"+i:"root",edgeKind:"follow_up"})),
  make("queued","queued",23,"整理官方模型列表",{parentId:"root",edgeKind:"subtask",queueReason:"等待其他公开数据返回"}),
  make("deferred","deferred",24,"补查更新公告",{parentId:"root",edgeKind:"fork"}),
  make("queued2","queued",25,"补查套餐试用条款",{parentId:"private-missing-parent",edgeKind:"follow_up"}),
  make("verify","approval",26,"确认是否需要比较企业套餐",{parentId:"root",edgeKind:"fork",approval:"需确认企业档是否在本次范围。"}),
  make("ask","waiting",27,"核对应计费口径",{parentId:"root",edgeKind:"follow_up",waiting:"是否包含缓存读取费用？"}),
  make("current","running",28,"调查 OpenDesign 官方套餐与 Kimi 模型额度",{parentId:"stopped",businessParentId:"old-partial",edgeKind:"retry",retryOf:"stopped",branchLabel:"官方实测补充",progress:[{text:"已取得官方模型目录，正在核对各套餐消耗。"}],summary:"这段旧总结不应被当成本轮结论。"}),
  make("long","queued",29,"再核查 "+"ModelReasoningVariantSuperLongIdentifier".repeat(8),{parentId:"deep-18",edgeKind:"follow_up",branchLabel:"long-".repeat(40)}),
]);
const selected=ref("current"), readonly=ref(false), controls=[], activeSet=["running"], attentionSet=["waiting","approval"], waitingSet=["queued","deferred"];
function mount(work=false){
 const app=createApp({render:()=>h(work?WorkPanel:EmployeeTasks,{
   running:tasks.value.filter(t=>activeSet.includes(t.status)),attention:tasks.value.filter(t=>attentionSet.includes(t.status)),waiting:tasks.value.filter(t=>waitingSet.includes(t.status)),history:tasks.value.filter(t=>![...activeSet,...attentionSet,...waitingSet].includes(t.status)),
   focus:selected.value,filter:"active",readonly:readonly.value,act:(...args)=>{controls.push(args);return true},onSelect:id=>selected.value=id,employeeId:"synthetic-bot",
 })});
 app.use(vaporInteropPlugin).mount("#app");return app;
}
const turn=async()=>{await nextTick();await new Promise(r=>setTimeout(r,40));await nextTick()};
const card=()=>document.querySelector(".task-detail .chain-panel");
const visibleRows=()=>[...card().querySelectorAll("button[data-chain-task-id]")];
const rids=()=>visibleRows().map(el=>el.dataset.chainTaskId);
const bounds=e=>e.getBoundingClientRect(), within=(el,host)=>bounds(el).left>=bounds(host).left-1&&bounds(el).right<=bounds(host).right+1;
const article=()=>document.querySelector(".task-detail");
const pane=()=>article()?.parentElement;
const btn=(selector)=>{const el=card().querySelector(selector);check(el,"missing control "+selector);return el};
async function click(selector){const el=btn(selector);el.scrollIntoView({block:"center"});await turn();const r=bounds(el), target=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);check(el.contains(target),"control not reachable: "+selector);target.dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true}));await turn()}
function geometry(){
 const panel=card(), rows=visibleRows();
 check(panel.scrollWidth<=panel.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth+1,"chain panel overflows page");
 check(rows.every(el=>within(el,panel)&&el.scrollWidth<=el.clientWidth+1&&bounds(el).height>=40&&el.querySelector(".title").scrollWidth<=el.querySelector(".title").clientWidth+1),"a list row is clipped or horizontally oversized");
 return {width:innerWidth,cardWidth:Math.round(bounds(panel).width),height:Math.round(bounds(panel).height),rows:rows.length};
}
(async()=>{
 if(mode==="dark")document.documentElement.dataset.theme="ink-dark";
 const app=mount();await turn();check(article()?.dataset.taskId==="current"&&card(),"actual Tasks entry did not open chain");
 if(mode!=="test") {
   // The before screenshot intentionally captures the unchanged baseline.
   if(mode==="history"&&card().querySelector(".timeline-toggle")){btn(".timeline-toggle").click();await turn()}
   const target=mode==="history"?card().querySelector('[data-chain-task-id="old-partial"]'):card();(target||card()).scrollIntoView({block:"start"});await turn();pane().scrollTop=Math.max(0,pane().scrollTop-52);await turn();result.textContent="PASS";return;
 }
 check(rids()[0]==="current"&&btn('[data-chain-task-id="current"]').getAttribute("aria-current")==="true","current task must be first and marked as current");
 check(btn('[data-chain-task-id="current"]').textContent.includes("正在核对各套餐消耗")&&!card().textContent.includes("这段旧总结"),"current row must show real progress, not stale summary");
 check(rids().includes("ask")&&rids().includes("verify"),"attention tasks hidden by less urgent tasks");
 check(btn(".timeline-toggle").getAttribute("aria-expanded")==="false"&&!rids().includes("root")&&!rids().includes("deep-18"),"older records must start collapsed");
 check(!card().textContent.includes("private-missing-parent")&&!document.querySelector(".chain-indent,.chain-edge,.branch-join,.relation-toggle,.chain-relations")&&!card().textContent.includes("分支"),"technical branch decoration or inaccessible identifiers exposed");
 const initial=geometry();check(initial.rows===3&&initial.height<440,"default activity card too long or loses active work: "+JSON.stringify(initial));
 function chronological(){const values=visibleRows().map(el=>Date.parse(el.querySelector("time")?.dateTime||""));check(values.every((v,i)=>i===0||!Number.isFinite(v)||!Number.isFinite(values[i-1])||values[i-1]>=v),"rows are not one chronological timeline");}
 chronological();
 await click(".timeline-toggle");check(rids().includes("long")&&rids().includes("queued2")&&rids().length===tasks.value.length,"expanded timeline lost a task");geometry();chronological();
 await click(".timeline-toggle");check(rids().length===3,"collapse other records failed");
 tasks.value.push(make("parallel-running","running",30,"并行核验独立官网",{parentId:"root",edgeKind:"fork"}));await turn();
 check(rids().includes("ask")&&rids().includes("verify")&&!rids().includes("parallel-running"),"a concurrent running task displaced an actionable request while current is running");
 check(btn(".timeline-toggle").textContent.includes("未结束"),"additional live tasks are not counted in the collapsed list");
 await click(".timeline-toggle");check(rids().includes("parallel-running")&&rids().length===tasks.value.length,"parallel running work was lost from expanded timeline");chronological();
 await click(".timeline-toggle");tasks.value=tasks.value.filter(task=>task.id!=="parallel-running");await turn();
 await click(".timeline-toggle");check(rids().includes("root")&&rids().includes("deep-18")&&rids().includes("old-fail")&&rids().includes("stopped"),"expanded timeline lost prior tasks");
 check(btn('[data-chain-task-id="old-partial"]').textContent.includes("部分交付")&&btn('[data-chain-task-id="old-partial"]').textContent.includes("周限额未公开"),"stored partial result misrepresented");
 check(btn('[data-chain-task-id="root"]').textContent.includes("年付折扣另列")&&btn('[data-chain-task-id="root"]').textContent.includes("结束"),"saved result or actual end time missing");
 geometry();chronological();
 await click('[data-chain-task-id="root"]');check(article()?.dataset.taskId==="root"&&btn('[data-chain-task-id="root"]').getAttribute("aria-current")==="true","historical click didn't open exact prior task");
 await click('[data-chain-task-id="current"]');check(article()?.dataset.taskId==="current","return to ongoing task failed");
 await click(".timeline-toggle");await click('[data-chain-task-id="stopped"]');check(article()?.dataset.taskId==="stopped","old stopped task navigation opened wrong task");
 await click(".chain-rename-link");const form=card().querySelector("form");const input=form.querySelector("input");check(document.activeElement===input,"rename did not receive focus");
 input.value="统一调查任务";input.dispatchEvent(new Event("input",{bubbles:true}));await turn();form.querySelector('[type="submit"]').click();await turn();
 check(controls.length===1&&controls[0].includes("rename_chain")&&controls[0].includes("统一调查任务"),"rename lost exact original operation");
 readonly.value=true;await turn();check(!card().querySelector(".chain-rename-link"),"readonly member gained rename control");
 await click(".timeline-toggle");await click('[data-chain-task-id="root"]');check(article()?.dataset.taskId==="root"&&controls.length===1,"readonly navigation changed task");
 app.unmount();selected.value="current";readonly.value=false;const work=mount(true);await turn();check(article()?.dataset.taskId==="current"&&rids()[0]==="current","WorkPanel does not reuse the single chronological detail");geometry();
 await click(".timeline-toggle");await click('[data-chain-task-id="stopped"]');check(article()?.dataset.taskId==="stopped"&&controls.length===1,"WorkPanel history clicked wrong record");
 result.textContent=JSON.stringify({initial});work.unmount();
})().catch(error=>result.textContent=JSON.stringify({error:error.stack||String(error)}));
`;

test("related execution detail shows one chronology and preserves current, attention, history and exact navigation",{skip:process.env.VEGA_TEST_CHROME!=="1",timeout:180000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-chain-activity-"));
 const entry=resolve("tests/__task_chain_activity_fixture__.js");
 const assets=new Map<string,{body:string|Buffer;type:string}>();
 const server=createServer((req,res)=>{const data=assets.get(new URL(req.url||"/","http://127.0.0.1").pathname);res.writeHead(data?200:404,{"content-type":data?.type||"text/plain"});res.end(data?.body)});
 try{
  await build({configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":'"production"',__VEGA_BUILD_VERSION__:'"fixture"',__VEGA_BUILD_TIME__:'"fixture"'},plugins:[vue(),{name:"taskchain-activity",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?fixture:undefined}],build:{lib:{entry,name:"chainActivity",formats:["iife"],fileName:()=>"fixture.js",cssFileName:"fixture"},rollupOptions:{output:{inlineDynamicImports:true}},outDir:dir}});
  assets.set("/fixture.js",{body:await readFile(join(dir,"fixture.js")),type:"text/javascript"});
  assets.set("/fixture.css",{body:await readFile(join(dir,"fixture.css")),type:"text/css"});
  assets.set("/",{body:'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><main id="app" style="display:flex;flex-direction:column"></main><output id="result">pending</output><script src="/fixture.js"></script>',type:"text/html;charset=utf-8"});
  await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));const addr=server.address();assert(addr&&typeof addr!=="string");
  const shotDir=process.env.VEGA_CHAIN_SCREENSHOTS;
  if(shotDir)await mkdir(shotDir,{recursive:true});
  const bin=process.env.VEGA_CHROME_PATH||"chromium",base="http://127.0.0.1:"+addr.port+"/";
  // Optional local screenshots, supported by the shared screenshot helper on later baselines.
  if(shotDir){for(const [width,height,mode] of [[320,844,"overview"],[390,844,"overview"],[390,844,"dark"],[390,844,"history"],[844,390,"overview"],[1280,900,"overview"]] as const){
   const opts: {width:number;height:number;timeoutMs:number;screenshot:string}={width,height,timeoutMs:60000,screenshot:join(shotDir,width+"-"+mode+".png")};
   assert.equal(await browserFixtureResult(bin,base+"?mode="+mode,join(dir,"shot-"+width+"-"+mode),opts),"PASS");
  }}
  for(const [width,height] of [[320,844],[390,844],[844,390],[1280,900]]){
   const report=JSON.parse(await browserFixtureResult(bin,base,join(dir,"profile-"+width),{width,height,timeoutMs:60000}));
   assert.equal(report.error,undefined,JSON.stringify(report));t.diagnostic(JSON.stringify(report.initial));
  }
 }finally{if(server.listening)await new Promise<void>(r=>server.close(()=>r()));await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
});
