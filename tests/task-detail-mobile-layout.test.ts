import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";
import { browserFixtureResult } from "./browser-fixture-result";

// Mount the same task-list/detail entry used by the Bot's Tasks tab, with its
// real selected-task routing, scoped CSS, task-chain projection and footer.
const fixture = String.raw`
import { createApp, h, nextTick, ref, vaporInteropPlugin } from "vue";
import EmployeeTasks from "../web/src/EmployeeTasks.vue";
import WorkPanel from "../web/src/WorkPanel.vue";
import GroupTaskListPanel from "../web/src/GroupTaskListPanel.vue";
import "../web/src/style.css";

const result = document.querySelector("#result");
const check = (ok, label) => { if (!ok) throw Error(label); };
const now = 1798040000000;
const mixed = "重新调查模型目录（套餐/DeepSeek V4.1 Flash/Kimi Eco/额度）";
const unbroken = "ModelReasoningVariantSuperLongIdentifier".repeat(6);
const chainName = "统一任务需求与多版本核验 " + unbroken;
const basic = "核实官方模型目录与套餐额度。\n\n- 官网资料优先\n- 核对模型名称及各自倍率\n- 交付结论和限制。";
const wide = basic + "\n\n" + unbroken + "\n\n| " +
  Array.from({ length: 12 }, (_,i) => "字段" + i + "Model").join(" | ") + " |\n| " +
  Array.from({ length: 12 }, () => "---").join(" | ") + " |\n| " +
  Array.from({ length: 12 }, (_,i) => "样本" + i + "LongValue").join(" | ") + " |\n\n" +
  "\x60\x60\x60text\n" + unbroken + "\n\x60\x60\x60";
const make = (id, status, chainId, chainSeq, title, more={}) => ({
  id, status, chainId, chainSeq, title, chainTitle: chainName, text: basic,
  createdAt: now + chainSeq*10000, workSession: "work-"+id, ...more,
});
const root = make("root", "stopped", "branch", 1, "首次调查官网套餐/模型/Kimi Eco/额度");
const second = make("second", "done", "branch", 2, "补充核验原始材料 " + unbroken, {parentId:"root",edgeKind:"follow_up",branchLabel:"长分支标签 " + unbroken});
const active = make("active", "running", "branch", 3, mixed, {parentId:"root",edgeKind:"retry",retryOf:"root"});
const deep = [make("deep-0", "done", "deep", 1, "深层任务根")];
deep.push(make("other-branch", "done", "deep", 2, "独立支线", {parentId:"deep-0",edgeKind:"fork"}));
for (let i=1;i<=18;i++) deep.push(make("deep-"+i, i===18 ? "running" : "done", "deep", i+2,
  i===18 ? "最深节点 "+unbroken : "第 "+i+" 层后续任务",
  {parentId:"deep-"+(i-1),edgeKind:"follow_up",...(i===18 ? {branchLabel:"分支 "+unbroken,text:wide}: {})}));
const linear = [make("linear-1", "done", "linear", 1, "线性首版 " + unbroken),
  make("linear-2", "running", "linear", 2, "线性续作 " + unbroken,{parentId:"linear-1",edgeKind:"follow_up",text:wide})];
const all = [root,second,active,...deep,...linear];
const focus = ref("");
const inspected = [], quotes = [], controls=[];
const app = createApp({ render:()=> h(EmployeeTasks, {
  running: all.filter(t=>t.status==="running"),
  history: all.filter(t=>t.status!=="running"),
  attention: [], waiting: [], filter:"active", focus:focus.value,
  act: (id,action,payload)=>{controls.push([id, action, payload]); return true},
  onSelect: id=>{focus.value=id}, onInspect:id=>inspected.push(id), onQuoteTask:q=>quotes.push(q),
})});
app.use(vaporInteropPlugin);app.mount("#app");
const turn=async()=>{await nextTick();await new Promise(r=>setTimeout(r,30));await nextTick()};
const pane=()=>document.querySelector(".task-detail-pane,.panel-scroll.detail");
const article=()=>pane()?.querySelector(".task-detail");
const bounds=e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width,top:r.top,bottom:r.bottom,height:r.height}};
const within=(el,parent)=>{const a=bounds(el), b=bounds(parent);return a.left>=b.left-1&&a.right<=b.right+1};
const button=(scope,label)=>[...scope.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
const observations=[], listRows=[];
function observe(label){
  const p=pane(), a=article(), card=a.querySelector(".chain-panel");
  check(card, label+": actual task chain missing");
  p.scrollLeft=0;
  const tree=card.querySelector(".chain-tree,.chain-linear");
  const nodes=[...card.querySelectorAll(".chain-node-btn,.chain-pill:not(.missing)")];
  const titles=nodes.map(el=>el.querySelector(".title"));
  const metadata=nodes.flatMap(el=>[...el.querySelectorAll(".state,time,.seq,.edge-badge,.branch-label")].map(x=>({inside:within(x,el),width:bounds(x).width})));
  const header=card.querySelector(".chain-head");
  const report={label, viewport:innerWidth, paneWidth:p.clientWidth, paneScrollWidth:p.scrollWidth,
    articleWidth:a.clientWidth, articleScrollWidth:a.scrollWidth, cardWidth:card.clientWidth,
    treeWidth:tree.clientWidth,treeScrollWidth:tree.scrollWidth,
    rowRight:Math.round(Math.max(...nodes.map(n=>bounds(n).right))),
    cardRight:Math.round(bounds(card).right), nodeWidths:nodes.map(el=>Math.round(bounds(el).width)),
    nodesInside:nodes.every(n=>within(n,card)), metadataInside:metadata.every(m=>m.inside&&m.width>0),
    titleVisible:titles.every(t=>t&&bounds(t).width>0&&bounds(t).height>0),
    titleWrap:titles.every(t=>t.scrollWidth<=t.clientWidth+1&&t.scrollHeight<=t.clientHeight+1),
    headerWrap:[...header.querySelectorAll(".chain-unified-name")].every(t=>t.scrollWidth<=t.clientWidth+1),
    headerInside:[...header.querySelectorAll("strong,button,.chain-head > span")].every(el=>within(el,card)),
    pageWidth:document.documentElement.scrollWidth, activeNode:card.querySelector(".chain-row.active .chain-node-btn,.chain-pill.active")?.textContent.trim(),
    table:[...a.querySelectorAll(".markdown-table")].map(x=>({inside:within(x,a),scroll:x.scrollWidth>x.clientWidth})),
    code:[...a.querySelectorAll(".code-block pre")].map(x=>({inside:within(x,a),scroll:x.scrollWidth>x.clientWidth})),
  };
  p.scrollLeft=10000; report.horizontalPan=p.scrollLeft; p.scrollLeft=0;
  const footer=a.querySelector(".detail-foot");check(footer,label+": footer missing");
  p.scrollTop=p.scrollHeight;
  report.footerInside=within(footer,p)&&[...footer.querySelectorAll("button")].every(el=>within(el,p));
  report.footerVisible=bounds(footer).bottom<=bounds(p).bottom+1&&bounds(footer).top>=bounds(p).top-1&&bounds(footer).height>0;
  observations.push(report);
  p.scrollTop=0;
}
async function openFromList(id){
  if(innerWidth<1024 && article()){
    const back=button(article(),"全部任务");check(back,"back button missing");back.click();await turn();
    check(!article(),"mobile back did not return to tasks");
  }
  const row=document.querySelector('[data-row="'+id+'"]');check(row,"task list missing "+id);
  const listPane=row.closest(".task-list-pane"), title=row.querySelector("strong");
  listRows.push({id,width:bounds(row).width,inside:within(row,listPane),titleWidth:bounds(title).width,
    scrollWidth:listPane.scrollWidth,clientWidth:listPane.clientWidth});
  row.click();await turn();
  check(article()?.dataset.taskId===id,"wrong selected task "+id);
}
async function checkFiltersAndNavigation() {
  const selected = ref(""), status = ref("active");
  const sample = Array.from({length:24}, (_,i) => ({
    id:"sample-"+i, title:"任务 "+i, text:wide.repeat(3), status:"running", createdAt:now,
    tag:i%2 ? "整理" : "核对", creatorId:i%2 ? "a" : "b",
    requirementHistory:[{version:3,text:"核对样本"}], workSession:"mock-session",
    computerSession:"mock-browser",
  }));
  const app = createApp({ render:()=>h(EmployeeTasks, {
    running:sample, attention:[], waiting:[], history:[], totalHistory:11234,
    filter:status.value, focus:selected.value, employeeId:"sample-bot", api:async()=>({}),
    canOpenBrowser:true, onFilter:value=>status.value=value, onSelect:id=>selected.value=id,
  })});
  app.use(vaporInteropPlugin).mount("#app");await turn();
  const host=document.querySelector(".tasks-layout");
  const panel=host.querySelector(".task-filter-panel"), toggle=host.querySelector(".task-filter-toggle");
  const displayed=el=>el.getClientRects().length>0;
  if(innerWidth>=1024) {
    check(!displayed(toggle)&&displayed(panel)&&displayed(article()),"desktop task filter or detail pane lost");
    app.unmount();return;
  }
  const statusButtons=[...host.querySelectorAll('[aria-label="筛选任务"] button')];
  check(statusButtons.length===4&&statusButtons.every(el=>bounds(el).height>=44&&el.scrollWidth<=el.clientWidth+1),"mobile status hit areas or counts clipped");
  check(!displayed(panel)&&toggle.getAttribute("aria-expanded")==="false","secondary filters occupy the initial phone view");
  toggle.click();await turn();
  check(displayed(panel)&&document.getElementById(toggle.getAttribute("aria-controls"))===panel,"filter disclosure target");
  const choose=async(label,value)=>{
    const select=panel.querySelector('select[aria-label="'+label+'"]');
    check(bounds(select).height>=44&&parseFloat(getComputedStyle(select).fontSize)>=16,"filter too small "+label);
    select.value=value;select.dispatchEvent(new Event("change",{bubbles:true}));await turn();
  };
  await choose("按标签筛选","核对");await choose("按创建人筛选","a");
  toggle.click();await turn();
  check(!displayed(panel)&&toggle.querySelector(".count")?.textContent==="2","collapsed filters lost applied count");
  const empty=host.querySelector(".task-list .empty-state");
  check(empty?.textContent.includes("当前筛选下没有任务"),"filtered empty state");
  button(empty,"清除筛选").click();await turn();
  check(host.querySelectorAll(".task-list [data-row]").length===sample.length&&!toggle.querySelector(".count"),"clear filters did not restore rows");
  statusButtons.at(-1).click();await turn();
  check(status.value==="history"&&statusButtons.at(-1).getAttribute("aria-pressed")==="true","status switch");
  statusButtons[0].click();await turn();
  const list=host.querySelector(".task-list"), row=host.querySelector('[data-row="sample-18"]');
  row.scrollIntoView({block:"center"});
  // Let the browser lay out newly visible rows before recording their position.
  await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  check(list.scrollTop>0,"fixture needs a scrolled list");
  row.click();await turn();
  const nav=article().querySelector(".task-view-bar"), back=nav.querySelector(".detail-back");
  const tabs=[...nav.querySelectorAll('[role="tab"]')];
  check(tabs.length===4&&tabs.every(el=>within(el,nav)&&bounds(el).height>=44&&Math.abs(bounds(el).top-bounds(back).top)<5),"detail tabs wrap or clip");
  const p=pane();p.scrollTop=p.scrollHeight/2;
  check(p.scrollTop>0,"fixture needs a long detail page");
  const hitAtCenter=el=>{const r=bounds(el);return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))};
  check(hitAtCenter(back)&&tabs.every(hitAtCenter),"task navigation not reachable after scroll");
  check(getComputedStyle(article().querySelector(".detail-foot")).position==="static","many footer actions cover task text");
  tabs[1].click();await turn();
  check(tabs[1].getAttribute("aria-selected")==="true"&&p.scrollTop===0,"switching tabs opened below the start of the intent");
  back.click();await turn();
  // Offscreen rows use estimated heights, so scrollTop can change as they render.
  check(!article()&&list.scrollTop>0&&bounds(row).top>=bounds(list).top-1&&
    bounds(row).bottom<=bounds(list).bottom+1&&document.activeElement===row,
    "back lost the originating row or its focus");
  app.unmount();
}
(async()=>{
  if (innerWidth === 390) document.documentElement.dataset.theme = "ink-dark";
  await turn();
  await openFromList("active");observe("branched active");
  const rename=button(article(),"改名");check(rename,"chain rename missing");rename.click();await turn();
  const renameForm=article().querySelector(".chain-rename-form");
  check(renameForm&&[...renameForm.querySelectorAll("input,button")].every(el=>within(el,article().querySelector(".chain-panel"))),"rename form overflows chain panel");
  button(renameForm,"取消").click();await turn();
  const first=article().querySelector(".chain-node-btn[title]");
  check(first?.textContent.includes("首次调查"),"root task absent from tree");
  first.click();await turn();check(article()?.dataset.taskId==="root","tree click did not select exact original task");
  observe("branched original");
  const retry=button(article(),"分支重做");check(retry,"stopped task retry removed");retry.click();await turn();
  check(quotes.at(-1)?.task.id==="root"&&quotes.at(-1)?.intent==="retry","wrong retry task");
  await openFromList("deep-18");observe("deep branch");
  const record=button(article(),"执行记录");check(record,"execution record button unavailable");record.click();await turn();
  check(inspected.at(-1)==="work-deep-18","wrong exact execution record");
  await openFromList("linear-2");observe("linear chain");
  const quote=button(article(),"引用");check(quote,"quote button missing");quote.click();await turn();
  check(quotes.at(-1)?.task.id==="linear-2","wrong exact quote task");
  // At desktop viewport width the separate work-panel may still be a narrow
  // card. Exercise its actual detail route to test a container-sized layout.
  app.unmount();
  document.querySelector("#app").style.width="min(100%, 720px)";
  const workFocus=ref("deep-18");
  const workApp=createApp({render:()=>h(WorkPanel,{
    running:all.filter(t=>t.status==="running"),history:all.filter(t=>t.status!=="running"),
    focus:workFocus.value,onSelect:id=>{workFocus.value=id},onInspect:id=>inspected.push(id),
    act:(...args)=>{controls.push(args);return true},
  })});
  workApp.use(vaporInteropPlugin);workApp.mount("#app");await turn();
  check(article()?.dataset.taskId==="deep-18","work panel did not open exact task");
  observe("narrow work panel");
  const close=document.querySelector('.work-panel button[aria-label="关闭任务详情"]');check(close,"work panel close missing");close.click();await turn();
  if (innerWidth < 768) {
    const filters=document.querySelector(".work-filters");
    check(filters.scrollWidth<=filters.clientWidth+1 && [...filters.children].every(el=>within(el,filters)&&bounds(el).height>=44),
      "work panel filters require horizontal scrolling");
  }
  function checkListDeep(selector,label){
    const row=document.querySelector(selector);check(row,label+" missing deep node");
    const listPane=row.closest(".panel-scroll"),title=row.querySelector(".chain-node-title");check(title,label+" missing deep title");
    listRows.push({id:label,width:bounds(row).width,inside:within(row,listPane),titleWidth:bounds(title).width,
      scrollWidth:listPane.scrollWidth,clientWidth:listPane.clientWidth});
    return row;
  }
  checkListDeep('.work-panel [data-task-id="deep-18"]',"work panel deep").click();await turn();
  check(article()?.dataset.taskId==="deep-18","work panel deep click opened wrong task");
  if (innerWidth < 768) {
    workFocus.value="second";await turn();
    check(article()?.dataset.taskId==="second","work panel did not switch to completed task");
    const footer=article().querySelector(".detail-foot");
    check(footer.querySelectorAll("button").length>=4&&getComputedStyle(footer).position==="static",
      "work panel pinned multiple rows of actions over delivery content");
    pane().scrollTop=pane().scrollHeight;
    check(bounds(footer).bottom<=bounds(pane()).bottom+1,"work panel actions not reachable");
  }
  workApp.unmount();
  const selectedGroup=ref(null);
  const groupApp=createApp({render:()=>h(GroupTaskListPanel,{
    members:[{id:"fixture-owner",name:"合成测试 Bot",mine:true,tasks:all}],
    onSelectTask:entry=>{selectedGroup.value=entry}
  })});
  groupApp.use(vaporInteropPlugin);groupApp.mount("#app");await turn();
  checkListDeep('.classic-task-panel [data-task-id="deep-18"]',"group task list deep").click();await turn();
  check(selectedGroup.value?.taskId==="deep-18"&&selectedGroup.value.employeeId==="fixture-owner","group chain click opened wrong exact task");
  check(controls.length===0,"navigation triggered mutation");
  groupApp.unmount();
  document.querySelector("#app").style.width="";
  await checkFiltersAndNavigation();
  result.textContent=JSON.stringify({observations,listRows});
})().catch(e=>result.textContent=JSON.stringify({error:e.stack||String(e),observations,listRows}));
`;

test("real Tasks tab keeps long branched/linear task detail and actions inside mobile and desktop panes", {
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 180_000,
}, async t => {
  const dir=await mkdtemp(join(tmpdir(),"vega-task-detail-layout-"));
  const entry=resolve("tests/__task_detail_layout_fixture__.js");
  const assets=new Map<string,{type:string;body:Buffer|string}>();
  const server=createServer((req,res)=>{const v=assets.get(req.url||"/");res.writeHead(v?200:404,{"content-type":v?.type||"text/plain"});res.end(v?.body);});
  try {
    await build({
      configFile:false,logLevel:"silent",define:{"process.env.NODE_ENV":'"production"',__VEGA_BUILD_VERSION__:'"fixture"',__VEGA_BUILD_TIME__:'"fixture"'},
      plugins:[vue(),{name:"task-detail-layout-fixture",resolveId:id=>id===entry?id:undefined,load:id=>id===entry?fixture:undefined}],
      build:{lib:{entry,name:"taskDetailLayout",formats:["iife"],fileName:()=>"fixture.js",cssFileName:"fixture"},rollupOptions:{output:{inlineDynamicImports:true}},outDir:dir},
    });
    assets.set("/fixture.js",{type:"text/javascript",body:await readFile(join(dir,"fixture.js"))});
    assets.set("/fixture.css",{type:"text/css",body:await readFile(join(dir,"fixture.css"))});
    assets.set("/",{type:"text/html;charset=utf-8",body:'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><main id="app" style="display:flex;flex-direction:column"></main><output id="result">pending</output><script src="/fixture.js"></script>'});
    await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
    const addr=server.address();assert(addr&&typeof addr!=="string");
    const results=[];
    for(const [width,height] of [[320,568],[360,800],[390,844],[844,390],[1280,844]]){
      const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium","http://127.0.0.1:"+addr.port+"/",join(dir,"profile-"+width),{width,height,timeoutMs:35_000});
      results.push({width,...JSON.parse(report)});
    }
    for(const report of results){
      assert.equal(report.error,undefined,JSON.stringify(report));
      assert.equal(report.observations.length,5);
      for(const row of report.listRows){
        assert.ok(row.inside&&row.titleWidth>=24&&row.scrollWidth<=row.clientWidth+1,JSON.stringify(row));
      }
      for(const item of report.observations){
        assert.equal(item.viewport,report.width);
        assert.ok(item.paneScrollWidth<=item.paneWidth+1&&item.horizontalPan===0,JSON.stringify(item));
        assert.ok(item.nodesInside&&item.metadataInside&&item.titleVisible&&item.headerInside&&item.activeNode,JSON.stringify(item));
        assert.ok(item.footerInside&&item.footerVisible,JSON.stringify(item));
        assert.ok(item.pageWidth<=report.width+1,JSON.stringify(item));
        if(item.cardWidth<=483)assert.ok(item.titleWrap&&item.headerWrap,JSON.stringify(item));
        if(item.label==="deep branch"||item.label==="linear chain"||item.label==="narrow work panel"){
          assert.equal(item.table.length,1,JSON.stringify(item));
          assert.equal(item.code.length,1,JSON.stringify(item));
          assert.ok(item.table[0].inside&&item.table[0].scroll&&item.code[0].inside&&item.code[0].scroll,JSON.stringify(item));
        }
      }
      t.diagnostic(JSON.stringify({viewport:report.width,panes:report.observations.map((item:any)=>({
        label:item.label,width:item.paneWidth,scrollWidth:item.paneScrollWidth,pan:item.horizontalPan,
        minNodeWidth:Math.min(...item.nodeWidths),
      })),listTitleWidths:report.listRows.map((row:any)=>[row.id,Math.round(row.titleWidth)])}));
    }
  } finally {
    if(server.listening)await new Promise<void>(r=>server.close(()=>r()));
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  }
});
