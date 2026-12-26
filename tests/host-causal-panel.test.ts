import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createServer } from "vite";
import vue from "@vitejs/plugin-vue";
import { causalDisplay } from "../web/src/host-causal-display.js";
import { browserFixtureResult } from "./browser-fixture-result";

test("causal display never manufactures an edge from order, missing or ambiguous endpoint or another source",()=>{
  const idx = {version:1,completeness:"recorded_subset",total:null,omitted:null,events:[
    {id:"1",label:"Later observation",source:"main",sourceGroup:"a",order:3,kind:"observation",state:"observed_at",relation:"read_after_write",after:{id:"0"}},
    {id:"0",label:"Earlier action",source:"main",sourceGroup:"a",order:1,kind:"action",state:"invalidated",invalidatedBy:{id:"1"}},
    {id:"2",label:"Capped target",source:"main",sourceGroup:"a",order:4,kind:"observation",state:"unknown",relation:"job_completed",after:{id:"absent"}},
    {id:"3",label:"Cross-source",source:"expert",sourceGroup:"b",order:5,kind:"observation",state:"unknown",relation:"same_tab_observed_later",after:{id:"0"}},
    {id:"4",label:"Uncertain relation",source:"main",sourceGroup:"a",order:6,kind:"unknown",state:"unknown",relation:"unrecognized",after:{id:"0"}},
    {id:"5",label:"No recorded relation",source:"expert",sourceGroup:"b",order:6,kind:"process",state:"failure"},
    {id:"d",label:"Ambiguous A",source:"main",sourceGroup:"a",order:7,kind:"action",state:"observed_at"},
    {id:"d",label:"Ambiguous B",source:"main",sourceGroup:"a",order:8,kind:"action",state:"observed_at"},
    {id:"6",label:"Ambiguous target",source:"main",sourceGroup:"a",order:9,kind:"observation",state:"unknown",relation:"read_after_write",after:{id:"d"}},
    {id:"7",label:"Wrong chronology",source:"main",sourceGroup:"a",order:0,kind:"observation",state:"unknown",relation:"read_after_write",after:{id:"0"}},
  ]};
  const display=causalDisplay(idx)!;
  assert.equal(display.total,null);assert.equal(display.omitted,null);
  const event=(label:string)=>display.groups.flatMap(g=>g.events).find(e=>e.label===label)!;
  assert.equal(event("Later observation").edges[0].target?.label,"Earlier action");
  assert.equal(event("Earlier action").edges[0].target?.label,"Later observation");
  for(const name of ["Capped target","Cross-source","Uncertain relation","Ambiguous target","Wrong chronology"])
    assert.equal(event(name).edges[0].target,null,name);
  assert.deepEqual(event("No recorded relation").edges,[]);
  assert.equal(display.retained,idx.events.length);
  assert.equal(causalDisplay(undefined),null);
  assert.equal(causalDisplay({...idx,version:2}),null);
});

test("real Chromium causal chain uses the selected frozen version, explicit relationships, and exact authorized evidence",{
  skip: process.env.VEGA_TEST_CHROME !== "1", timeout:90000,
},async()=>{
  const root=process.cwd(),temp=join(root,".tmp");await mkdir(temp,{recursive:true});
  const dir=await mkdtemp(join(temp,"host-causal-browser-"));
  const server=await createServer({configFile:false,root,plugins:[vue()],server:{host:"127.0.0.1",port:0,watch:null},logLevel:"error"});
  try {
    await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><div id="summary"></div><pre id="result">pending</pre><script type="module" src="./fixture.js"></script>');
    await writeFile(join(dir,"fixture.js"),String.raw`
      import {createApp,h,nextTick,ref,vaporInteropPlugin} from "vue";
      import DeliveryVersions from "/web/src/DeliveryVersions.vue";
      import HostAcceptancePanel from "/web/src/HostAcceptancePanel.vue";
      import "/web/src/style.css";
      const result=document.querySelector("#result"), errors=[];
      const check=(ok,msg)=>{if(!ok)throw Error(msg)};
      const settle=async()=>{await new Promise(r=>setTimeout(r,15));await nextTick();await nextTick();check(!errors.length,errors.join("\n"))};
      const proofOne="pr-"+"1".repeat(64), proofTwo="pr-"+"2".repeat(64), outsider="pr-"+"f".repeat(64);
      const host=proofRef=>({kind:"host_checked",semantic:"not_performed",factsVersion:1,scope:"registered",requiredCount:1,
        counts:{pending:0,observed:1,condition_met:0,failed:0,unknown:0,waived:0},
        facts:[{id:"fact",label:"已登记的事实",state:"observed",proofRef,availability:"captured"}],omittedCount:0,digest:proofRef});
      const v1={id:"one",number:1,at:1,status:"host_checked",revisionFamily:"same-family",hostAcceptance:host(proofOne)};
      const v2={id:"two",number:2,at:2,status:"host_checked",revisionFamily:"same-family",hostAcceptance:host(proofTwo)};
      const legacy={id:"legacy",number:1,at:0,status:"final"};
      const node=(id,label,source,sourceGroup,order,kind,state,extra={})=>({id,label,source,sourceGroup,order,kind,state,...extra});
      const first={version:1,completeness:"bounded",total:9,omitted:3,events:[
        node("read","V1 文件读取", "main","opaque-main",2,"observation","observed_at",{relation:"read_after_write",after:{id:"write"},proofRef:proofOne}),
        node("write","V1 写入", "main","opaque-main",1,"action","invalidated",{invalidatedBy:{id:"change"}}),
        node("change","V1 后续修改", "main","opaque-main",3,"action","observed_at"),
        node("failed","V1 作业未完成", "expert","opaque-e1",1,"process","failure",{relation:"job_completed",after:{unavailable:true},proofRef:outsider}),
        node("unknown","V1 待确认材料 "+"longname".repeat(40), "expert","opaque-e1",2,"observation","unknown",{relation:"same_tab_observed_later",after:{id:"write"}}),
        node("invalid","V1 失效原因不明", "expert","opaque-e2",1,"observation","invalidated"),
      ]};
      const second={version:1,completeness:"recorded_subset",total:null,omitted:null,events:[
        node("read","V2 独立观察", "main","opaque-v2",1,"observation","unknown",{proofRef:proofTwo,relation:"check_launched_after_edit",after:{id:"CAP_NOT_RETAINED"}})
      ]};
      let holdProof,holdVersion,releaseProof,releaseVersion;
      const requests=[],group=ref(undefined);
      const api=async(path,method="GET",_args,opts)=>{
        requests.push(path);check(method==="GET","causal viewer mutated task");
        const prefix=group.value?"/groups/g1/tasks/e1/t1/delivery-versions/":"/employees/e1/tasks/t1/delivery-versions/";
        check(path.startsWith(prefix),"wrong owner/group route "+path);
        if(path.includes("/proof?")){
          if(group.value)throw Error("readonly shared viewer");
          if(path.includes("/one/proof?ref="+proofOne)){
            return path.endsWith("offset=0")?{result:"V1_ORIGINAL",next:11}: {result:"_PAGE2"};
          }
          if(path.includes("/two/proof?ref="+proofTwo)){
            if(holdProof)await new Promise(r=>releaseProof=r);
            return {result:"V2_PRIVATE_STALE"};
          }
          throw Error("ungranted proof requested");
        }
        if(path===prefix+"one")return {id:"one",text:"V1 精确正文",hostAcceptance:v1.hostAcceptance,hostCausalIndex:first};
        if(path===prefix+"two"){
          if(holdVersion)await new Promise(r=>releaseVersion=r);
          return {id:"two",text:"V2 精确正文",hostAcceptance:v2.hostAcceptance,hostCausalIndex:second};
        }
        if(path===prefix+"legacy")return {id:"legacy",text:"历史原文，没有新造因果链"};
        throw Error("unexpected GET "+path);
      };
      const app=createApp({render:()=>h(DeliveryVersions,{taskId:"t1",employeeId:"e1",groupId:group.value,api,versions:[legacy,v1,v2]})});
      app.use(vaporInteropPlugin);app.config.errorHandler=e=>errors.push(String(e));app.mount("#app");
      // Even if a caller accidentally has the DTO, ordinary current-summary
      // HostAcceptancePanel does not opt into the independent graph.
      const summaryApp=createApp({render:()=>h(HostAcceptancePanel,{acceptance:v1.hostAcceptance,causalIndex:first,compact:true})});
      summaryApp.use(vaporInteropPlugin);summaryApp.mount("#summary");
      const rowByIndex=index=>document.querySelectorAll("#app .version-entry")[index];
      // Version list is newest first, with the independent legacy row last.
      const versionRow=id=>rowByIndex(id==="two"?0:id==="one"?1:2);
      function button(root,label){return [...root.querySelectorAll("button")].find(b=>b.textContent.trim()===label)}
      async function openVersion(id){const r=versionRow(id),b=button(r,"查看正文");check(b,"version row not available "+id);b.click();await settle();return r}
      async function graphOf(r){const graph=r.querySelector(".host-causal-index");check(graph,"exact selected graph absent");if(!graph.open){graph.querySelector("summary").click();await settle();}return graph}
      function checkWidths(graph){for(const el of [graph,...graph.querySelectorAll(".causal-source,.causal-event,.causal-relations,.causal-endpoint")])check(el.scrollWidth<=el.clientWidth+2,"causal overflow "+el.className+" "+innerWidth)}
      try {
        await settle();check(!document.querySelector("#summary .host-causal-index"),"graph leaked into current/chat summary");
        let r=await openVersion("one"),graph=await graphOf(r);
        check(r.querySelector(".draft-preview")?.textContent.includes("V1 精确正文"),"wrong selected report");
        check(graph.textContent.includes("本版留存 6 条")&&graph.textContent.includes("3 条未纳入本版"),"capped counts missing");
        check(graph.textContent.includes("来源内先后不等于因果证明")&&graph.textContent.includes("不同来源不推断全局先后"),"sequence presented as causal proof");
        check(graph.textContent.includes("失败 / 未完成")&&graph.textContent.includes("已失效")&&graph.textContent.includes("待确认"),"missing event states");
        check(graph.textContent.includes("影响来源未确定")&&graph.textContent.includes("关联端点未留存或本版不可见"),"missing unknown/endpoints");
        check(!graph.textContent.includes("opaque-main")&&!graph.textContent.includes("CAP_NOT_RETAINED"),"raw hidden endpoint/scope shown");
        check(graph.querySelectorAll(".causal-endpoint").length===2,"missing or cross-source target became a link");
        const main=graph.querySelector(".causal-source");
        check([...main.querySelectorAll(".causal-order")].map(x=>x.textContent.trim()).join(",")==="源内顺序 1,源内顺序 2,源内顺序 3","not explicit local order");
        const readRow=[...graph.querySelectorAll(".causal-event")].find(el=>el.textContent.includes("V1 文件读取"));
        readRow.querySelector(".causal-endpoint").click();await settle();
        check(document.activeElement?.classList.contains("causal-event")&&document.activeElement.textContent.includes("V1 写入"),"endpoint selected wrong record");
        check(graph.querySelectorAll(".causal-proof").length===1,"proof button not restricted to exact available acceptance ref");
        readRow.querySelector(".causal-proof").click();await settle();
        check(graph.textContent.includes("V1_ORIGINAL")&&requests.at(-1).includes("/one/proof?ref="+proofOne),"wrong V1 proof");
        button(graph,"读取下一段").click();await settle();check(graph.textContent.includes("V1_ORIGINAL_PAGE2"),"exact authorized pagination lost");
        checkWidths(graph);
        r=await openVersion("two");graph=await graphOf(r);
        check(graph.textContent.includes("V2 独立观察")&&!graph.textContent.includes("V1 文件读取")&&!document.querySelector("#app").textContent.includes("V1_ORIGINAL"),"old source or graph leaked");
        check(graph.textContent.includes("原始总量未知")&&graph.textContent.includes("未纳入数量未知")&&graph.querySelectorAll(".causal-endpoint").length===0,"historical subset fabricated completeness/edge");
        holdProof=true;graph.querySelector(".causal-proof").click();await settle();
        check(typeof releaseProof==="function","proof request not started");
        r=await openVersion("one");graph=await graphOf(r);releaseProof();await settle();
        check(graph.textContent.includes("V1 文件读取")&&!document.querySelector("#app").textContent.includes("V2_PRIVATE_STALE"),"late source response crossed versions");
        holdVersion=true;versionRow("two").querySelector(".version-actions button").click();await settle();
        check(typeof releaseVersion==="function","delayed exact version read missing");
        r=await openVersion("one");graph=await graphOf(r);releaseVersion();await settle();
        check(graph.textContent.includes("V1 文件读取")&&!document.querySelector("#app").textContent.includes("V2 独立观察"),"late version result crossed selection");
        r=await openVersion("legacy");graph=await graphOf(r);
        check(graph.textContent.includes("本版未留存")&&!graph.querySelector(".causal-event"),"legacy graph reconstructed");
        group.value="g1";await settle();r=await openVersion("one");graph=await graphOf(r);
        check(graph.textContent.includes("V1 文件读取"),"authorized shared read-only summary missing");
        graph.querySelector(".causal-proof").click();await settle();
        check(graph.querySelector("[role=alert]")?.textContent.includes("当前无权查看")&&!graph.textContent.includes("V1_ORIGINAL"),"revoked/shared raw proof leaked");
        check(requests.at(-1).startsWith("/groups/g1/tasks/e1/t1/delivery-versions/one/proof?ref="+proofOne),"wrong shared proof route");
        checkWidths(graph);
        check(innerWidth===Number(new URLSearchParams(location.search).get("width")),"wrong real viewport");
        result.textContent="PASS";
      }catch(error){result.textContent=error.stack||String(error)}
    `);
    await server.listen();
    const addr=server.httpServer!.address();assert(addr&&typeof addr!=="string");
    for(const width of [390,1280]){
      const url:string="http://127.0.0.1:"+addr.port+"/.tmp/"+basename(dir)+"/index.html?width="+width;
      assert.equal(await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(dir,"profile-"+width),{width,height:844,timeoutMs:30000}),"PASS",width+"px");
    }
  } finally {await server.close();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
